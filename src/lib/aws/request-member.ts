import "server-only";
import type { Member } from "@/lib/standalone-members";
import { getAwsAuth } from "./auth";
import { getAwsPool } from "./db";
import { readAwsMemberByAuthId } from "./read-model";
import { getAwsBackendMode } from "./backend-mode";

import { checkAwsSessionMembership, type SessionIdentity } from "./session-policy";

export type AwsRequestMember = {
  authUserId: string;
  member: Member;
  googleLinked: boolean;
};

/** 매 요청 시 Better Auth 서명 쿠키를 확인하고 DB에서 앱 역할·Google 연결을 재검증. */
export async function getAwsRequestMember(request: Request): Promise<AwsRequestMember | null> {
  if (getAwsBackendMode() !== "aws") return null;
  // 전환 전 기존 UI의 Supabase Bearer 헤더가 섞이면 자격을 명확히 거부한다.
  if (request.headers.has("authorization")) return null;
  const auth = getAwsAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user || !session.session) return null;
  const member = await readAwsMemberByAuthId(getAwsPool(), session.user.id);
  const { rows: google } = await getAwsPool().query<{ connected: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM vote_auth.account
        WHERE user_id=$1::uuid AND provider_id='google'
     ) AS connected`,
    [session.user.id],
  );
  const googleLinked = google[0]?.connected === true;
  const match: SessionIdentity = {
    session: { userId: session.session.userId },
    user: {
      id: session.user.id,
      email: session.user.email,
      emailVerified: session.user.emailVerified,
    },
  };
  if (!checkAwsSessionMembership(match, member, googleLinked)) return null;
  return { authUserId: session.user.id, member: member!, googleLinked };
}
