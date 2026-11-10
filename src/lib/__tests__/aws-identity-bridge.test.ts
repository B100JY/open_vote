import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  summarizeLegacyIdentities,
  validateLegacyIdentitySnapshot,
} from "../aws/legacy-identity-import.ts";

const uuid1 = "11111111-1111-4111-8111-111111111111";
const uuid2 = "22222222-2222-4222-8222-222222222222";
const one = () => ({
  auth_user_id: uuid1,
  email: "GOOGLE@EXAMPLE.INVALID",
  display_name: "시험 회원",
  role: "admin",
  email_verified: true,
  origin_app: "open_vote",
  google_sub: "123456789012345678901",
});
const snapshot = (members: unknown[]) => ({ format: "open-vote-auth-identity-v1", members });

test("이전 회원 UUID와 검증된 Google sub를 정규화하고 보존", () => {
  const result = validateLegacyIdentitySnapshot(snapshot([one()]));
  assert.equal(result.members[0].auth_user_id, uuid1);
  assert.equal(result.members[0].email, "google@example.invalid");
  assert.equal(result.members[0].google_sub, one().google_sub);
  assert.deepEqual(summarizeLegacyIdentities(result), {
    users: 1, googleLinked: 1, requiresSeparateVerification: 0,
  });
});

test("타 앱 계정과 Google 이메일 미검증, 잘못된 sub 연결은 차단", () => {
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([
    { ...one(), origin_app: "nozolink" },
  ])), /FOREIGN_AUTH_APP/);
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([
    { ...one(), email_verified: false },
  ])), /UNVERIFIED_GOOGLE_IDENTITY/);
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([
    { ...one(), google_sub: "stranger" },
  ])), /INVALID_GOOGLE_SUB/);
});

test("메일/UUID/구글 sub 중복을 엄격하게 차단", () => {
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([one(), one()])), /DUPLICATE_USER_UUID/);
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([
    one(), { ...one(), auth_user_id: uuid2, email: "google@example.invalid", google_sub: null },
  ])), /DUPLICATE_MEMBER_EMAIL/);
  assert.throws(() => validateLegacyIdentitySnapshot(snapshot([
    one(), { ...one(), auth_user_id: uuid2, email: "second@example.invalid" },
  ])), /DUPLICATE_GOOGLE_SUB/);
});

test("Google sub가 없는 회원은 이메일 자동 연결 없이 별도 확인으로 남는다", () => {
  const result = validateLegacyIdentitySnapshot(snapshot([
    { ...one(), auth_user_id: uuid2, google_sub: null, role: "pending", email_verified: false },
  ]));
  assert.deepEqual(summarizeLegacyIdentities(result), {
    users: 1, googleLinked: 0, requiresSeparateVerification: 1,
  });
});

test("새 API는 AWS 데이터 미리보기 flag가 없으면 기존 동작을 유지", () => {
  const read = (p: string) => readFileSync(join(process.cwd(),p), "utf8");
  for (const file of [
    "src/app/api/elections/public-summary/route.ts",
    "src/app/api/credits/route.ts",
    "src/app/api/auth/me/route.ts",
    "src/lib/standalone-members.ts",
  ]) {
    assert.match(read(file), /VOTE_AWS_DATA_PREVIEW/);
  }
  const auth = read("src/lib/aws/auth.ts");
  assert.match(auth, /canCreateAwsMemberSession/);
  assert.match(auth, /before: async \(\) => false/);
  assert.match(read("src/lib/aws/legacy-identity-import.ts"), /BEGIN ISOLATION LEVEL SERIALIZABLE/);
});
