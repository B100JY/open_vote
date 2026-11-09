-- 개별 AWS open_vote DB의 앱 실행 계정에만 적용. Supabase 공유 DB 사용 금지.
-- 전제: open_vote_app / open_vote_migrate 역할은 운영 DB 프로비저닝 단계에서 생성됨.
REVOKE ALL ON SCHEMA app_open_vote FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA app_open_vote FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app_open_vote FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA app_open_vote FROM PUBLIC;

-- API 접근은 서버만 수행한다. 해당 private DB는 Supabase PostgREST/RLS 기반이 아니다.
-- DML 계정은 DDL 사용 불가 (스키마 소유자 계정으로 실행하지 않음).
GRANT USAGE ON SCHEMA app_open_vote, extensions TO open_vote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app_open_vote TO open_vote_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA app_open_vote TO open_vote_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app_open_vote TO open_vote_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA app_open_vote REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_open_vote
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO open_vote_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_open_vote
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO open_vote_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_open_vote
  GRANT EXECUTE ON FUNCTIONS TO open_vote_app;

-- 원본 RLS는 Supabase Data API 보호용이다. 새 DB에서는 API 소유권 가드 + 최소 DB 권한을 사용.
-- 새 DB는 외부 노출 금지, app 계정의 API별 소유자/인가 검증 필수.
DO $r$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='app_open_vote'
  LOOP
    EXECUTE format('ALTER TABLE app_open_vote.%I DISABLE ROW LEVEL SECURITY', r.tablename);
  END LOOP;
END $r$;

SELECT app_open_vote.assert_permission_baseline();
