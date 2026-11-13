-- 모아이투표 독립 PostgreSQL: SMS/SES 전용 작업 보존 규칙을 반영한 보관·삭제.
-- 공유 Supabase 절대 적용 금지. 본 SQL 적용은 별도 운영 승인 대상.
CREATE OR REPLACE FUNCTION app_open_vote.workspace_purge(p_limit integer DEFAULT 25)
RETURNS integer
LANGUAGE plpgsql
SET search_path TO 'app_open_vote','extensions'
AS $function$
DECLARE e record; removed integer:=0;
BEGIN
  FOR e IN
    SELECT id FROM elections x
    WHERE trashed_at IS NOT NULL AND purge_after<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM election_objections WHERE election_id=x.id)
      AND NOT EXISTS(SELECT 1 FROM sms_dispatches
        WHERE election_id=x.id AND state IN ('pending','unknown'))
      AND NOT EXISTS(SELECT 1 FROM audit_otp_charges
        WHERE election_id=x.id AND state='sending')
      AND NOT EXISTS(SELECT 1 FROM aws_sms_outbox
        WHERE election_id=x.id AND state IN ('pending','sending','unknown'))
      AND NOT EXISTS(SELECT 1 FROM aws_email_outbox o
        JOIN aws_email_magic_links l ON l.id=o.link_id
        WHERE l.election_id=x.id AND o.state IN ('pending','sending','unknown'))
    ORDER BY purge_after
    LIMIT least(greatest(p_limit,1),100)
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM set_config('moai.purge',e.id::text,true);
    -- 별도 1회용 자격/아웃박스를 먼저 폐기해야 FK가 남지 않는다.
    DELETE FROM aws_email_outbox WHERE link_id IN
      (SELECT id FROM aws_email_magic_links WHERE election_id=e.id);
    DELETE FROM aws_email_voter_sessions WHERE election_id=e.id;
    DELETE FROM aws_email_magic_links WHERE election_id=e.id;
    DELETE FROM aws_sms_outbox WHERE election_id=e.id;
    DELETE FROM audit_seals WHERE election_id=e.id;
    DELETE FROM audit_events WHERE election_id=e.id;
    DELETE FROM audit_elections WHERE election_id=e.id;
    DELETE FROM audit_otp_charges WHERE election_id=e.id;
    DELETE FROM sms_dispatches WHERE election_id=e.id;
    DELETE FROM audit_otp WHERE registry_id IN
      (SELECT id FROM voter_registry WHERE election_id=e.id);
    DELETE FROM ballots WHERE election_id=e.id;
    DELETE FROM voter_registry WHERE election_id=e.id;
    IF to_regclass('app_open_vote.audit_logs') IS NOT NULL THEN
      EXECUTE 'DELETE FROM app_open_vote.audit_logs WHERE election_id=$1' USING e.id;
    END IF;
    DELETE FROM elections WHERE id=e.id;
    removed:=removed+1;
  END LOOP;
  RETURN removed;
END;
$function$;

REVOKE EXECUTE ON FUNCTION app_open_vote.workspace_purge(integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_open_vote.workspace_purge(integer)
  TO open_vote_app;
SELECT app_open_vote.assert_permission_baseline();
