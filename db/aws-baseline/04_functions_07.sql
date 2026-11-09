-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 49-56/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- rotate_voter_tokens
CREATE OR REPLACE FUNCTION app_open_vote.rotate_voter_tokens(p_election_id uuid, p_tokens jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare
    v_previous jsonb;
begin
    if p_election_id is null or p_tokens is null or jsonb_typeof(p_tokens) <> 'array' then
        return '[]'::jsonb;
    end if;

    with t as (
        select (item ->> 'id')::uuid as id
          from jsonb_array_elements(p_tokens) item
         where item ->> 'hash' ~ '^[a-f0-9]{64}$'
    ), locked as (
        select vr.id, vr.token_hash, vr.code_hash
          from voter_registry vr join t on t.id = vr.id
         where vr.election_id = p_election_id and vr.has_voted = false
         for update of vr
    )
    select coalesce(jsonb_agg(jsonb_build_object('id', id, 'previous_hash', token_hash,
                                                 'previous_code_hash', code_hash)), '[]'::jsonb)
      into v_previous
      from locked;

    update voter_registry vr
       set token_hash = t.hash,
           code_hash = case when t.code_hash ~ '^[a-f0-9]{64}$' then t.code_hash else vr.code_hash end
      from (select (item ->> 'id')::uuid as id, item ->> 'hash' as hash, item ->> 'code_hash' as code_hash
              from jsonb_array_elements(p_tokens) item
             where item ->> 'hash' ~ '^[a-f0-9]{64}$') t
     where vr.id = t.id and vr.election_id = p_election_id and vr.has_voted = false;

    return v_previous;
end;
$function$;

-- sms_legacy_credit
CREATE OR REPLACE FUNCTION app_open_vote.sms_legacy_credit(p_election_id uuid, p_registry_id uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
 select case when v.invited_at is null and not exists(select 1 from sms_dispatches d where d.registry_id=v.id and d.state='sent')
 then coalesce((select least(2147483647,greatest(0,-t.amount / nullif(e.total_voter_codes,0)))::integer from credit_transactions t
 where t.election_id=e.id and t.user_id=e.created_by and t.tx_type='vote_creation' and t.amount<0 order by t.created_at limit 1),0)
 else 0 end
 from elections e join voter_registry v on v.election_id=e.id where e.id=p_election_id and v.id=p_registry_id;
$function$;

-- sms_quote
CREATE OR REPLACE FUNCTION app_open_vote.sms_quote(p_election_id uuid, p_voter_ids uuid[], p_standard integer, p_compact integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
 select jsonb_build_object('count',count(v.id),'balance',coalesce((select balance from credit_accounts where user_id=e.created_by),0),
 'standard',coalesce(sum(greatest(0,p_standard-coalesce(sms_legacy_credit(e.id,v.id),0))),0),
 'compact',coalesce(sum(greatest(0,p_compact-coalesce(sms_legacy_credit(e.id,v.id),0))),0),
 'legacyCredit',coalesce(sum(sms_legacy_credit(e.id,v.id)),0))
 from elections e left join voter_registry v on v.election_id=e.id and v.id=any(p_voter_ids) where e.id=p_election_id group by e.id;
$function$;

-- sms_reserve
CREATE OR REPLACE FUNCTION app_open_vote.sms_reserve(p_election_id uuid, p_voter_ids uuid[], p_format text, p_kind text, p_price integer, p_actor uuid DEFAULT NULL::uuid, p_only_uninvited boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare e elections%rowtype; v voter_registry%rowtype; ids uuid[]; wanted integer; required bigint:=0; balance_now bigint; credit integer; d uuid; items jsonb:='[]';
begin
 if p_format not in ('standard','compact') or p_kind not in ('bulk','admin','self') or p_price is null or p_price<0 or coalesce(cardinality(p_voter_ids),0)=0 then
 return jsonb_build_object('ok',false,'error','invalid_request'); end if;
 select * into e from elections where id=p_election_id for update;
 if not found or e.status<>'active' or (e.ends_at is not null and e.ends_at<=clock_timestamp()) then return jsonb_build_object('ok',false,'error','not_active'); end if;
 if e.created_by is null then return jsonb_build_object('ok',false,'error','owner_required'); end if;
 select count(distinct x) into wanted from unnest(p_voter_ids) x;
 -- 모든 접수/정산 경로는 election → registry → account 순서로 잠근다.
 select array_agg(x.id order by x.id) into ids from (select r.id from voter_registry r where r.election_id=e.id and r.id=any(p_voter_ids)
 and not r.has_voted and r.phone is not null and (not p_only_uninvited or r.invited_at is null) order by r.id for update) x;
 if coalesce(cardinality(ids),0)<>wanted then return jsonb_build_object('ok',false,'error','targets_changed'); end if;
 if exists(select 1 from sms_dispatches where registry_id=any(ids) and state in ('pending','unknown')) then return jsonb_build_object('ok',false,'error','dispatch_pending'); end if;
 for v in select * from voter_registry where id=any(ids) order by id loop
  if p_kind='admin' and v.admin_resend_count>=5 then return jsonb_build_object('ok',false,'error','limit_reached'); end if;
  if p_kind='self' and v.self_resend_used then return jsonb_build_object('ok',false,'error','limit_reached'); end if;
  credit:=coalesce(sms_legacy_credit(e.id,v.id),0);
  required:=required+greatest(0,p_price-credit);
 end loop;
 insert into credit_accounts(user_id) values(e.created_by) on conflict(user_id) do nothing;
 select balance into balance_now from credit_accounts where user_id=e.created_by for update;
 if balance_now<required then return jsonb_build_object('ok',false,'error','insufficient_credits','balance',balance_now,'required',required); end if;
 for v in select * from voter_registry where id=any(ids) order by id loop
  credit:=coalesce(sms_legacy_credit(e.id,v.id),0);
  insert into sms_dispatches(election_id,registry_id,owner_id,actor_id,format,kind,price,charged,rebate)
  values(e.id,v.id,e.created_by,p_actor,p_format,p_kind,p_price,greatest(0,p_price-credit),greatest(0,credit-p_price)) returning id into d;
  if p_kind='admin' then update voter_registry set admin_resend_count=admin_resend_count+1 where id=v.id; end if;
  if p_kind='self' then update voter_registry set self_resend_used=true where id=v.id; end if;
  items:=items||jsonb_build_array(jsonb_build_object('id',v.id,'dispatch',d,'resendCount',v.admin_resend_count+case when p_kind='admin' then 1 else 0 end));
 end loop;
 update credit_accounts set balance=balance-required,updated_at=now() where user_id=e.created_by;
 if required>0 then insert into credit_transactions(user_id,amount,balance_after,tx_type,election_id,memo,created_by)
 values(e.created_by,-required,balance_now-required,'sms_resend',e.id,format('문자 발송 예약: %s건 (%s)',cardinality(ids),p_format),coalesce(p_actor,e.created_by)); end if;
 return jsonb_build_object('ok',true,'items',items,'reserved',required,'balance',balance_now-required);
end $function$;

-- sms_settle
CREATE OR REPLACE FUNCTION app_open_vote.sms_settle(p_id uuid, p_state text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare d sms_dispatches%rowtype; eid uuid; rid uuid; refund integer; b bigint;
begin
 if p_state not in ('sent','failed','unknown') then raise exception 'invalid_state'; end if;
 select election_id,registry_id into eid,rid from sms_dispatches where id=p_id;
 if not found then raise exception 'dispatch_not_found'; end if;
 perform 1 from elections where id=eid for update;
 perform 1 from voter_registry where id=rid for update;
 select * into d from sms_dispatches where id=p_id for update;
 if d.state in ('sent','failed') then return jsonb_build_object('state',d.state,'refund',0); end if;
 if p_state='unknown' then update sms_dispatches set state='unknown' where id=p_id; return jsonb_build_object('state','unknown','refund',0); end if;
 refund:=case when p_state='sent' then d.rebate else d.charged end;
 if refund>0 then
 update credit_accounts set balance=balance+refund,updated_at=now() where user_id=d.owner_id returning balance into b;
 insert into credit_transactions(user_id,amount,balance_after,tx_type,election_id,memo,created_by)
 values(d.owner_id,refund,b,'refund',d.election_id,case when p_state='sent' then '선차감 문자비 차액 반환' else '문자 발송 실패 예약액 반환' end,coalesce(d.actor_id,d.owner_id));
 end if;
 if p_state='sent' then update voter_registry set invited_at=now() where id=d.registry_id;
 else
 if d.kind='admin' then update voter_registry set admin_resend_count=greatest(0,admin_resend_count-1) where id=d.registry_id; end if;
 if d.kind='self' then update voter_registry set self_resend_used=false where id=d.registry_id; end if;
 end if;
 update sms_dispatches set state=p_state where id=p_id;
 return jsonb_build_object('state',p_state,'refund',refund);
end $function$;

-- sms_settle_many
CREATE OR REPLACE FUNCTION app_open_vote.sms_settle_many(p_items jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare item jsonb; r jsonb; total bigint:=0;
begin
 for item in select value from jsonb_array_elements(p_items) order by value->>'id' loop
 r:=sms_settle((item->>'id')::uuid,item->>'state'); total:=total+coalesce((r->>'refund')::integer,0);
 end loop;
 return jsonb_build_object('refund',total);
end $function$;

-- update_integration_election
CREATE OR REPLACE FUNCTION app_open_vote.update_integration_election(p_election_id uuid, p_name text DEFAULT NULL::text, p_description text DEFAULT NULL::text, p_candidates jsonb DEFAULT NULL::jsonb, p_starts_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_ends_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_election elections%ROWTYPE;
    v_cast INTEGER;
    v_voter_count INTEGER;
    v_new_starts TIMESTAMPTZ;
    v_new_ends TIMESTAMPTZ;
BEGIN
    IF p_election_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '선거 ID가 올바르지 않습니다.');
    END IF;

    -- 동일 선거에 대한 기표/수정 경합 직렬화(cast_registered_vote 계열과 동일 키).
    PERFORM pg_advisory_xact_lock(hashtextextended(p_election_id::TEXT, 0));

    SELECT * INTO v_election FROM elections WHERE id = p_election_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN json_build_object('success', false, 'error', 'election_not_found', 'message', '선거 정보를 찾을 수 없습니다.');
    END IF;

    -- 연동 선거만(openvote 자체 선거 보호).
    IF v_election.nozolink_union_id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'not_integration_election', 'message', '이 선거는 연동 선거가 아닙니다.');
    END IF;

    -- 투표수 가드: 1표라도 있으면 수정 금지.
    SELECT COUNT(*) INTO v_cast FROM ballots WHERE election_id = p_election_id;
    IF v_cast > 0 THEN
        RETURN json_build_object('success', false, 'error', 'has_votes', 'message', '이미 투표가 있어 수정할 수 없습니다.', 'cast_count', v_cast);
    END IF;

    IF p_candidates IS NOT NULL THEN
        IF jsonb_typeof(p_candidates) <> 'array' OR jsonb_array_length(p_candidates) = 0 THEN
            RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '최소 한 개 이상의 투표 항목이 필요합니다.');
        END IF;
    END IF;

    -- 제목 제공 시 비어 있으면 거부(기존값 유지가 아니라 명시적 오류).
    IF p_name IS NOT NULL AND trim(p_name) = '' THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request', 'message', '투표명을 입력해주세요.');
    END IF;

    -- 최종 시작/마감(미제공은 기존값)으로 순서 검증.
    v_new_starts := COALESCE(p_starts_at, v_election.starts_at);
    v_new_ends := COALESCE(p_ends_at, v_election.ends_at);
    IF v_new_starts IS NOT NULL AND v_new_ends IS NOT NULL AND v_new_ends <= v_new_starts THEN
        RETURN json_build_object('success', false, 'error', 'invalid_dates', 'message', '마감 일시는 시작 일시 이후여야 합니다.');
    END IF;

    UPDATE elections SET
        name        = COALESCE(NULLIF(trim(COALESCE(p_name, '')), ''), name),
        description = CASE WHEN p_description IS NULL THEN description ELSE NULLIF(trim(p_description), '') END,
        candidates  = COALESCE(p_candidates, candidates),
        starts_at   = v_new_starts,
        ends_at     = v_new_ends,
        updated_at  = NOW()
    WHERE id = p_election_id;

    SELECT COUNT(*) INTO v_voter_count FROM voter_registry WHERE election_id = p_election_id;

    INSERT INTO audit_logs (event_type, election_id, details)
    VALUES ('external_election_updated', p_election_id, jsonb_build_object(
        'union_id', v_election.nozolink_union_id,
        'changed', jsonb_build_object(
            'name', p_name IS NOT NULL,
            'description', p_description IS NOT NULL,
            'candidates', p_candidates IS NOT NULL,
            'starts_at', p_starts_at IS NOT NULL,
            'ends_at', p_ends_at IS NOT NULL
        )
    ));

    RETURN json_build_object(
        'success', true,
        'election_id', p_election_id,
        'voter_count', v_voter_count,
        'cast_count', 0
    );
END;
$function$;

-- update_updated_at_column
CREATE OR REPLACE FUNCTION app_open_vote.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote'
AS $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;
