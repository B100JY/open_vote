-- AWS 전용 권한 기준선: 공유 Supabase RLS/anon/Realtime 규칙 대신 private DB + API-only 경계 사용.
-- 원본 assert_permission_baseline/permission_baseline_violations 함수의 서명을 유지한다.
CREATE OR REPLACE FUNCTION app_open_vote.permission_baseline_violations()
RETURNS TABLE(check_name text, object_name text, detail text)
LANGUAGE sql STABLE
SET search_path TO ''
AS $fn$
  SELECT 'PUBLIC 테이블 권한'::text,
         n.nspname || '.' || c.relname,
         'PUBLIC은 데이터 테이블에 접근할 수 없음'::text
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('app_open_vote', 'vote_auth')
    AND c.relkind IN ('r', 'S')
    AND EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(
        COALESCE(c.relacl, pg_catalog.acldefault(
          CASE WHEN c.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END, c.relowner
        ))
      ) a
      WHERE a.grantee = 0
    )
  UNION ALL
  SELECT 'PUBLIC 함수 권한'::text,
         p.oid::pg_catalog.regprocedure::text,
         'PUBLIC 함수 EXECUTE는 금지'::text
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'app_open_vote'::pg_catalog.regnamespace
    AND EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(
        COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
      ) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    )
  UNION ALL
  SELECT '불필요한 RLS'::text,
         'app_open_vote.' || c.relname,
         'PostgREST 없는 독립 DB에서 앱 역할에 RLS 적용되어 DML 차단 위험'::text
  FROM pg_catalog.pg_class c
  WHERE c.relnamespace='app_open_vote'::pg_catalog.regnamespace
    AND c.relkind='r' AND c.relrowsecurity
  UNION ALL
  SELECT '앱 DDL 권한'::text,
         'app_open_vote', 'open_vote_app은 CREATE 권한이 없어야 함'::text
  WHERE pg_catalog.has_schema_privilege('open_vote_app','app_open_vote','CREATE')
  UNION ALL
  SELECT '앱 인증 DDL 권한'::text,
         'vote_auth', 'open_vote_app은 CREATE 권한이 없어야 함'::text
  WHERE pg_catalog.has_schema_privilege('open_vote_app','vote_auth','CREATE')
$fn$;

CREATE OR REPLACE FUNCTION app_open_vote.assert_permission_baseline()
RETURNS text LANGUAGE plpgsql STABLE SET search_path TO ''
AS $fn$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM app_open_vote.permission_baseline_violations();
  IF n <> 0 THEN
    RAISE EXCEPTION 'open_vote 독립 DB 권한 기준선 위반 건수: %', n;
  END IF;
  RETURN 'ok: open_vote independent DB permission baseline';
END
$fn$;
