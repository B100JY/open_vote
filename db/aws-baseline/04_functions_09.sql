-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 65-68/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- workspace_save_contact
CREATE OR REPLACE FUNCTION app_open_vote.workspace_save_contact(p_owner uuid, p_id uuid, p_name text, p_phone text, p_groups uuid[])
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare cid uuid; wanted integer;
begin
 select count(distinct x) into wanted from unnest(coalesce(p_groups,'{}')) x;
 if (select count(*) from contact_groups where owner_id=p_owner and id=any(coalesce(p_groups,'{}')))<>wanted then raise exception 'foreign_group'; end if;
 if p_id is null then
 insert into contacts(owner_id,name,phone) values(p_owner,trim(p_name),p_phone)
 on conflict(owner_id,phone) do update set name=excluded.name returning id into cid;
 else
 update contacts set name=trim(p_name),phone=p_phone where id=p_id and owner_id=p_owner returning id into cid;
 if cid is null then raise exception 'contact_not_found'; end if;
 end if;
 delete from contact_memberships where contact_id=cid and owner_id=p_owner;
 insert into contact_memberships(owner_id,contact_id,group_id) select p_owner,cid,x from unnest(coalesce(p_groups,'{}')) x on conflict do nothing;
 return cid;
end $function$;

-- workspace_schedule
CREATE OR REPLACE FUNCTION app_open_vote.workspace_schedule(p_election_id uuid, p_starts_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare e elections%rowtype;
begin
 select * into e from elections where id=p_election_id for update;
 if not found or e.trashed_at is not null or e.status='closed' or p_starts_at is null or p_starts_at>=e.ends_at or p_starts_at<=clock_timestamp()
 or exists(select 1 from ballots where election_id=e.id) or exists(select 1 from voter_registry where election_id=e.id and has_voted) then raise exception 'schedule_not_changeable'; end if;
 if exists(select 1 from audit_elections where election_id=e.id) then
 perform audit_append(e.id,'schedule',jsonb_build_object('startsAt',p_starts_at));
 end if;
 perform set_config('moai.schedule',e.id::text,true);
 update elections set starts_at=p_starts_at where id=e.id;
 return jsonb_build_object('success',true);
end $function$;

-- workspace_stamp_closed_at
CREATE OR REPLACE FUNCTION app_open_vote.workspace_stamp_closed_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
  if tg_op = 'UPDATE' and old.status = 'closed' then
    new.closed_at := old.closed_at;
  elsif new.status = 'closed' then
    -- 늦게 실행되는 자동 마감은 조회 시각이 아닌 원래 마감 시각을 기준으로 한다.
    new.closed_at := least(coalesce(new.ends_at, now()), now());
  else
    new.closed_at := null;
  end if;
  return new;
end;
$function$;

-- workspace_trash
CREATE OR REPLACE FUNCTION app_open_vote.workspace_trash(p_election_id uuid, p_restore boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare e elections%rowtype;
begin
 select * into e from elections where id=p_election_id for update;
 if not found then raise exception 'not_found'; end if;
 if exists(select 1 from sms_dispatches where election_id=e.id and state in ('pending','unknown')) or exists(select 1 from audit_otp_charges where election_id=e.id and state='sending') then raise exception 'dispatch_pending'; end if;
 perform set_config('moai.lifecycle',e.id::text,true);
 if p_restore then
 update elections set trashed_at=null,purge_after=null,trash_previous_status=null,
 status=case when e.status<>'closed' and e.trash_previous_status='active' and (e.ends_at is null or e.ends_at>clock_timestamp()) then 'active' else e.status end where id=e.id;
 elsif e.trashed_at is null then
 update elections set trashed_at=clock_timestamp(),purge_after=clock_timestamp()+interval '60 days',trash_previous_status=e.status,status=case when e.status='active' then 'paused' else e.status end where id=e.id;
 end if;
 return jsonb_build_object('success',true);
end $function$;
