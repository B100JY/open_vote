-- 모아이투표 독립 PostgreSQL 이관 baseline - 05_triggers
-- 2026-11-10 운영 DB pg_catalog 읽기 전용 구조 추출. 운영 자료/비밀값 없음.
-- 반드시 신규 빈 독립 DB와 격리 시험에서만 적용. 기존 공유 Supabase에 실행 금지.
CREATE TRIGGER audit_ballot_guard BEFORE INSERT ON app_open_vote.ballots FOR EACH ROW EXECUTE FUNCTION app_open_vote.audit_ballot_guard();
CREATE TRIGGER audit_immutable_ballot BEFORE DELETE OR UPDATE ON app_open_vote.ballots FOR EACH ROW EXECUTE FUNCTION app_open_vote.audit_immutable_ballot();
CREATE TRIGGER notify_vote_cast AFTER INSERT ON app_open_vote.ballots FOR EACH ROW EXECUTE FUNCTION app_open_vote.queue_admin_notification();
CREATE TRIGGER workspace_ballot_guard BEFORE INSERT ON app_open_vote.ballots FOR EACH ROW EXECUTE FUNCTION app_open_vote.workspace_ballot_guard();
CREATE TRIGGER update_credit_accounts_updated_at BEFORE UPDATE ON app_open_vote.credit_accounts FOR EACH ROW EXECUTE FUNCTION app_open_vote.update_updated_at_column();
CREATE TRIGGER audit_close_guard AFTER UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.audit_close_guard();
CREATE TRIGGER audit_guard_rules BEFORE UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.audit_guard_rules();
CREATE TRIGGER guard_election_status BEFORE UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.guard_election_status();
CREATE TRIGGER notify_election_created AFTER INSERT ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.queue_admin_notification();
CREATE TRIGGER update_elections_updated_at BEFORE UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.update_updated_at_column();
CREATE TRIGGER workspace_lifecycle_guard BEFORE DELETE OR UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.workspace_lifecycle_guard();
CREATE TRIGGER workspace_stamp_closed_at BEFORE INSERT OR UPDATE ON app_open_vote.elections FOR EACH ROW EXECUTE FUNCTION app_open_vote.workspace_stamp_closed_at();
CREATE TRIGGER notify_member_signup AFTER INSERT ON app_open_vote.members FOR EACH ROW EXECUTE FUNCTION app_open_vote.queue_admin_notification();
CREATE TRIGGER audit_guard_registry BEFORE INSERT OR DELETE OR UPDATE ON app_open_vote.voter_registry FOR EACH ROW EXECUTE FUNCTION app_open_vote.audit_guard_registry();
CREATE TRIGGER voter_registry_completed_guard BEFORE UPDATE ON app_open_vote.voter_registry FOR EACH ROW EXECUTE FUNCTION app_open_vote.guard_completed_voter();
