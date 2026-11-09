-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 33-40/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- delete_integration_election
CREATE OR REPLACE FUNCTION app_open_vote.delete_integration_election(p_election_id uuid, p_actor uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_election elections%ROWTYPE;
    v_cast INTEGER;
    v_voter_count INTEGER;
    v_refund INTEGER := 0;
    v_charge JSON;
BEGIN
    IF p_election_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '선거 ID가 올바르지 않습니다.');
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended(p_election_id::TEXT, 0));

    SELECT * INTO v_election FROM elections WHERE id = p_election_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    END IF;

    IF v_election.nozolink_union_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'not_integration_election', 'message', '이 선거는 연동 선거가 아닙니다.');
    END IF;

    SELECT COUNT(*) INTO v_cast FROM ballots WHERE election_id = p_election_id;
    IF v_cast > 0 THEN
        RETURN json_build_object('success', false, 'error', 'has_votes', 'message', '이미 투표가 있어 삭제할 수 없습니다.', 'cast_count', v_cast);
    END IF;

    SELECT COUNT(*) INTO v_voter_count FROM voter_registry WHERE election_id = p_election_id;

    -- sms_token 선불 차감분 환불(양수 = 충전). member_session 은 billed_points = 0.
    IF v_election.auth_mode = 'sms_token' AND COALESCE(v_election.billed_points, 0) > 0 THEN
        v_charge := charge_union_points(
            v_election.nozolink_union_id,
            v_election.billed_points,
            'election_refund',
            p_actor,
            v_election.name,
            p_election_id
        );
        IF (v_charge ->> 'success')::BOOLEAN IS NOT TRUE THEN
            -- 환불 실패 시 전체 롤백(선거는 삭제되지 않음).
            RETURN v_charge;
        END IF;
        v_refund := v_election.billed_points;
    END IF;

    -- 감사 로그 보존: election_id FK(RESTRICT)를 끊고 삭제 이벤트를 남긴다.
    UPDATE audit_logs SET election_id = NULL WHERE election_id = p_election_id;
    INSERT INTO audit_logs (event_type, election_id, details)
    VALUES ('external_election_deleted', NULL, jsonb_build_object(
        'election_id', p_election_id,
        'union_id', v_election.nozolink_union_id,
        'auth_mode', v_election.auth_mode,
        'voter_count', v_voter_count,
        'refunded', v_refund,
        'actor', p_actor
    ));

    -- 하드 삭제: voter_registry/ballots/voter_codes 는 ON DELETE CASCADE,
    -- union_point_ledger.election_id 는 ON DELETE SET NULL(환불 원장은 union_id 로 보존).
    DELETE FROM elections WHERE id = p_election_id;

    RETURN json_build_object(
        'success', true,
        'refunded', v_refund,
        'voter_count', v_voter_count,
        'cast_count', 0
    );
END;
$function$;

-- find_user_id_by_email
CREATE OR REPLACE FUNCTION app_open_vote.find_user_id_by_email(p_email text)
 RETURNS uuid
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
    SELECT id FROM vote_auth."user" WHERE lower(email) = lower(trim(p_email)) LIMIT 1;
$function$;

-- finish_admin_notification
CREATE OR REPLACE FUNCTION app_open_vote.finish_admin_notification(p_id uuid, p_attempt integer, p_success boolean, p_error text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
 update admin_notifications set state=case when p_success then 'sent' else 'failed' end,
 sent_at=case when p_success then now() else null end,lease_until=null,
 last_error=case when p_success then null else case when p_error ~ '^(HTTP_[0-9]{3}|DELIVERY_FAILED)$' then p_error else 'DELIVERY_FAILED' end end,
 next_attempt_at=now()+interval '1 minute'*power(2,least(attempts,5))
 where id=p_id and state='sending' and attempts=p_attempt;
$function$;

-- get_election_results
CREATE OR REPLACE FUNCTION app_open_vote.get_election_results(p_election_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_election elections%rowtype;
    v_total integer;
    v_blank integer;
    v_valid integer;
    v_rows json;
begin
    select * into v_election from elections where id = p_election_id;
    if not found then
        return json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    end if;
    if v_election.status <> 'closed' then
        return json_build_object('success', false, 'error', 'results_not_available',
                                 'message', '결과는 투표가 종료된 뒤 공개됩니다.');
    end if;

    select count(*), count(*) filter (where selections -> 'blank' = 'true'::jsonb)
      into v_total, v_blank
      from ballots where election_id = p_election_id;
    v_valid := v_total - v_blank;

    if v_election.ballot_type = 'approve' then
        select json_agg(json_build_object(
                   'candidate_id', c.id,
                   'yes', coalesce(s.yes, 0),
                   'no', coalesce(s.no, 0),
                   'yes_percentage', case when coalesce(s.yes, 0) + coalesce(s.no, 0) > 0
                       then round(s.yes::numeric * 100 / (s.yes + s.no), 2) else 0 end
               ) order by c.o)
          into v_rows
          from (select e ->> 'id' as id, o from jsonb_array_elements(v_election.candidates) with ordinality t(e, o)) c
          left join (
              select a.key as id,
                     count(*) filter (where a.value = 'yes') as yes,
                     count(*) filter (where a.value = 'no') as no
                from ballots b, jsonb_each_text(b.selections -> 'approvals') a
               where b.election_id = p_election_id
               group by a.key
          ) s on s.id = c.id;
    elsif v_election.ballot_type = 'rank' then
        -- 순위 점수(보다): 순위 r 에 (max_choices - r + 1) 점. 1순위가 max_choices 점
        select json_agg(json_build_object(
                   'candidate_id', c.id,
                   'votes', coalesce(s.ranked, 0),
                   'first_choice', coalesce(s.first_choice, 0),
                   'points', coalesce(s.points, 0),
                   'rank_counts', coalesce(s.rank_counts, '[]'::json),
                   'percentage', case when v_valid > 0
                       then round(coalesce(s.first_choice, 0)::numeric * 100 / v_valid, 2) else 0 end
               ) order by c.o)
          into v_rows
          from (select e ->> 'id' as id, o from jsonb_array_elements(v_election.candidates) with ordinality t(e, o)) c
          left join (
              select x.id,
                     count(*) as ranked,
                     count(*) filter (where x.r = 1) as first_choice,
                     sum(v_election.max_choices - x.r + 1) as points,
                     (select json_agg(coalesce(cnt, 0) order by pos)
                        from generate_series(1, v_election.max_choices) pos
                        left join lateral (
                            select count(*) as cnt
                              from ballots b2, jsonb_array_elements_text(b2.selections -> 'choices') with ordinality y(id, r)
                             where b2.election_id = p_election_id and y.id = x.id and y.r = pos
                        ) z on true) as rank_counts
                from ballots b, jsonb_array_elements_text(b.selections -> 'choices') with ordinality x(id, r)
               where b.election_id = p_election_id
               group by x.id
          ) s on s.id = c.id;
    else
        select json_agg(json_build_object(
                   'candidate_id', c.id,
                   'votes', coalesce(s.votes, 0),
                   'percentage', case when v_valid > 0
                       then round(coalesce(s.votes, 0)::numeric * 100 / v_valid, 2) else 0 end
               ) order by c.o)
          into v_rows
          from (select e ->> 'id' as id, o from jsonb_array_elements(v_election.candidates) with ordinality t(e, o)) c
          left join (
              select x.id, count(*) as votes
                from ballots b, jsonb_array_elements_text(b.selections -> 'choices') x(id)
               where b.election_id = p_election_id
               group by x.id
          ) s on s.id = c.id;
    end if;

    return json_build_object(
        'success', true,
        'election_id', p_election_id,
        'ballot_type', v_election.ballot_type,
        'min_choices', v_election.min_choices,
        'max_choices', v_election.max_choices,
        'total_ballots', v_total,
        'blank_ballots', v_blank,
        'valid_ballots', v_valid,
        'candidates', coalesce(v_rows, '[]'::json)
    );
end;
$function$;

-- get_election_stats
CREATE OR REPLACE FUNCTION app_open_vote.get_election_stats(p_election_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_election RECORD;
    v_total_registry INTEGER; v_used_registry INTEGER;
    v_total_codes INTEGER; v_used_codes INTEGER;
    v_total_ballots INTEGER; v_total_voters INTEGER; v_used_voters INTEGER;
    v_remaining INTEGER; v_progress NUMERIC;
BEGIN
    SELECT id, name, status INTO v_election FROM elections WHERE id = p_election_id;
    IF NOT FOUND THEN RETURN json_build_object('error', 'Election not found'); END IF;
    SELECT COUNT(*) INTO v_total_registry FROM voter_registry WHERE election_id = p_election_id;
    SELECT COUNT(*) INTO v_used_registry  FROM voter_registry WHERE election_id = p_election_id AND has_voted = TRUE;
    SELECT COUNT(*) INTO v_total_codes    FROM voter_codes    WHERE election_id = p_election_id;
    SELECT COUNT(*) INTO v_used_codes     FROM voter_codes    WHERE election_id = p_election_id AND is_used = TRUE;
    SELECT COUNT(*) INTO v_total_ballots  FROM ballots        WHERE election_id = p_election_id;
    v_total_voters := CASE WHEN v_total_registry > 0 THEN v_total_registry ELSE v_total_codes END;
    v_used_voters  := CASE WHEN v_total_registry > 0 THEN v_used_registry  ELSE v_used_codes END;
    v_remaining    := GREATEST(v_total_voters - v_used_voters, 0);
    v_progress     := CASE WHEN v_total_voters > 0 THEN round((v_used_voters::NUMERIC / v_total_voters::NUMERIC) * 100, 2) ELSE 0 END;
    RETURN json_build_object(
        'election', json_build_object('id', v_election.id, 'name', v_election.name, 'status', v_election.status),
        'voter_registry', json_build_object('total', v_total_registry, 'used', v_used_registry, 'remaining', GREATEST(v_total_registry - v_used_registry, 0)),
        'voter_codes', json_build_object('total', v_total_voters, 'used', v_used_voters, 'remaining', v_remaining),
        'ballots', json_build_object('total', v_total_ballots),
        'progress', v_progress
    );
END;
$function$;

-- get_public_ballot_ledger
CREATE OR REPLACE FUNCTION app_open_vote.get_public_ballot_ledger(p_election_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_status text;
    v_ballots json;
    v_count integer;
    v_hash text;
begin
    select status into v_status from elections where id = p_election_id;
    if v_status is null then
        return json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    end if;
    if v_status <> 'closed' then
        return json_build_object('success', false, 'error', 'ledger_not_available',
                                 'message', '공개 원장은 투표가 종료된 뒤 공개됩니다.');
    end if;

    select count(*),
           json_agg(json_build_object('receipt_hash', receipt_hash, 'selection', selected_candidate)
                    order by receipt_hash collate "C"),
           encode(digest(coalesce(string_agg(receipt_hash || ':' || selected_candidate, E'\n'
                                             order by receipt_hash collate "C"), ''), 'sha256'), 'hex')
      into v_count, v_ballots, v_hash
      from ballots
     where election_id = p_election_id and receipt_hash is not null;

    return json_build_object('success', true,
                             'election_id', p_election_id,
                             'ballot_count', v_count,
                             'ledger_hash', v_hash,
                             'ballots', coalesce(v_ballots, '[]'::json));
end;
$function$;

-- guard_completed_voter
CREATE OR REPLACE FUNCTION app_open_vote.guard_completed_voter()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
  if old.has_voted = true then
    if new.has_voted is distinct from true then
      raise exception 'Completed vote status cannot be reset';
    end if;
    if new.token_hash is distinct from old.token_hash
       or new.code_hash is distinct from old.code_hash
       or new.election_id is distinct from old.election_id then
      raise exception 'Credentials cannot be reissued after a completed vote';
    end if;
  end if;
  return new;
end $function$;

-- guard_election_status
CREATE OR REPLACE FUNCTION app_open_vote.guard_election_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
    if new.status is distinct from old.status then
        if old.status = 'closed' then
            raise exception using errcode = 'check_violation', hint = 'closed_election_is_final',
                message = '종료된 선거는 다시 열 수 없습니다.';
        end if;
        if new.status = 'draft' then
            raise exception using errcode = 'check_violation', hint = 'cannot_return_to_draft',
                message = '시작한 선거를 준비중으로 되돌릴 수 없습니다.';
        end if;
    end if;
    if old.status = 'closed' and (
        new.ballot_type is distinct from old.ballot_type
        or new.min_choices is distinct from old.min_choices
        or new.max_choices is distinct from old.max_choices
        or new.allow_blank is distinct from old.allow_blank
        or new.candidates is distinct from old.candidates
        or new.ends_at is distinct from old.ends_at) then
        raise exception using errcode = 'check_violation', hint = 'closed_election_is_final',
            message = '종료된 선거의 내용은 바꿀 수 없습니다.';
    end if;
    return new;
end;
$function$;
