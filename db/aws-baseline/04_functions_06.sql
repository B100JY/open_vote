-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 41-48/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- normalize_ballot_selection
CREATE OR REPLACE FUNCTION app_open_vote.normalize_ballot_selection(p_candidates jsonb, p_ballot_type text, p_min integer, p_max integer, p_allow_blank boolean, p_selection jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_ids text[];
    v_choices text[];
    v_parts text[] := '{}';
    v_id text;
    v_val text;
    v_n integer;
begin
    select coalesce(array_agg(c ->> 'id' order by o), '{}')
      into v_ids
      from jsonb_array_elements(coalesce(p_candidates, '[]'::jsonb)) with ordinality as t(c, o);

    if p_selection is null or jsonb_typeof(p_selection) <> 'object' then
        return jsonb_build_object('ok', false, 'error', 'invalid_selection', 'message', '선택 내용이 올바르지 않습니다.');
    end if;

    if p_selection -> 'blank' = 'true'::jsonb then
        if not coalesce(p_allow_blank, false) then
            return jsonb_build_object('ok', false, 'error', 'blank_not_allowed', 'message', '이 투표는 기권을 허용하지 않습니다.');
        end if;
        return jsonb_build_object('ok', true, 'canonical', 'BLANK', 'selections', jsonb_build_object('blank', true));
    end if;

    if p_ballot_type = 'approve' then
        if jsonb_typeof(p_selection -> 'approvals') is distinct from 'object' then
            return jsonb_build_object('ok', false, 'error', 'invalid_selection', 'message', '찬성/반대 표시가 올바르지 않습니다.');
        end if;
        if exists (select 1 from jsonb_object_keys(p_selection -> 'approvals') k where not (k = any (v_ids))) then
            return jsonb_build_object('ok', false, 'error', 'invalid_candidate', 'message', '선택할 수 없는 항목입니다.');
        end if;
        foreach v_id in array v_ids loop
            v_val := p_selection -> 'approvals' ->> v_id;
            if v_val is null or v_val not in ('yes', 'no') then
                return jsonb_build_object('ok', false, 'error', 'incomplete_selection',
                                          'message', '모든 항목에 찬성 또는 반대를 표시해주세요.');
            end if;
            v_parts := v_parts || (v_id || ':' || v_val);
        end loop;
        return jsonb_build_object('ok', true,
                                  'canonical', array_to_string(v_parts, ','),
                                  'selections', jsonb_build_object('approvals', p_selection -> 'approvals'));
    end if;

    if jsonb_typeof(p_selection -> 'choices') is distinct from 'array'
       or exists (select 1 from jsonb_array_elements(p_selection -> 'choices') e where jsonb_typeof(e) <> 'string') then
        return jsonb_build_object('ok', false, 'error', 'invalid_selection', 'message', '선택 내용이 올바르지 않습니다.');
    end if;

    select coalesce(array_agg(e order by o), '{}')
      into v_choices
      from jsonb_array_elements_text(p_selection -> 'choices') with ordinality as t(e, o);
    v_n := cardinality(v_choices);

    if v_n = 0 then
        return jsonb_build_object('ok', false, 'error', 'empty_selection', 'message', '항목을 선택해주세요.');
    end if;
    if (select count(distinct x) from unnest(v_choices) x) <> v_n then
        return jsonb_build_object('ok', false, 'error', 'duplicate_choice', 'message', '같은 항목을 두 번 선택할 수 없습니다.');
    end if;
    if exists (select 1 from unnest(v_choices) x where not (x = any (v_ids))) then
        return jsonb_build_object('ok', false, 'error', 'invalid_candidate', 'message', '선택할 수 없는 항목입니다.');
    end if;

    if p_ballot_type = 'single' then
        if v_n <> 1 then
            return jsonb_build_object('ok', false, 'error', 'choice_count', 'message', '한 항목만 선택할 수 있습니다.');
        end if;
    elsif p_ballot_type in ('multi', 'rank') then
        if v_n < p_min or v_n > p_max then
            return jsonb_build_object('ok', false, 'error', 'choice_count',
                'message', case when p_min = p_max then format('%s개를 선택해주세요.', p_max)
                                else format('%s~%s개를 선택해주세요.', p_min, p_max) end);
        end if;
    else
        return jsonb_build_object('ok', false, 'error', 'invalid_ballot_type', 'message', '알 수 없는 투표 방식입니다.');
    end if;

    if p_ballot_type = 'rank' then
        return jsonb_build_object('ok', true,
                                  'canonical', array_to_string(v_choices, '>'),
                                  'selections', jsonb_build_object('choices', to_jsonb(v_choices)));
    end if;

    -- single/multi: 후보 등록 순서로 정렬해 정규화
    select array_agg(id order by o) into v_choices
      from unnest(v_ids) with ordinality as u(id, o)
     where id = any (v_choices);

    return jsonb_build_object('ok', true,
                              'canonical', array_to_string(v_choices, ','),
                              'selections', jsonb_build_object('choices', to_jsonb(v_choices)));
end;
$function$;

-- queue_admin_notification
CREATE OR REPLACE FUNCTION app_open_vote.queue_admin_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare k text; t text; e uuid; allowed boolean; cfg notification_settings%rowtype;
begin
 select * into strict cfg from notification_settings where id=true;
 if TG_TABLE_NAME='members' then k:='signup'; t:='새 회원이 가입했습니다'; allowed:=cfg.signup_enabled;
 elsif TG_TABLE_NAME='elections' then k:='election_created'; t:=left(NEW.name,120); e:=NEW.id; allowed:=cfg.election_enabled;
 else k:='vote_cast'; e:=NEW.election_id; select left(name,120) into t from elections where id=e; allowed:=cfg.vote_enabled;
 end if;
 insert into admin_notifications(kind,election_id,title,state)
 values(k,e,coalesce(t,'투표'),case when cfg.enabled and allowed then 'pending' else 'skipped' end);
 return NEW;
end $function$;

-- record_rate_limit_attempt
CREATE OR REPLACE FUNCTION app_open_vote.record_rate_limit_attempt(p_ip_address text, p_endpoint text, p_max_attempts integer, p_block_duration_ms integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
BEGIN
    INSERT INTO rate_limits (ip_address, endpoint, attempt_count, last_attempt_at)
    VALUES (p_ip_address, p_endpoint, 1, NOW())
    ON CONFLICT (id) DO UPDATE SET attempt_count = rate_limits.attempt_count + 1, last_attempt_at = NOW();
    IF (SELECT attempt_count FROM rate_limits WHERE ip_address = p_ip_address AND endpoint = p_endpoint) >= p_max_attempts THEN
        UPDATE rate_limits SET blocked_until = NOW() + (p_block_duration_ms / 1000.0) * INTERVAL '1 second'
        WHERE ip_address = p_ip_address AND endpoint = p_endpoint;
    END IF;
END;
$function$;

-- refund_admin_resend
CREATE OR REPLACE FUNCTION app_open_vote.refund_admin_resend(p_election_id uuid, p_voter_id uuid, p_unit_price integer, p_actor uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_creator uuid;
    v_name text;
    v_balance bigint;
begin
    update voter_registry set admin_resend_count = admin_resend_count - 1
     where id = p_voter_id and election_id = p_election_id and admin_resend_count > 0;
    if not found then
        return json_build_object('success', false, 'error', 'not_found');
    end if;

    select created_by, name into v_creator, v_name from elections where id = p_election_id;
    if v_creator is null or p_unit_price is null or p_unit_price <= 0 then
        return json_build_object('success', true, 'refunded', 0);
    end if;

    select balance into v_balance from credit_accounts where user_id = v_creator for update;
    v_balance := coalesce(v_balance, 0) + p_unit_price;
    update credit_accounts set balance = v_balance, updated_at = now() where user_id = v_creator;
    insert into credit_transactions (user_id, amount, balance_after, tx_type, election_id, memo, created_by)
    values (v_creator, p_unit_price, v_balance, 'refund', p_election_id,
            format('개별 재발송 실패 환불: %s', v_name), p_actor);

    return json_build_object('success', true, 'refunded', p_unit_price);
end;
$function$;

-- refund_self_resend
CREATE OR REPLACE FUNCTION app_open_vote.refund_self_resend(p_election_id uuid, p_voter_id uuid, p_unit_price integer)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_creator uuid;
    v_name text;
    v_balance bigint;
begin
    update voter_registry set self_resend_used = false
     where id = p_voter_id and election_id = p_election_id and self_resend_used = true;
    if not found then
        return json_build_object('success', false, 'error', 'not_found');
    end if;

    select created_by, name into v_creator, v_name from elections where id = p_election_id;
    if v_creator is null or p_unit_price is null or p_unit_price <= 0 then
        return json_build_object('success', true, 'refunded', 0);
    end if;

    select balance into v_balance from credit_accounts where user_id = v_creator for update;
    v_balance := coalesce(v_balance, 0) + p_unit_price;
    update credit_accounts set balance = v_balance, updated_at = now() where user_id = v_creator;
    insert into credit_transactions (user_id, amount, balance_after, tx_type, election_id, memo, created_by)
    values (v_creator, p_unit_price, v_balance, 'refund', p_election_id,
            format('유권자 본인 재발송 실패 환불: %s', v_name), null);

    return json_build_object('success', true, 'refunded', p_unit_price);
end;
$function$;

-- release_notification_dispatch
CREATE OR REPLACE FUNCTION app_open_vote.release_notification_dispatch(p_token uuid)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
 update notification_dispatch_lock set owner=null,lease_until=now()+interval '1100 milliseconds' where owner=p_token;
$function$;

-- restore_voter_tokens
CREATE OR REPLACE FUNCTION app_open_vote.restore_voter_tokens(p_election_id uuid, p_tokens jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare v_count integer;
begin
  if p_election_id is null or p_tokens is null or jsonb_typeof(p_tokens) <> 'array' then return 0; end if;
  update voter_registry vr
     set token_hash = t.previous_hash, code_hash = t.previous_code_hash
    from (select (item ->> 'id')::uuid as id, item ->> 'hash' as hash,
                 item ->> 'previous_hash' as previous_hash, item ->> 'previous_code_hash' as previous_code_hash
            from jsonb_array_elements(p_tokens) item) t
   where vr.id=t.id and vr.election_id=p_election_id
     and vr.has_voted=false and vr.token_hash=t.hash;
  get diagnostics v_count = row_count;
  return v_count;
end $function$;
