-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 17-24/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- audit_setup
CREATE OR REPLACE FUNCTION app_open_vote.audit_setup(p_election_id uuid, p_public_key jsonb, p_key_id text, p_sms_required boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare e elections%rowtype; m jsonb; h text;
begin
 select * into e from elections where id=p_election_id for update;
 if not found then raise exception 'election_not_found'; end if;
 if exists(select 1 from audit_elections where election_id=e.id) then return (select manifest from audit_elections where election_id=e.id); end if;
 if e.status not in ('draft','active') or exists(select 1 from ballots where election_id=e.id) then raise exception 'audit_setup_requires_empty_election'; end if;
 if p_public_key->>'kty' <> 'EC' or p_public_key->>'crv' <> 'P-256' or p_public_key ? 'd' or p_key_id is null then raise exception 'invalid_public_key'; end if;
 if p_sms_required and exists(select 1 from voter_registry where election_id=e.id and (phone is null or phone='')) then raise exception 'otp_requires_registered_phone'; end if;
 m := jsonb_build_object('format','moai-manifest-v1','election',jsonb_build_object(
 'id',e.id,'name',e.name,'description',e.description,'candidates',e.candidates,'ballot_type',e.ballot_type,
 'min_choices',e.min_choices,'max_choices',e.max_choices,'allow_blank',e.allow_blank,
 'starts_at',e.starts_at,'ends_at',e.ends_at),'electorate',(select count(*) from voter_registry where election_id=e.id),
 'smsRequired',p_sms_required,'singleCast',true,'publicKey',p_public_key,'keyId',p_key_id);
 h:=audit_hash(m);
 insert into audit_elections(election_id,manifest,manifest_hash,head) values(e.id,m,h,h);
 update elections set audit_version=1 where id=e.id;
 return m;
end $function$;

-- cast_ballot_internal
CREATE OR REPLACE FUNCTION app_open_vote.cast_ballot_internal(p_election_id uuid, p_registry_id uuid, p_user_id uuid, p_selection jsonb, p_receipt_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_election elections%rowtype;
    v_registry voter_registry%rowtype;
    v_norm jsonb;
begin
    if p_receipt_hash is null or p_receipt_hash !~ '^[a-f0-9]{64}$' then
        return json_build_object('success', false, 'error', 'invalid_request', 'message', '영수증 해시가 올바르지 않습니다.');
    end if;

    select * into v_registry from voter_registry
     where id = p_registry_id and election_id = p_election_id
     for update;
    if not found then
        return json_build_object('success', false, 'error', 'not_registered', 'message', '이 선거에 등록된 유권자가 아닙니다.');
    end if;

    select * into v_election from elections where id = p_election_id;
    if not found then
        return json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    end if;

    if v_registry.has_voted then
        return json_build_object('success', false, 'error', 'already_voted', 'message', '이미 투표를 완료했습니다.');
    end if;

    if v_election.status <> 'active' then
        return json_build_object('success', false, 'error', 'election_not_active', 'message', '이 선거는 현재 진행 중이 아닙니다.');
    end if;
    if v_election.starts_at is not null and v_election.starts_at > now() then
        return json_build_object('success', false, 'error', 'election_not_started', 'message', '아직 투표 시작 전입니다.');
    end if;
    if v_election.ends_at is not null and v_election.ends_at <= now() then
        return json_build_object('success', false, 'error', 'election_ended', 'message', '투표 기간이 마감되었습니다.');
    end if;

    v_norm := normalize_ballot_selection(v_election.candidates, v_election.ballot_type,
                                         v_election.min_choices, v_election.max_choices,
                                         v_election.allow_blank, p_selection);
    if not (v_norm ->> 'ok')::boolean then
        return json_build_object('success', false, 'error', v_norm ->> 'error', 'message', v_norm ->> 'message');
    end if;

    begin
        insert into ballots (election_id, selected_candidate, selections, receipt_hash)
        values (p_election_id, v_norm ->> 'canonical', v_norm -> 'selections', p_receipt_hash);
    exception when unique_violation then
        return json_build_object('success', false, 'error', 'duplicate_receipt', 'message', '이미 사용된 영수증 해시입니다.');
    end;

    update voter_registry
       set has_voted = true,
           user_id = coalesce(user_id, p_user_id)
     where id = v_registry.id;

    return json_build_object('success', true, 'message', '투표가 완료되었습니다.',
                             'receipt_hash', p_receipt_hash,
                             'selection', v_norm ->> 'canonical');
end;
$function$;

-- cast_code_ballot
CREATE OR REPLACE FUNCTION app_open_vote.cast_code_ballot(p_code_hash text, p_selection jsonb, p_receipt_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_registry voter_registry%rowtype;
begin
    if p_code_hash is null or p_code_hash !~ '^[a-f0-9]{64}$' then
        return json_build_object('success', false, 'error', 'invalid_token', 'message', '투표 코드가 올바르지 않습니다.');
    end if;

    select * into v_registry from voter_registry where code_hash = p_code_hash;
    if not found then
        return json_build_object('success', false, 'error', 'invalid_token', 'message', '투표 코드가 올바르지 않습니다.');
    end if;

    if v_registry.token_expires_at is not null and v_registry.token_expires_at < now() then
        return json_build_object('success', false, 'error', 'token_expired', 'message', '투표 코드가 만료되었습니다.');
    end if;

    return cast_ballot_internal(v_registry.election_id, v_registry.id, null, p_selection, p_receipt_hash);
end;
$function$;

-- cast_link_ballot
CREATE OR REPLACE FUNCTION app_open_vote.cast_link_ballot(p_token text, p_selection jsonb, p_receipt_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_registry voter_registry%rowtype;
begin
    if p_token is null or trim(p_token) = '' then
        return json_build_object('success', false, 'error', 'invalid_token', 'message', '유효하지 않은 투표 링크입니다.');
    end if;

    select * into v_registry from voter_registry
     where token_hash = encode(digest(trim(p_token), 'sha256'), 'hex');
    if not found then
        return json_build_object('success', false, 'error', 'invalid_token', 'message', '유효하지 않은 투표 링크입니다.');
    end if;

    if v_registry.token_expires_at is not null and v_registry.token_expires_at < now() then
        return json_build_object('success', false, 'error', 'token_expired', 'message', '투표 링크가 만료되었습니다.');
    end if;

    return cast_ballot_internal(v_registry.election_id, v_registry.id, null, p_selection, p_receipt_hash);
end;
$function$;

-- cast_member_ballot
CREATE OR REPLACE FUNCTION app_open_vote.cast_member_ballot(p_election_id uuid, p_user_id uuid, p_selection jsonb, p_receipt_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_auth_mode text;
    v_registry_id uuid;
begin
    if p_user_id is null then
        return json_build_object('success', false, 'error', 'invalid_request', 'message', '로그인 정보가 올바르지 않습니다.');
    end if;

    select auth_mode into v_auth_mode from elections where id = p_election_id;
    if v_auth_mode is null then
        return json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    end if;
    if v_auth_mode <> 'member_session' then
        return json_build_object('success', false, 'error', 'auth_mode_mismatch', 'message', '이 선거는 세션 투표 방식이 아닙니다.');
    end if;

    select id into v_registry_id from voter_registry
     where election_id = p_election_id and auth_user_id = p_user_id
     limit 1;
    if v_registry_id is null then
        return json_build_object('success', false, 'error', 'not_registered', 'message', '이 선거에 등록된 조합원이 아닙니다.');
    end if;

    return cast_ballot_internal(p_election_id, v_registry_id, p_user_id, p_selection, p_receipt_hash);
end;
$function$;

-- cast_registered_ballot
CREATE OR REPLACE FUNCTION app_open_vote.cast_registered_ballot(p_election_id uuid, p_user_id uuid, p_user_email text, p_selection jsonb, p_receipt_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_registry_id uuid;
begin
    if p_user_id is null then
        return json_build_object('success', false, 'error', 'invalid_request', 'message', '로그인 정보가 올바르지 않습니다.');
    end if;

    select id into v_registry_id from voter_registry
     where election_id = p_election_id
       and (user_id = p_user_id or lower(email) = lower(coalesce(p_user_email, '')))
     order by case when user_id = p_user_id then 0 else 1 end
     limit 1;
    if v_registry_id is null then
        return json_build_object('success', false, 'error', 'not_registered', 'message', '이 선거에 등록된 유권자가 아닙니다.');
    end if;

    return cast_ballot_internal(p_election_id, v_registry_id, p_user_id, p_selection, p_receipt_hash);
end;
$function$;

-- charge_admin_resend
CREATE OR REPLACE FUNCTION app_open_vote.charge_admin_resend(p_election_id uuid, p_voter_id uuid, p_unit_price integer, p_actor uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_registry voter_registry%rowtype;
    v_election elections%rowtype;
    v_balance bigint;
begin
    if p_election_id is null or p_voter_id is null or p_unit_price is null or p_unit_price < 0 then
        return json_build_object('success', false, 'error', 'invalid_request', 'message', '요청이 올바르지 않습니다.');
    end if;

    select * into v_election from elections where id = p_election_id;
    if not found or v_election.status <> 'active'
       or (v_election.ends_at is not null and v_election.ends_at <= now())
       or v_election.created_by is null then
        return json_build_object('success', false, 'error', 'election_not_active', 'message', '진행 중인 투표에서만 다시 보낼 수 있습니다.');
    end if;

    select * into v_registry from voter_registry
     where id = p_voter_id and election_id = p_election_id
     for update;
    if not found then
        return json_build_object('success', false, 'error', 'not_found', 'message', '유권자를 찾을 수 없습니다.');
    end if;
    if v_registry.phone is null then
        return json_build_object('success', false, 'error', 'no_phone', 'message', '휴대폰 번호가 없는 유권자입니다.');
    end if;
    if v_registry.has_voted then
        return json_build_object('success', false, 'error', 'already_voted', 'message', '이미 투표한 유권자입니다.');
    end if;
    if v_registry.admin_resend_count >= 5 then
        return json_build_object('success', false, 'error', 'limit_reached', 'message', '이 유권자에게는 5번까지 다시 보낼 수 있습니다.');
    end if;

    insert into credit_accounts (user_id) values (v_election.created_by)
    on conflict (user_id) do nothing;
    select balance into v_balance from credit_accounts where user_id = v_election.created_by for update;
    if v_balance < p_unit_price then
        return json_build_object('success', false, 'error', 'insufficient_credits', 'message', '포인트가 부족합니다.',
                                 'balance', v_balance, 'required', p_unit_price);
    end if;

    v_balance := v_balance - p_unit_price;
    update credit_accounts set balance = v_balance, updated_at = now() where user_id = v_election.created_by;
    insert into credit_transactions (user_id, amount, balance_after, tx_type, election_id, memo, created_by)
    values (v_election.created_by, -p_unit_price, v_balance, 'sms_resend', p_election_id,
            format('개별 재발송: %s', v_election.name), p_actor);

    update voter_registry set admin_resend_count = admin_resend_count + 1 where id = v_registry.id;

    return json_build_object('success', true, 'resend_count', v_registry.admin_resend_count + 1, 'balance', v_balance);
end;
$function$;

-- charge_points
CREATE OR REPLACE FUNCTION app_open_vote.charge_points(p_owner_user_id uuid, p_amount integer, p_reason text, p_actor uuid DEFAULT NULL::uuid, p_memo text DEFAULT NULL::text, p_election_id uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_balance INTEGER;
BEGIN
    IF p_owner_user_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '충전 대상 또는 금액이 올바르지 않습니다.');
    END IF;

    INSERT INTO point_wallets (owner_user_id, balance)
    VALUES (p_owner_user_id, 0)
    ON CONFLICT (owner_user_id) DO NOTHING;

    SELECT balance INTO v_balance
    FROM point_wallets
    WHERE owner_user_id = p_owner_user_id
    FOR UPDATE;

    IF v_balance + p_amount < 0 THEN
        RETURN json_build_object(
            'success', false,
            'error', 'insufficient_points',
            'message', '포인트 잔액이 부족합니다.',
            'balance', v_balance,
            'required', -p_amount
        );
    END IF;

    v_balance := v_balance + p_amount;

    UPDATE point_wallets
    SET balance = v_balance, updated_at = NOW()
    WHERE owner_user_id = p_owner_user_id;

    INSERT INTO point_ledger (owner_user_id, delta, balance_after, reason, election_id, created_by, memo)
    VALUES (p_owner_user_id, p_amount, v_balance, COALESCE(p_reason, 'charge'), p_election_id, p_actor, p_memo);

    RETURN json_build_object('success', true, 'balance', v_balance, 'delta', p_amount);
END;
$function$;
