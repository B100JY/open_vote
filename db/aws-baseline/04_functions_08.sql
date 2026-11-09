-- 모아이투표 독립 DB 함수 최종판 (운영 DB 읽기 전용 추출, 57-64/68)
-- 사용자/투표/포인트 데이터 없음. 앱별 독립 DB 전용.
SET search_path=app_open_vote, extensions, public;
-- workspace_ballot_guard
CREATE OR REPLACE FUNCTION app_open_vote.workspace_ballot_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
 perform 1 from elections where id=new.election_id for update;
 if exists(select 1 from elections where id=new.election_id and trashed_at is not null) then raise exception 'election_in_trash'; end if;
 return new;
end $function$;

-- workspace_create_billed
CREATE OR REPLACE FUNCTION app_open_vote.workspace_create_billed(p_args jsonb, p_public_key jsonb DEFAULT NULL::jsonb, p_key_id text DEFAULT NULL::text, p_sms_required boolean DEFAULT false, p_content_restricted boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare r jsonb; organization text:=coalesce(p_args->>'p_organization_name','');
begin
 if p_content_restricted is null then raise exception 'invalid_content_policy'; end if;
 if length(organization)>120 or (p_args ? 'p_organization_name' and jsonb_typeof(p_args->'p_organization_name')<>'string') then raise exception 'invalid_organization'; end if;
 if p_args ? 'p_description_public' and jsonb_typeof(p_args->'p_description_public')<>'boolean' then raise exception 'invalid_description_policy'; end if;
 r := create_billed_election((p_args->>'p_creator')::uuid,p_args->>'p_name',p_args->>'p_description',
   p_args->'p_candidates',p_args->'p_voters',(p_args->>'p_unit_price')::integer,
   (p_args->>'p_starts_at')::timestamptz,(p_args->>'p_ends_at')::timestamptz,p_args->>'p_ballot_type',
   (p_args->>'p_min_choices')::integer,(p_args->>'p_max_choices')::integer,(p_args->>'p_allow_blank')::boolean);
 if r->>'success' = 'true' then
  update elections set content_restricted=p_content_restricted,organization_name=trim(organization),
   description_public=coalesce((p_args->>'p_description_public')::boolean,false) where id=(r->>'election_id')::uuid;
  if p_public_key is not null then perform audit_setup((r->>'election_id')::uuid,p_public_key,p_key_id,p_sms_required); end if;
 end if;
 return r;
end $function$;

-- workspace_home_elections
CREATE OR REPLACE FUNCTION app_open_vote.workspace_home_elections(p_at timestamp with time zone DEFAULT now())
 RETURNS TABLE(id uuid, name text, ends_at timestamp with time zone, status text, closed_at timestamp with time zone, content_restricted boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
 select e.id,e.name,e.ends_at,
 case when e.status='closed' or e.ends_at<=p_at then 'closed' else 'active' end,
 case when e.status='closed' then e.closed_at else e.ends_at end,e.content_restricted
 from elections e where e.trashed_at is null and (
 (e.status='active' and (e.ends_at is null or e.ends_at>p_at)) or
 (e.status in ('active','closed') and e.home_closed_days>0 and coalesce(e.closed_at,e.ends_at)<=p_at
 and coalesce(e.closed_at,e.ends_at)+e.home_closed_days*interval '24 hours'>p_at))
 order by (e.status='active' and (e.ends_at is null or e.ends_at>p_at)) desc,coalesce(e.closed_at,e.ends_at) desc nulls last,e.id;
$function$;

-- workspace_import_contact_sheet
CREATE OR REPLACE FUNCTION app_open_vote.workspace_import_contact_sheet(p_owner uuid, p_contacts jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare item jsonb; contact_id uuid; group_id uuid; group_name text; group_ids uuid[]; saved uuid[]:='{}';
begin
 if p_owner is null or jsonb_typeof(p_contacts) is distinct from 'array' or jsonb_array_length(p_contacts) not between 1 and 500 then raise exception 'invalid_contacts'; end if;
 for item in select value from jsonb_array_elements(p_contacts) loop
  if jsonb_typeof(item->'p_groups') is distinct from 'array' or jsonb_typeof(item->'p_group_names') is distinct from 'array' or jsonb_array_length(item->'p_group_names')>20 then raise exception 'invalid_groups'; end if;
  group_ids:=array(select distinct value::uuid from jsonb_array_elements_text(item->'p_groups'));
  if (select count(*) from contact_groups where owner_id=p_owner and id=any(group_ids))<>cardinality(group_ids) then raise exception 'foreign_group'; end if;
  for group_name in select distinct trim(value) from jsonb_array_elements_text(item->'p_group_names') loop
   if group_name is null or char_length(group_name) not between 1 and 60 or group_name ~ '[[:cntrl:]]' then raise exception 'invalid_group_name'; end if;
   insert into contact_groups(owner_id,name) values(p_owner,group_name)
   on conflict(owner_id,name) do update set name=excluded.name returning id into group_id;
   group_ids:=array_append(group_ids,group_id);
  end loop;
  insert into contacts(owner_id,name,phone) values(p_owner,trim(item->>'p_name'),item->>'p_phone')
  on conflict(owner_id,phone) do update set name=excluded.name returning id into contact_id;
  -- 기존 그룹은 유지하고 이번에 지정한 그룹만 추가한다. 한 행이라도 실패하면 전체 롤백.
  insert into contact_memberships(owner_id,contact_id,group_id) select p_owner,contact_id,g from unnest(group_ids) g on conflict do nothing;
  saved:=array_append(saved,contact_id);
 end loop;
 return (select count(distinct x)::integer from unnest(saved) x);
end $function$;

-- workspace_import_contacts
CREATE OR REPLACE FUNCTION app_open_vote.workspace_import_contacts(p_owner uuid, p_contacts jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare item jsonb; saved integer:=0;
begin
 if jsonb_typeof(p_contacts)<>'array' or jsonb_array_length(p_contacts)>500 then raise exception 'invalid_contacts'; end if;
 for item in select value from jsonb_array_elements(p_contacts) loop
 perform workspace_save_contact(p_owner,(item->>'p_id')::uuid,item->>'p_name',item->>'p_phone',array(select value::uuid from jsonb_array_elements_text(item->'p_groups')));
 saved:=saved+1;
 end loop;
 return saved;
end $function$;

-- workspace_lifecycle_guard
CREATE OR REPLACE FUNCTION app_open_vote.workspace_lifecycle_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
begin
 if tg_op='DELETE' then
 if current_setting('moai.purge',true) is distinct from old.id::text or old.trashed_at is null or old.purge_after>clock_timestamp() or old.purge_after is null or exists(select 1 from election_objections where election_id=old.id) then raise exception 'trash_retention_required'; end if;
 return old;
 end if;
 if (new.trashed_at,new.purge_after,new.trash_previous_status) is distinct from (old.trashed_at,old.purge_after,old.trash_previous_status) and current_setting('moai.lifecycle',true) is distinct from old.id::text then raise exception 'lifecycle_rpc_required'; end if;
 if old.trashed_at is not null and new.status is distinct from old.status and new.status<>'closed' and current_setting('moai.lifecycle',true) is distinct from old.id::text then raise exception 'election_in_trash'; end if;
 return new;
end $function$;

-- workspace_objection
CREATE OR REPLACE FUNCTION app_open_vote.workspace_objection(p_registry_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare eid uuid;
begin
 select election_id into eid from voter_registry where id=p_registry_id;
 perform 1 from elections where id=eid for update;
 if not exists(select 1 from elections where id=eid and trashed_at is not null) then raise exception 'not_in_trash'; end if;
 insert into election_objections(election_id,registry_id,reason) values(eid,p_registry_id,trim(p_reason)) on conflict(election_id,registry_id) do nothing;
 return jsonb_build_object('success',true,'held',true);
end $function$;

-- workspace_purge
CREATE OR REPLACE FUNCTION app_open_vote.workspace_purge(p_limit integer DEFAULT 25)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'app_open_vote', 'extensions'
AS $function$
declare e record; removed integer:=0;
begin
 for e in select id from elections x where trashed_at is not null and purge_after<=clock_timestamp()
 and not exists(select 1 from election_objections where election_id=x.id)
 and not exists(select 1 from sms_dispatches where election_id=x.id and state in ('pending','unknown'))
 and not exists(select 1 from audit_otp_charges where election_id=x.id and state='sending')
 order by purge_after limit least(greatest(p_limit,1),100) for update skip locked loop
 perform set_config('moai.purge',e.id::text,true);
 -- 자식 자료부터 삭제하고 선거 단위의 보존 조건을 다시 검사한다.
 delete from audit_seals where election_id=e.id; delete from audit_events where election_id=e.id;
 delete from audit_elections where election_id=e.id;
 delete from audit_otp_charges where election_id=e.id; delete from sms_dispatches where election_id=e.id;
 delete from audit_otp where registry_id in (select id from voter_registry where election_id=e.id);
 delete from ballots where election_id=e.id; delete from voter_registry where election_id=e.id;
 if to_regclass('app_open_vote.audit_logs') is not null then execute 'delete from app_open_vote.audit_logs where election_id=$1' using e.id; end if;
 delete from elections where id=e.id; removed:=removed+1;
 end loop;
 return removed;
end $function$;
