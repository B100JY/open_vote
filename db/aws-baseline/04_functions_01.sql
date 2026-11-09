-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 1-8/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- adjust_credits
CREATE OR REPLACE FUNCTION app_open_vote.adjust_credits(p_user_id uuid, p_amount bigint, p_tx_type text, p_memo text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
DECLARE
    v_balance BIGINT;
BEGIN
    IF p_user_id IS NULL OR p_amount IS NULL OR p_amount = 0 THEN
        RETURN json_build_object('success', false, 'error', 'invalid_request',
                                 'message', '사용자 또는 금액이 올바르지 않습니다.');
    END IF;
    IF p_tx_type NOT IN ('charge', 'refund', 'admin_adjust') THEN
        RETURN json_build_object('success', false, 'error', 'invalid_tx_type',
                                 'message', '허용되지 않는 거래 유형입니다.');
    END IF;

    INSERT INTO credit_accounts (user_id) VALUES (p_user_id)
    ON CONFLICT (user_id) DO NOTHING;

    SELECT balance INTO v_balance FROM credit_accounts WHERE user_id = p_user_id FOR UPDATE;

    IF v_balance + p_amount < 0 THEN
        RETURN json_build_object('success', false, 'error', 'insufficient_credits',
                                 'message', '포인트 잔액이 부족합니다.', 'balance', v_balance);
    END IF;

    v_balance := v_balance + p_amount;

    UPDATE credit_accounts SET balance = v_balance, updated_at = NOW() WHERE user_id = p_user_id;

    INSERT INTO credit_transactions (user_id, amount, balance_after, tx_type, memo, created_by)
    VALUES (p_user_id, p_amount, v_balance, p_tx_type, p_memo, p_actor);

    RETURN json_build_object('success', true, 'balance', v_balance);
END;
$function$;

-- audit_append
CREATE OR REPLACE FUNCTION app_open_vote.audit_append(p_election_id uuid, p_kind text, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare a audit_elections%rowtype; ev jsonb; h text;
begin
 select * into a from audit_elections where election_id=p_election_id for update;
 if a.final_event is not null then raise exception 'audit_closed'; end if;
 ev:=jsonb_build_object('format','moai-event-v1','electionId',p_election_id,'manifestHash',a.manifest_hash,'index',a.height+1,'kind',p_kind,'payload',p_payload,'previous',a.head);
 h:=audit_hash(ev); ev:=ev||jsonb_build_object('head',h);
 insert into audit_events values(p_election_id,a.height+1,case when p_kind='vote' then p_payload->>'commitment' end,ev);
 update audit_elections set head=h,height=a.height+1,final_event=case when p_kind='final' then ev end where election_id=p_election_id;
 return ev;
end $function$;

-- audit_ballot_guard
CREATE OR REPLACE FUNCTION app_open_vote.audit_ballot_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare c text;
begin
 if exists(select 1 from audit_elections where election_id=new.election_id) then
 c:=current_setting('moai.commitment',true);
 if c is null or c !~ '^[a-f0-9]{64}$' or current_setting('moai.election',true) is distinct from new.election_id::text then raise exception 'audit_context_required'; end if;
 perform audit_append(new.election_id,'vote',jsonb_build_object('commitment',c));
 end if;
 return new;
end $function$;

-- audit_canonical
CREATE OR REPLACE FUNCTION app_open_vote.audit_canonical(v jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare r text;
begin
 case jsonb_typeof(v)
 when 'object' then select '{'||coalesce(string_agg(to_jsonb(key)::text||':'||audit_canonical(value),',' order by key collate "C"),'')||'}' into r from jsonb_each(v);
 when 'number' then r:=to_jsonb((v#>>'{}')::double precision)::text;
 when 'array' then select '['||coalesce(string_agg(audit_canonical(value),',' order by n),'')||']' into r from jsonb_array_elements(v) with ordinality t(value,n);
 else r := v::text;
 end case;
 return r;
end $function$;

-- audit_cast
CREATE OR REPLACE FUNCTION app_open_vote.audit_cast(p_registry_id uuid, p_selection jsonb, p_receipt_hash text, p_commitment text, p_manifest_hash text, p_grant_hash text DEFAULT NULL::text, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare r voter_registry%rowtype; e elections%rowtype; a audit_elections%rowtype; o audit_otp%rowtype; n jsonb; ev jsonb; result jsonb;
begin
 select * into r from voter_registry where id=p_registry_id;
 if not found then return jsonb_build_object('success',false,'error','not_registered'); end if;
 select * into e from elections where id=r.election_id for update;
 select * into r from voter_registry where id=p_registry_id for update;
 select * into a from audit_elections where election_id=e.id for update;
 if not found then raise exception 'audit_not_enabled'; end if;
 if p_manifest_hash is distinct from a.manifest_hash or p_commitment is null or p_commitment !~ '^[a-f0-9]{64}$' then return jsonb_build_object('success',false,'error','manifest_mismatch'); end if;
 -- 공개 이벤트 존재와 본인 재투표 성공은 별개다. 비밀·대응은 반환하지 않는다.
 select event into ev from audit_events where election_id=e.id and commitment=p_commitment;
 if ev is not null then return jsonb_build_object('success',false,'error','public_event_exists','event',ev); end if;
 if r.has_voted then return jsonb_build_object('success',false,'error','already_voted'); end if;
 if r.token_expires_at is not null and r.token_expires_at < clock_timestamp() then return jsonb_build_object('success',false,'error','token_expired'); end if;
 if e.status<>'active' or (e.starts_at is not null and e.starts_at>clock_timestamp()) or (e.ends_at is not null and e.ends_at<=clock_timestamp()) then return jsonb_build_object('success',false,'error','election_not_active'); end if;
 if (a.manifest->>'smsRequired')::boolean then
 select * into o from audit_otp where registry_id=r.id for update;
 if not found or not o.ready or o.consumed or o.expires_at<=clock_timestamp() or o.grant_hash is null or o.grant_hash is distinct from p_grant_hash then return jsonb_build_object('success',false,'error','sms_auth_required'); end if;
 end if;
 n:=normalize_ballot_selection(e.candidates,e.ballot_type,e.min_choices,e.max_choices,e.allow_blank,p_selection);
 if not (n->>'ok')::boolean then return jsonb_build_object('success',false,'error',n->>'error','message',n->>'message'); end if;
 if p_receipt_hash is null or p_receipt_hash !~ '^[a-f0-9]{64}$' then return jsonb_build_object('success',false,'error','invalid_receipt'); end if;
 if exists(select 1 from ballots where election_id=e.id and receipt_hash=p_receipt_hash) then return jsonb_build_object('success',false,'error','duplicate_receipt'); end if;
 perform set_config('moai.election',e.id::text,true);
 perform set_config('moai.commitment',p_commitment,true);
 -- 기존 내부 함수가 규칙 검증·투표지·참여 표시를 같은 트랜잭션으로 처리한다.
 result:=cast_ballot_internal(e.id,r.id,p_user_id,p_selection,p_receipt_hash)::jsonb;
 if (result->>'success')::boolean then
 update audit_otp set consumed=true where registry_id=r.id;
 select event into ev from audit_events where election_id=e.id and commitment=p_commitment;
 return jsonb_build_object('success',true,'receipt_hash',p_receipt_hash,'event',ev);
 end if;
 return result-'selection';
end $function$;

-- audit_close_guard
CREATE OR REPLACE FUNCTION app_open_vote.audit_close_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare a audit_elections%rowtype; l jsonb; res jsonb; cs jsonb;
begin
 if new.status='closed' and old.status<>'closed' then
 select * into a from audit_elections where election_id=new.id for update;
 if found then
 -- AFTER 트리거에서 closed 원장/결과를 읽는다. 선거 행 잠금으로 기표와 직렬화된다.
 l:=get_public_ballot_ledger(new.id)::jsonb; res:=get_election_results(new.id)::jsonb-'success';
 select coalesce(jsonb_agg(commitment order by commitment collate "C"),'[]') into cs from audit_events where election_id=new.id and commitment is not null;
 if (l->>'ballot_count')::integer<>jsonb_array_length(cs) then raise exception 'audit_count_mismatch'; end if;
 perform audit_append(new.id,'final',jsonb_build_object('ledgerHash',l->>'ledger_hash','commitmentHash',audit_hash(cs),'ballotCount',(l->>'ballot_count')::integer,'resultHash',audit_hash(res)));
 end if;
 end if;
 return new;
end $function$;

-- audit_create_billed
CREATE OR REPLACE FUNCTION app_open_vote.audit_create_billed(p_args jsonb, p_public_key jsonb, p_key_id text, p_sms_required boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare r jsonb;
begin
 r:=create_billed_election((p_args->>'p_creator')::uuid,p_args->>'p_name',p_args->>'p_description',p_args->'p_candidates',p_args->'p_voters',(p_args->>'p_unit_price')::integer,(p_args->>'p_starts_at')::timestamptz,(p_args->>'p_ends_at')::timestamptz,p_args->>'p_ballot_type',(p_args->>'p_min_choices')::integer,(p_args->>'p_max_choices')::integer,(p_args->>'p_allow_blank')::boolean)::jsonb;
 if (r->>'success')::boolean then perform audit_setup((r->>'election_id')::uuid,p_public_key,p_key_id,p_sms_required); end if;
 return r;
end $function$;
