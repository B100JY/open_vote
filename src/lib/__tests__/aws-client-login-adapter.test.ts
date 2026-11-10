import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isSameOriginMutation } from "../aws/origin-guard.ts";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const target = "https://vote.bluerdot.net/api/auth/me";
function patch(origin: string | undefined, url = target) {
  return new Request(url, {
    method: "PATCH",
    headers: origin ? { Origin: origin } : {},
  });
}

test("쿠키 기반 회원 변경은 동일 origin에서만 허용하고 위조 출처는 거부", () => {
  assert.equal(isSameOriginMutation(patch("https://vote.bluerdot.net")), true);
  assert.equal(isSameOriginMutation(patch("http://localhost:3100", "http://localhost:3100/api/auth/me")), true);
  assert.equal(isSameOriginMutation(patch("https://evil.example")), false);
  assert.equal(isSameOriginMutation(patch("https://vote.bluerdot.net.evil.test")), false);
  assert.equal(isSameOriginMutation(patch("http://vote.bluerdot.net")), false);
  assert.equal(isSameOriginMutation(patch(undefined)), false);
  assert.equal(isSameOriginMutation(patch("null")), false);
  assert.equal(isSameOriginMutation(patch("garbage")), false);
});

test("클라이언트는 서버 제공자 판별에 실패하면 레거시로 자동 폴백하지 않는다", () => {
  const client = read("src/lib/client-auth.ts");
  assert.match(client, /fetch\("\/api\/auth\/provider"/);
  assert.match(client, /if \(!response\.ok\) throw new Error\("AUTH_PROVIDER_UNAVAILABLE"\)/);
  assert.match(client, /getClientAuthMode\(\) === "aws"/);
  assert.match(client, /createAuthClient\(\{ basePath: "\/api\/aws-auth" \}\)/);
  assert.match(client, /client\.signIn\.social\(/);
  assert.match(client, /supabase\.auth\.signOut\(\{ scope: "local" \}\)/);
  assert.match(client, /client\.signOut\(\)/);
  const provider = read("src/app/api/auth/provider/route.ts");
  assert.match(provider, /getAwsBackendMode\(\)/);
  assert.match(provider, /"Cache-Control": "private, no-store"/);
  assert.match(provider, /status: mode === "misconfigured" \? 503 : 200/);
});

test("기존 UI에 Better Auth 로그인·로그아웃 연결을 추가하되 투표용 이메일 인증은 유지", () => {
  const admin = read("src/components/admin-gate.tsx");
  assert.match(admin, /getClientAuthMode/);
  assert.match(admin, /signInMemberWithGoogle/);
  assert.match(admin, /signOutMember/);
  assert.match(admin, /getBrowserSupabase\(\)/);
  const nav = read("src/components/site-nav.tsx");
  assert.match(nav, /getClientAuthMode/);
  assert.match(nav, /signOutMember/);
  assert.match(nav, /moai-auth-changed/);
  const settings = read("src/app/settings/settings-client.tsx");
  assert.match(settings, /getClientAuthMode/);
  assert.match(settings, /credentials: "same-origin"/);
  assert.match(settings, /signOutMember/);
  const me = read("src/app/api/auth/me/route.ts");
  assert.match(me, /isSameOriginMutation\(request\)/);
  const voter = read("src/app/vote/[id]/auth/auth-client.tsx");
  assert.match(voter, /signInWithOtp/);
});
