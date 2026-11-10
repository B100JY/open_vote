import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAwsBackendMode } from "../aws/backend-mode.ts";
import { checkAwsSessionMembership, type SessionIdentity } from "../aws/session-policy.ts";
import type { Member } from "../standalone-members.ts";

const id = "11111111-1111-4111-8111-111111111111";
const member: Member = {
  id: "22222222-2222-4222-8222-222222222222",
  auth_user_id: id,
  email: "member@example.invalid",
  display_name: "가상 회원",
  email_verified: true,
  role: "creator",
  created_at: "2026-11-10T00:00:00.000Z",
};
const session: SessionIdentity = {
  session: { userId: id },
  user: { id, email: "Member@Example.Invalid", emailVerified: true },
};

test("기존 백엔드 또는 완전 격리 AWS 모드만 허용하고 중간 상태는 실패", () => {
  assert.equal(resolveAwsBackendMode(false, false), "legacy");
  assert.equal(resolveAwsBackendMode(true, true), "aws");
  assert.equal(resolveAwsBackendMode(false, true), "misconfigured");
  assert.equal(resolveAwsBackendMode(true, false), "misconfigured");
});

test("로그인 세션의 UUID·검증 이메일·Google 연결·활성 역할을 매번 요구", () => {
  assert.equal(checkAwsSessionMembership(session, member, true), true);
  assert.equal(checkAwsSessionMembership(session, member, false), false);
  assert.equal(checkAwsSessionMembership(null, member, true), false);
  assert.equal(checkAwsSessionMembership(session, null, true), false);
  assert.equal(checkAwsSessionMembership(session, { ...member, role: "suspended" }, true), false);
  assert.equal(checkAwsSessionMembership(session, { ...member, role: "pending" }, true), false);
  assert.equal(checkAwsSessionMembership(session, { ...member, email_verified: false }, true), false);
  assert.equal(checkAwsSessionMembership(session, { ...member, auth_user_id: "33333333-3333-4333-8333-333333333333" }, true), false);
  assert.equal(checkAwsSessionMembership(session, { ...member, email: "other@example.invalid" }, true), false);
  assert.equal(checkAwsSessionMembership({
    session: { userId: id },
    user: { ...session!.user, emailVerified: false },
  }, member, true), false);
  assert.equal(checkAwsSessionMembership({
    session: { userId: id },
    user: { ...session!.user, id: "33333333-3333-4333-8333-333333333333" },
  }, member, true), false);
});

test("AWS 쿠키 인증 경로는 기존 Supabase Bearer를 재사용하지 않는다", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
  const aws = read("src/lib/aws/request-member.ts");
  const legacy = read("src/lib/supabase/auth.ts");
  assert.match(aws, /request\.headers\.has\("authorization"\)/);
  assert.match(aws, /auth\.api\.getSession\(\{ headers: request\.headers \}\)/);
  assert.match(aws, /checkAwsSessionMembership/);
  assert.match(legacy, /getAwsBackendMode\(\) !== "legacy"/);
  for (const path of [
    "src/app/api/credits/route.ts",
    "src/app/api/auth/me/route.ts",
    "src/app/api/elections/[id]/stats/route.ts",
    "src/app/api/elections/public-summary/route.ts",
  ]) {
    assert.match(read(path), /getAwsBackendMode/);
    assert.match(read(path), /misconfigured/);
  }
  assert.match(read("src/lib/aws/election-view.ts"), /requireAwsElectionView/);
});
