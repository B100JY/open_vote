-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 25-32/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- charge_self_resend
CREATE OR REPLACE FUNCTION app_open_vote.charge_self_resend(p_election_id uuid, p_phone text, p_unit_price integer)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_phone text := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
    v_registry voter_registry%rowtype;
    v_election elections%rowtype;
    v_balance bigint;
begin
    if p_election_id is null or length(v_phone) < 9 or p_unit_price is null or p_unit_price < 0 then
        return json_build_object('success', false, 'error', 'invalid_request');
    end if;

    select * into v_election from elections where id = p_election_id;
    if not found or v_election.status <> 'active'
       or (v_election.ends_at is not null and v_election.ends_at <= now())
       or v_election.created_by is null then
        return json_build_object('success', false, 'error', 'election_not_active');
    end if;

    select * into v_registry from voter_registry
     where election_id = p_election_id and phone = v_phone
     for update;
    if not found then
        return json_build_object('success', false, 'error', 'not_found');
    end if;
    if v_registry.has_voted then
        return json_build_object('success', false, 'error', 'already_voted');
    end if;
    if v_registry.self_resend_used then
        return json_build_object('success', false, 'error', 'already_used');
    end if;

    insert into credit_accounts (user_id) values (v_election.created_by)
    on conflict (user_id) do nothing;
    select balance into v_balance from credit_accounts where user_id = v_election.created_by for update;
    if v_balance < p_unit_price then
        return json_build_object('success', false, 'error', 'insufficient_credits');
    end if;

    v_balance := v_balance - p_unit_price;
    update credit_accounts set balance = v_balance, updated_at = now() where user_id = v_election.created_by;
    insert into credit_transactions (user_id, amount, balance_after, tx_type, election_id, memo, created_by)
    values (v_election.created_by, -p_unit_price, v_balance, 'sms_resend', p_election_id,
            format('유권자 본인 재발송: %s', v_election.name), null);

    update voter_registry set self_resend_used = true where id = v_registry.id;

    return json_build_object('success', true, 'voter_id', v_registry.id);
end;
$function$;

-- charge_union_points
CREATE OR REPLACE FUNCTION app_open_vote.charge_union_points(p_union_id uuid, p_amount integer, p_reason text, p_actor uuid DEFAULT NULL::uuid, p_memo text DEFAULT NULL::text, p_election_id uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_balance INTEGER;
BEGIN
    IF p_union_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '대상 조합 또는 금액이 올바르지 않습니다.');
    END IF;

    INSERT INTO union_point_wallets (union_id, balance)
    VALUES (p_union_id, 0)
    ON CONFLICT (union_id) DO NOTHING;

    SELECT balance INTO v_balance FROM union_point_wallets WHERE union_id = p_union_id FOR UPDATE;

    IF v_balance + p_amount < 0 THEN
        RETURN json_build_object('success', false, 'error', 'insufficient_points', 'message', '포인트 잔액이 부족합니다.', 'balance', v_balance, 'required', -p_amount);
    END IF;

    v_balance := v_balance + p_amount;
    UPDATE union_point_wallets SET balance = v_balance, updated_at = NOW() WHERE union_id = p_union_id;

    INSERT INTO union_point_ledger (union_id, delta, balance_after, reason, election_id, created_by, memo)
    VALUES (p_union_id, p_amount, v_balance, COALESCE(p_reason, 'charge'), p_election_id, p_actor, p_memo);

    RETURN json_build_object('success', true, 'balance', v_balance, 'delta', p_amount);
END;
$function$;

-- claim_admin_notifications
CREATE OR REPLACE FUNCTION app_open_vote.claim_admin_notifications()
 RETURNS SETOF app_open_vote.admin_notifications
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare token uuid; claimed integer;
begin
 update admin_notifications n set state='skipped',lease_until=null
 from notification_settings s where s.id=true and n.state in ('pending','failed','sending')
 and (not s.enabled or (n.kind='signup' and not s.signup_enabled) or (n.kind='election_created' and not s.election_enabled) or (n.kind='vote_cast' and not s.vote_enabled));
 update notification_dispatch_lock set owner=gen_random_uuid(),lease_until=now()+interval '70 seconds'
 where id=true and lease_until<=now() returning owner into token;
 if token is null then return; end if;
 return query with due as (
 select id from admin_notifications where attempts<5 and next_attempt_at<=now()
 and (state in ('pending','failed') or (state='sending' and lease_until<now()))
 order by created_at limit 10 for update skip locked
 ) update admin_notifications n set state='sending',attempts=attempts+1,lease_until=now()+interval '2 minutes',lease_token=token
 from due where n.id=due.id returning n.*;
 get diagnostics claimed = ROW_COUNT;
 if claimed=0 then update notification_dispatch_lock set owner=null,lease_until=now() where owner=token; end if;
end $function$;

-- claim_login_attempt
CREATE OR REPLACE FUNCTION app_open_vote.claim_login_attempt(p_email_hash text, p_ip_hash text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
  email_count integer;
  ip_count integer;
BEGIN
  IF p_email_hash !~ '^[a-f0-9]{64}$' OR p_ip_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid login counter';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_ip_hash, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_email_hash, 1));
  SELECT count(*) INTO email_count FROM login_attempts
    WHERE email_hash = p_email_hash AND created_at >= now() - interval '15 minutes';
  SELECT count(*) INTO ip_count FROM login_attempts
    WHERE ip_hash = p_ip_hash AND created_at >= now() - interval '15 minutes';
  IF email_count >= 10 OR ip_count >= 30 THEN
    RETURN false;
  END IF;
  INSERT INTO login_attempts(email_hash, ip_hash) VALUES (p_email_hash, p_ip_hash);
  RETURN true;
END;
$function$;

-- claim_signup_attempt
CREATE OR REPLACE FUNCTION app_open_vote.claim_signup_attempt(p_email_hash text, p_ip_hash text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
  email_count integer;
  ip_count integer;
BEGIN
  IF p_email_hash !~ '^[a-f0-9]{64}$' OR p_ip_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid signup counter';
  END IF;

  -- IP 하나에 연속 가입이 걸려도 같은 시간창에서 정확하게 차단한다.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_ip_hash, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_email_hash, 1));

  SELECT count(*) INTO email_count FROM signup_attempts
    WHERE email_hash = p_email_hash AND created_at >= now() - interval '24 hours';
  SELECT count(*) INTO ip_count FROM signup_attempts
    WHERE ip_hash = p_ip_hash AND created_at >= now() - interval '1 hour';
  IF email_count >= 3 OR ip_count >= 10 THEN
    RETURN false;
  END IF;
  INSERT INTO signup_attempts(email_hash, ip_hash) VALUES (p_email_hash, p_ip_hash);
  RETURN true;
END;
$function$;

-- close_expired_elections
CREATE OR REPLACE FUNCTION app_open_vote.close_expired_elections()
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_count integer;
begin
    update elections
       set status = 'closed', updated_at = now()
     where status in ('active', 'paused')
       and ends_at is not null
       and ends_at <= now();
    get diagnostics v_count = row_count;
    return v_count;
end;
$function$;

-- create_billed_election
CREATE OR REPLACE FUNCTION app_open_vote.create_billed_election(p_creator uuid, p_name text, p_description text, p_candidates jsonb, p_voters jsonb, p_unit_price integer, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_ballot_type text DEFAULT 'single'::text, p_min_choices integer DEFAULT 1, p_max_choices integer DEFAULT 1, p_allow_blank boolean DEFAULT false)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_count integer;
    v_cost bigint;
    v_balance bigint;
    v_election_id uuid;
    v_voter jsonb;
    v_email text;
    v_phone text;
    v_n_candidates integer;
    v_min integer := coalesce(p_min_choices, 1);
    v_max integer := coalesce(p_max_choices, 1);
begin
    if p_creator is null or p_name is null or trim(p_name) = '' then
        return json_build_object('success', false, 'error', 'invalid_request', 'message', '생성자 또는 투표명이 올바르지 않습니다.');
    end if;

    if p_candidates is null or jsonb_typeof(p_candidates) <> 'array' or jsonb_array_length(p_candidates) = 0 then
        return json_build_object('success', false, 'error', 'invalid_candidates', 'message', '투표 항목이 필요합니다.');
    end if;
    v_n_candidates := jsonb_array_length(p_candidates);

    if exists (select 1 from jsonb_array_elements(p_candidates) c
                where coalesce(c ->> 'id', '') !~ '^[A-Za-z0-9_-]{1,64}$' or c ->> 'id' = 'BLANK'
                   or coalesce(trim(c ->> 'name'), '') = '')
       or (select count(distinct c ->> 'id') from jsonb_array_elements(p_candidates) c) <> v_n_candidates then
        return json_build_object('success', false, 'error', 'invalid_candidates', 'message', '투표 항목의 이름이나 식별자가 올바르지 않습니다.');
    end if;

    if p_ballot_type is null or p_ballot_type not in ('single', 'multi', 'rank', 'approve') then
        return json_build_object('success', false, 'error', 'invalid_ballot_type', 'message', '알 수 없는 투표 방식입니다.');
    end if;
    if p_ballot_type in ('single', 'approve') then
        v_min := 1; v_max := 1;
    elsif v_min < 1 or v_max < v_min or v_max > v_n_candidates then
        return json_build_object('success', false, 'error', 'invalid_choice_range',
                                 'message', format('선택 개수는 1개 이상, 항목 수(%s개) 이하로 정해주세요.', v_n_candidates));
    end if;

    if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
        return json_build_object('success', false, 'error', 'invalid_period', 'message', '투표 마감은 시작보다 뒤여야 합니다.');
    end if;
    if p_ends_at <= now() then
        return json_build_object('success', false, 'error', 'invalid_period', 'message', '투표 마감 시각이 이미 지났습니다.');
    end if;

    if p_voters is null or jsonb_typeof(p_voters) <> 'array' or jsonb_array_length(p_voters) = 0 then
        return json_build_object('success', false, 'error', 'invalid_voters', 'message', '유권자 명부가 필요합니다.');
    end if;

    if p_unit_price is null or p_unit_price < 0 then
        return json_build_object('success', false, 'error', 'invalid_unit_price', 'message', '유권자 단가가 올바르지 않습니다.');
    end if;

    v_count := jsonb_array_length(p_voters);
    v_cost := v_count::bigint * p_unit_price;

    insert into credit_accounts (user_id) values (p_creator)
    on conflict (user_id) do nothing;

    select balance into v_balance from credit_accounts where user_id = p_creator for update;

    if v_balance < v_cost then
        return json_build_object('success', false, 'error', 'insufficient_credits', 'message', '포인트 잔액이 부족합니다.',
                                 'balance', v_balance, 'required', v_cost);
    end if;

    insert into elections (name, description, candidates, total_voter_codes, created_by, starts_at, ends_at,
                           auth_mode, ballot_type, min_choices, max_choices, allow_blank)
    values (trim(p_name), nullif(trim(coalesce(p_description, '')), ''), p_candidates, v_count, p_creator,
            p_starts_at, p_ends_at,
            -- 전원 휴대폰이면 문자 링크 전용, 아니면 이메일 로그인 투표도 허용
            case when not exists (select 1 from jsonb_array_elements(p_voters) v
                                   where coalesce(regexp_replace(coalesce(v ->> 'phone', ''), '[^0-9]', '', 'g'), '') = '')
                 then 'sms_token' else 'email_link' end,
            p_ballot_type, v_min, v_max, coalesce(p_allow_blank, false))
    returning id into v_election_id;

    for v_voter in select * from jsonb_array_elements(p_voters) loop
        v_email := nullif(lower(trim(coalesce(v_voter ->> 'email', ''))), '');
        v_phone := nullif(regexp_replace(coalesce(v_voter ->> 'phone', ''), '[^0-9]', '', 'g'), '');

        if v_email is null and v_phone is null then
            raise exception 'voter_contact_missing' using errcode = 'check_violation';
        end if;

        insert into voter_registry (election_id, email, phone, voter_name)
        values (v_election_id, v_email, v_phone, nullif(trim(coalesce(v_voter ->> 'name', '')), ''));
    end loop;

    v_balance := v_balance - v_cost;

    update credit_accounts set balance = v_balance, updated_at = now() where user_id = p_creator;

    insert into credit_transactions (user_id, amount, balance_after, tx_type, election_id, memo, created_by)
    values (p_creator, -v_cost, v_balance, 'vote_creation', v_election_id,
            format('투표 생성: %s (유권자 %s명 × %s)', trim(p_name), v_count, p_unit_price), p_creator);

    return json_build_object('success', true, 'election_id', v_election_id,
                             'voter_count', v_count, 'cost', v_cost, 'balance', v_balance);
exception
    when unique_violation then
        return json_build_object('success', false, 'error', 'duplicate_voter',
                                 'message', '유권자 명부에 중복된 이메일 또는 전화번호가 있습니다.');
    when check_violation then
        return json_build_object('success', false, 'error', 'invalid_voter',
                                 'message', '이메일 또는 전화번호가 없는 유권자가 있습니다.');
end;
$function$;

-- create_election_with_billing
CREATE OR REPLACE FUNCTION app_open_vote.create_election_with_billing(p_name text, p_description text, p_candidates jsonb, p_auth_mode text, p_nozolink_union_id uuid, p_owner_user_id uuid, p_created_by uuid, p_voters jsonb, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_credit_per_voter integer DEFAULT 10, p_token_ttl_hours integer DEFAULT 168)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_election_id UUID;
    v_voter_count INTEGER;
    v_cost INTEGER := 0;
    v_balance INTEGER := 0;
    v_charge JSON;
    v_voter JSONB;
    v_token TEXT;
    v_token_hash TEXT;
    v_registry_id UUID;
    v_sms_targets JSONB := '[]'::JSONB;
    v_phone TEXT;
    v_suffix TEXT;
BEGIN
    IF p_auth_mode NOT IN ('member_session', 'sms_token') THEN
        RETURN json_build_object('success', false, 'error', 'invalid_auth_mode', 'message', '지원하지 않는 인증 방식입니다.');
    END IF;

    IF p_name IS NULL OR trim(p_name) = '' THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '투표명을 입력해주세요.');
    END IF;

    IF p_candidates IS NULL OR jsonb_typeof(p_candidates) <> 'array' OR jsonb_array_length(p_candidates) = 0 THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '최소 한 개 이상의 투표 항목이 필요합니다.');
    END IF;

    IF p_voters IS NULL OR jsonb_typeof(p_voters) <> 'array' OR jsonb_array_length(p_voters) = 0 THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '유권자 명부가 비어 있습니다.');
    END IF;

    v_voter_count := jsonb_array_length(p_voters);
    IF v_voter_count > 10000 THEN
        RETURN json_build_object('success', false, 'error', 'too_many_voters', 'message', '유권자는 한 번에 최대 10,000명까지 등록할 수 있습니다.');
    END IF;

    -- 과금(중요 안건만): 연동 조합 지갑에서 유권자당 포인트 선불 차감
    IF p_auth_mode = 'sms_token' THEN
        IF p_nozolink_union_id IS NULL THEN
            RETURN json_build_object('success', false, 'error', 'union_required', 'message', '중요 안건은 연동 조합 정보가 필요합니다.');
        END IF;

        v_cost := v_voter_count * GREATEST(p_credit_per_voter, 0);

        INSERT INTO union_point_wallets (union_id, balance)
        VALUES (p_nozolink_union_id, 0)
        ON CONFLICT (union_id) DO NOTHING;

        SELECT balance INTO v_balance FROM union_point_wallets WHERE union_id = p_nozolink_union_id FOR UPDATE;

        IF v_balance < v_cost THEN
            RETURN json_build_object('success', false, 'error', 'insufficient_points', 'message', '포인트 잔액이 부족합니다. 충전 후 다시 시도해주세요.', 'required', v_cost, 'balance', v_balance);
        END IF;
    END IF;

    INSERT INTO elections (
        name, description, candidates, total_voter_codes, status,
        auth_mode, nozolink_union_id, credit_per_voter, billed_owner_user_id, billed_points,
        created_by, starts_at, ends_at
    )
    VALUES (
        trim(p_name), NULLIF(trim(COALESCE(p_description, '')), ''), p_candidates, v_voter_count, 'draft',
        p_auth_mode, p_nozolink_union_id,
        CASE WHEN p_auth_mode = 'sms_token' THEN p_credit_per_voter ELSE 0 END,
        NULL,
        v_cost,
        p_created_by, p_starts_at, p_ends_at
    )
    RETURNING id INTO v_election_id;

    FOR v_voter IN SELECT * FROM jsonb_array_elements(p_voters)
    LOOP
        IF p_auth_mode = 'member_session' THEN
            IF (v_voter ->> 'auth_user_id') IS NULL THEN
                CONTINUE;
            END IF;
            INSERT INTO voter_registry (election_id, auth_user_id, display_name, external_member_id, invited_at)
            VALUES (
                v_election_id,
                (v_voter ->> 'auth_user_id')::UUID,
                NULLIF(trim(COALESCE(v_voter ->> 'name', '')), ''),
                CASE WHEN (v_voter ->> 'external_member_id') ~ '^[0-9a-fA-F-]{36}$' THEN (v_voter ->> 'external_member_id')::UUID ELSE NULL END,
                NOW()
            )
            ON CONFLICT (election_id, auth_user_id) WHERE auth_user_id IS NOT NULL DO NOTHING;
        ELSE
            v_phone := NULLIF(trim(COALESCE(v_voter ->> 'phone', '')), '');
            IF v_phone IS NULL THEN
                CONTINUE;
            END IF;
            v_suffix := right(regexp_replace(v_phone, '\D', '', 'g'), 4);
            v_token := encode(gen_random_bytes(18), 'hex');
            v_token_hash := encode(digest(v_token, 'sha256'), 'hex');

            INSERT INTO voter_registry (
                election_id, phone, phone_suffix, display_name, external_member_id,
                token_hash, token_expires_at, invited_at
            )
            VALUES (
                v_election_id, v_phone, v_suffix,
                NULLIF(trim(COALESCE(v_voter ->> 'name', '')), ''),
                CASE WHEN (v_voter ->> 'external_member_id') ~ '^[0-9a-fA-F-]{36}$' THEN (v_voter ->> 'external_member_id')::UUID ELSE NULL END,
                v_token_hash, NOW() + make_interval(hours => p_token_ttl_hours), NOW()
            )
            RETURNING id INTO v_registry_id;

            v_sms_targets := v_sms_targets || jsonb_build_object(
                'registry_id', v_registry_id, 'phone', v_phone, 'token', v_token, 'name', COALESCE(v_voter ->> 'name', '')
            );
        END IF;
    END LOOP;

    SELECT COUNT(*) INTO v_voter_count FROM voter_registry WHERE election_id = v_election_id;

    IF p_auth_mode = 'sms_token' THEN
        v_cost := v_voter_count * GREATEST(p_credit_per_voter, 0);
        v_charge := charge_union_points(p_nozolink_union_id, -v_cost, 'election_charge', p_created_by, p_name, v_election_id);
        IF (v_charge ->> 'success')::BOOLEAN IS NOT TRUE THEN
            DELETE FROM elections WHERE id = v_election_id;
            RETURN v_charge;
        END IF;
        UPDATE elections SET total_voter_codes = v_voter_count, billed_points = v_cost WHERE id = v_election_id;
    ELSE
        UPDATE elections SET total_voter_codes = v_voter_count WHERE id = v_election_id;
    END IF;

    INSERT INTO audit_logs (event_type, election_id, details)
    VALUES ('external_election_created', v_election_id, jsonb_build_object(
        'auth_mode', p_auth_mode, 'union_id', p_nozolink_union_id, 'voter_count', v_voter_count,
        'charged', v_cost, 'actor', p_created_by
    ));

    RETURN json_build_object(
        'success', true,
        'election_id', v_election_id,
        'auth_mode', p_auth_mode,
        'voter_count', v_voter_count,
        'charged', CASE WHEN p_auth_mode = 'sms_token' THEN v_cost ELSE 0 END,
        'sms_targets', CASE WHEN p_auth_mode = 'sms_token' THEN v_sms_targets ELSE '[]'::JSONB END
    );
END;
$function$;
