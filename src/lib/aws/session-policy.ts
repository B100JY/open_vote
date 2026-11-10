import type { Member } from "@/lib/standalone-members";

export type SessionIdentity = {
  session: { userId: string };
  user: { id: string; email: string; emailVerified: boolean };
} | null;

/**
 * 쿠키 세션의 사용자와 앱 전용 회원 UUID 및 검증 상태가 모두 일치해야 한다.
 * 이메일만 같은 계정을 신뢰하지 않으며, 실제 Google 연결은 별도 DB 조회로 확인한다.
 */
export function checkAwsSessionMembership(
  session: SessionIdentity,
  member: Member | null,
  googleLinked: boolean,
): boolean {
  if (!session?.user || !member || !session.session) return false;
  return session.user.id === session.session.userId
    && session.user.id === member.auth_user_id
    && session.user.emailVerified === true
    && member.email_verified === true
    && session.user.email.trim().toLowerCase() === member.email.trim().toLowerCase()
    && (member.role === "creator" || member.role === "admin")
    && googleLinked;
}
