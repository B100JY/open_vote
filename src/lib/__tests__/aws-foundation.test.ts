import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");

test("AWS 스테이징 인증은 기본 비활성이고 기존 로그인과 분리된다", () => {
  const route = read("src/app/api/aws-auth/[...all]/route.ts");
  const guard = route.indexOf('process.env.VOTE_AWS_AUTH_PREVIEW !== "true"');
  const load = route.indexOf('import("@/lib/aws/auth")');
  assert.ok(guard >= 0 && load > guard, "미승인 환경에서 AWS Auth 초기화 금지");
  assert.match(route, /status: 404/);
  const auth = read("src/lib/aws/auth.ts");
  assert.match(auth, /disableSignUp: true/);
  assert.match(auth, /generateId: "uuid"/);
  assert.match(auth, /enabled: false/);
});

test("AWS 헬스 API는 실제 DB 연결을 확인하고 실패 시 비밀을 숨긴다", () => {
  const route = read("src/app/api/v1/health/route.ts");
  assert.match(route, /getAwsPool\(\)\.query\("SELECT 1"\)/);
  assert.match(route, /status: 503/);
  assert.doesNotMatch(route, /\.message|\.stack/);
});

test("독립 인증 DB와 실행권한은 기존 UI 및 공유 Supabase에 영향을 주지 않는다", () => {
  const schema = read("src/lib/aws/auth-schema.ts");
  assert.match(schema, /pgSchema\("vote_auth"\)/);
  assert.match(schema, /id: uuid\("id"\)/);
  const grants = read("drizzle/aws/runtime-grants.sql");
  assert.match(grants, /GRANT USAGE ON SCHEMA vote_auth TO open_vote_app/);
  assert.doesNotMatch(grants, /auth\.users|app_open_vote|PUBLIC.*INSERT/);
  assert.match(read("next.config.ts"), /output: "standalone"/);
});
