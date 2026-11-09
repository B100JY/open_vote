-- 2026-11-09. 인증 전용 schema 권한, 개별 open_vote DB에서만 적용.
-- 전제: open_vote_app 역할이 이미 존재하며 마이그레이션은 open_vote_migrate로 실행한다.
REVOKE ALL ON SCHEMA vote_auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA vote_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA vote_auth TO open_vote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vote_auth TO open_vote_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA vote_auth
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO open_vote_app;
