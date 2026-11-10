import type { Pool } from "pg";

/** 새 인증 세션 생성 시 매번 앱 회원/이메일/역할을 검증한다. */
export async function canCreateAwsMemberSession(
  db: Pick<Pool, "query">, authUserId: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(authUserId)) return false;
  const { rows } = await db.query<{ role: string; email_matches: boolean; member_verified: boolean }>(`
    SELECT m.role, lower(m.email)=lower(u.email) AS email_matches,
           m.email_verified AS member_verified
      FROM app_open_vote.members m
      JOIN vote_auth."user" u ON u.id=m.auth_user_id
     WHERE m.auth_user_id=$1::uuid
  `, [authUserId]);
  return rows.length === 1 &&
    rows[0].email_matches &&
    rows[0].member_verified &&
    (rows[0].role === "admin" || rows[0].role === "creator");
}
