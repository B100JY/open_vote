-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 9-16/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- audit_guard_registry
CREATE OR REPLACE FUNCTION app_open_vote.audit_guard_registry()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare eid uuid;
begin
 eid:=case when tg_op='INSERT' then new.election_id else old.election_id end;
 if exists(select 1 from audit_elections where election_id=eid) then
 if tg_op in ('INSERT','DELETE') then raise exception 'audit_registry_frozen'; end if;
 if (new.election_id,new.phone,new.email,new.auth_user_id) is distinct from (old.election_id,old.phone,old.email,old.auth_user_id) then raise exception 'audit_registry_frozen'; end if;
 end if;
 return case when tg_op='DELETE' then old else new end;
end $function$;

-- audit_guard_rules
CREATE OR REPLACE FUNCTION app_open_vote.audit_guard_rules()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
 if exists(select 1 from audit_elections where election_id=old.id) then
 if (new.name,new.description,new.candidates,new.ballot_type,new.min_choices,new.max_choices,new.allow_blank,new.ends_at,new.auth_mode,new.total_voter_codes,new.audit_version)
 is distinct from (old.name,old.description,old.candidates,old.ballot_type,old.min_choices,old.max_choices,old.allow_blank,old.ends_at,old.auth_mode,old.total_voter_codes,old.audit_version)
 and not(old.audit_version=0 and new.audit_version=1) then raise exception 'audit_rules_frozen'; end if;
 if new.starts_at is distinct from old.starts_at and current_setting('moai.schedule',true) is distinct from old.id::text then raise exception 'audit_schedule_rpc_required'; end if;
 end if;
 return new;
end $function$;

-- audit_hash
CREATE OR REPLACE FUNCTION app_open_vote.audit_hash(v jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$ select encode(digest(convert_to(audit_canonical(v),'UTF8'),'sha256'),'hex') $function$;

-- audit_immutable_ballot
CREATE OR REPLACE FUNCTION app_open_vote.audit_immutable_ballot()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
 if exists(select 1 from audit_elections where election_id=old.election_id) then raise exception 'audit_ballot_immutable'; end if;
 return case when tg_op='DELETE' then old else new end;
end $function$;

-- audit_otp_confirm
CREATE OR REPLACE FUNCTION app_open_vote.audit_otp_confirm(p_registry_id uuid, p_challenge uuid, p_code_hash text, p_grant_hash text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare o audit_otp%rowtype;
begin
 select * into o from audit_otp where registry_id=p_registry_id for update;
 if not found or o.challenge<>p_challenge or not o.ready or o.consumed or o.failures>=5 or o.expires_at<=clock_timestamp() then return false; end if;
 if o.grant_hash is not null then return o.grant_hash=p_grant_hash; end if;
 if o.code_hash is distinct from p_code_hash then update audit_otp set failures=failures+1 where registry_id=p_registry_id; return false; end if;
 update audit_otp set grant_hash=p_grant_hash,code_hash='',expires_at=clock_timestamp()+interval '5 minutes' where registry_id=p_registry_id;
 return true;
end $function$;

-- audit_otp_issue
CREATE OR REPLACE FUNCTION app_open_vote.audit_otp_issue(p_registry_id uuid, p_challenge uuid, p_code_hash text, p_price integer DEFAULT 1)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare r voter_registry%rowtype; e elections%rowtype; a audit_elections%rowtype; o audit_otp%rowtype; b bigint;
begin
 select * into r from voter_registry where id=p_registry_id;
 select * into e from elections where id=r.election_id for update;
 select * into a from audit_elections where election_id=e.id for update;
 select * into o from audit_otp where registry_id=r.id for update;
 if r.id is null or r.has_voted or e.status<>'active' or e.ends_at<=clock_timestamp() or e.starts_at>clock_timestamp() or r.token_expires_at<clock_timestamp() or not coalesce((a.manifest->>'smsRequired')::boolean,false) or r.phone is null then return jsonb_build_object('ok',false,'error','not_available'); end if;
 if o.sent_at>clock_timestamp()-interval '60 seconds' or o.failures>=5 or o.sends>=5 or a.sms_sends>=greatest((a.manifest->>'electorate')::integer*3,1) then return jsonb_build_object('ok',false,'error','otp_limited'); end if;
 if p_price<1 or p_code_hash !~ '^[a-f0-9]{64}$' then raise exception 'invalid_otp_request'; end if;
 select balance into b from credit_accounts where user_id=e.created_by for update;
 if b is null or b<p_price then return jsonb_build_object('ok',false,'error','insufficient_credits'); end if;
 update credit_accounts set balance=balance-p_price where user_id=e.created_by;
 insert into credit_transactions(user_id,amount,balance_after,tx_type,election_id,memo,created_by) values(e.created_by,-p_price,b-p_price,'sms_resend',e.id,'기표 문자 인증',e.created_by);
 insert into audit_otp(registry_id,challenge,code_hash,expires_at,sent_at,sends) values(r.id,p_challenge,p_code_hash,clock_timestamp()+interval '5 minutes',clock_timestamp(),1)
 on conflict(registry_id) do update set challenge=excluded.challenge,code_hash=excluded.code_hash,grant_hash=null,expires_at=excluded.expires_at,sent_at=excluded.sent_at,sends=audit_otp.sends+1,ready=false,consumed=false;
 insert into audit_otp_charges(challenge,registry_id,owner_id,election_id,price) values(p_challenge,r.id,e.created_by,e.id,p_price);
 update audit_elections set sms_sends=sms_sends+1 where election_id=e.id;
 return jsonb_build_object('ok',true,'phone',r.phone,'challenge',p_challenge);
end $function$;

-- audit_otp_settle
CREATE OR REPLACE FUNCTION app_open_vote.audit_otp_settle(p_challenge uuid, p_sent boolean)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare c audit_otp_charges%rowtype; b bigint;
begin
 select * into c from audit_otp_charges where challenge=p_challenge for update;
 if not found or c.state<>'sending' then return; end if;
 if p_sent then
 update audit_otp_charges set state='sent' where challenge=p_challenge;
 update audit_otp set ready=true where registry_id=c.registry_id and challenge=p_challenge;
 else
 update audit_otp_charges set state='failed' where challenge=p_challenge;
 update credit_accounts set balance=balance+c.price where user_id=c.owner_id returning balance into b;
 insert into credit_transactions(user_id,amount,balance_after,tx_type,election_id,memo,created_by) values(c.owner_id,c.price,b,'refund',c.election_id,'문자 인증 발송 실패 환불',c.owner_id);
 end if;
end $function$;

-- audit_save_seal
CREATE OR REPLACE FUNCTION app_open_vote.audit_save_seal(p_election_id uuid, p_index integer, p_envelope jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare expected jsonb;
begin
 if p_index=0 then select manifest into expected from audit_elections where election_id=p_election_id;
 else select event into expected from audit_events where election_id=p_election_id and index=p_index; end if;
 if expected is null or expected is distinct from p_envelope->'payload' or p_envelope->>'signature' !~ '^[a-f0-9]{128}$' then raise exception 'uncommitted_seal'; end if;
 insert into audit_seals values(p_election_id,p_index,p_envelope) on conflict do nothing;
 return (select envelope from audit_seals where election_id=p_election_id and index=p_index);
end $function$;
