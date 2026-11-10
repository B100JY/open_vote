import type { PoolClient } from "pg";

/**
 * Better Auth 이전 전용: 공유 Supabase auth.users 값을 직접 조작하지 않는다.
 * 신뢰된 읽기 전용 추출 결과 중 이 앱에 속하는 최소 정보만 사용한다.
 * 권한(role)은 이 함수가 수정하지 않으며 app_open_vote.members의 원본 복원을 기다린다.
 */
export type LegacyIdentity = {
  auth_user_id: string;
  email: string;
  display_name: string;
  role: "pending" | "creator" | "admin" | "suspended";
  email_verified: boolean;
  origin_app: "open_vote";
  google_sub: string | null;
};
export type LegacyIdentitySnapshot = {
  format: "open-vote-auth-identity-v1";
  members: LegacyIdentity[];
};
export type IdentityImportSummary = {
  users: number;
  googleLinked: number;
  requiresSeparateVerification: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUB = /^[0-9]{6,64}$/;
const ROLES = new Set(["pending", "creator", "admin", "suspended"]);

function field(input: Record<string, unknown>, name: string): string {
  const value = input[name];
  if (typeof value !== "string") throw new Error(`INVALID_${name.toUpperCase()}`);
  return value;
}

/** 이 검증은 계정 소유 증명이 아니다. 원본 앱/Google-sub 대조는 별도로 수행한다. */
export function validateLegacyIdentitySnapshot(input: unknown): LegacyIdentitySnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_SNAPSHOT");
  const source = input as Record<string, unknown>;
  if (source.format !== "open-vote-auth-identity-v1" ||
      !Array.isArray(source.members) || source.members.length > 100_000) {
    throw new Error("INVALID_SNAPSHOT");
  }
  const ids = new Set<string>();
  const emails = new Set<string>();
  const subjects = new Set<string>();
  const members: LegacyIdentity[] = [];
  for (const item of source.members) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("INVALID_MEMBER");
    const obj = item as Record<string, unknown>;
    if (obj.origin_app !== "open_vote") throw new Error("FOREIGN_AUTH_APP");
    const authUserId = field(obj, "auth_user_id").toLowerCase();
    const email = field(obj, "email").trim().toLowerCase();
    const name = field(obj, "display_name").trim();
    const role = field(obj, "role");
    if (!UUID.test(authUserId) || /^0{8}-/.test(authUserId)) throw new Error("INVALID_UUID");
    if (email.length > 320 || !EMAIL.test(email)) throw new Error("INVALID_EMAIL");
    if (name.length < 2 || name.length > 60) throw new Error("INVALID_DISPLAY_NAME");
    if (!ROLES.has(role)) throw new Error("INVALID_ROLE");
    if (typeof obj.email_verified !== "boolean") throw new Error("INVALID_VERIFICATION");
    if (ids.has(authUserId)) throw new Error("DUPLICATE_USER_UUID");
    if (emails.has(email)) throw new Error("DUPLICATE_MEMBER_EMAIL");
    ids.add(authUserId);
    emails.add(email);
    let googleSub: string | null = null;
    if (obj.google_sub !== null) {
      if (typeof obj.google_sub !== "string" || !SUB.test(obj.google_sub)) {
        throw new Error("INVALID_GOOGLE_SUB");
      }
      googleSub = obj.google_sub;
      if (!obj.email_verified) throw new Error("UNVERIFIED_GOOGLE_IDENTITY");
      if (subjects.has(googleSub)) throw new Error("DUPLICATE_GOOGLE_SUB");
      subjects.add(googleSub);
    }
    members.push({
      auth_user_id: authUserId,
      email, display_name: name,
      role: role as LegacyIdentity["role"],
      email_verified: obj.email_verified,
      origin_app: "open_vote",
      google_sub: googleSub,
    });
  }
  return { format: "open-vote-auth-identity-v1", members };
}

export function summarizeLegacyIdentities(snapshot: LegacyIdentitySnapshot): IdentityImportSummary {
  const googleLinked = snapshot.members.filter((m) => m.google_sub !== null).length;
  return {
    users: snapshot.members.length,
    googleLinked,
    requiresSeparateVerification: snapshot.members.length - googleLinked,
  };
}

/** 새 독립 DB의 vote_auth 표만 변경. 재실행 시 동일한 결과, 불일치는 전부 롤백. */
export async function importLegacyIdentities(
  client: Pick<PoolClient, "query">,
  snapshot: LegacyIdentitySnapshot,
): Promise<IdentityImportSummary> {
  const checked = validateLegacyIdentitySnapshot(snapshot);
  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('open_vote_auth_identity_import_v1'))");
    // 대상 DB에는 이전 전에 등록된 임의 OAuth 계정이 있어서는 안 됨. 동일 UUID는 재실행 허용.
    for (const member of checked.members) {
      const lookup = await client.query<{ id: string; email: string }>(
        'SELECT id::text, email FROM vote_auth."user" WHERE id=$1::uuid OR lower(email)=$2 FOR UPDATE',
        [member.auth_user_id, member.email],
      );
      if (lookup.rows.some((row) => row.id !== member.auth_user_id ||
          row.email.trim().toLowerCase() !== member.email)) {
        throw new Error("AUTH_USER_OWNERSHIP_CONFLICT");
      }
      if (lookup.rows.length === 0) {
        await client.query(
          'INSERT INTO vote_auth."user"(id,name,email,email_verified) VALUES ($1::uuid,$2,$3,$4)',
          [member.auth_user_id, member.display_name, member.email, member.email_verified],
        );
      }
      const otherAccount = await client.query<{ account_id: string; provider_id: string }>(
        "SELECT account_id, provider_id FROM vote_auth.account WHERE user_id=$1::uuid FOR UPDATE",
        [member.auth_user_id],
      );
      // 외부 임의 연결, 비밀번호/기존 소셜 계정 혼입은 허용하지 않는다.
      if (otherAccount.rows.some((row) => row.provider_id !== "google" ||
          row.account_id !== member.google_sub)) {
        throw new Error("EXISTING_AUTH_ACCOUNT_CONFLICT");
      }
      if (member.google_sub) {
        const linked = await client.query<{ user_id: string }>(
          "SELECT user_id::text FROM vote_auth.account WHERE provider_id='google' AND account_id=$1 FOR UPDATE",
          [member.google_sub],
        );
        if (linked.rows.some((row) => row.user_id !== member.auth_user_id)) {
          throw new Error("GOOGLE_SUB_OWNERSHIP_CONFLICT");
        }
        if (linked.rows.length === 0) {
          await client.query(
            "INSERT INTO vote_auth.account(id,account_id,provider_id,user_id) VALUES (gen_random_uuid(),$1,'google',$2::uuid)",
            [member.google_sub, member.auth_user_id],
          );
        }
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return summarizeLegacyIdentities(checked);
}
