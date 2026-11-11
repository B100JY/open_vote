import "server-only";

import { getAwsBackendMode } from "./backend-mode";
import { getAwsRequestMember } from "./request-member";
import { isSameOriginMutation } from "./origin-guard";
import { requireAdmin, requireVoteCreator } from "@/lib/supabase/auth";

type Creator = { ok: true; userId: string; isAdmin: boolean };
type Denied = { ok: false; status: number; error: string; message: string };
export type ElectionActor = Creator | Denied;

/** API 응답과 권한 판단을 기존 모드/독립 모드가 공유하되, 자격증명은 절대 혼합하지 않는다. */
export async function requireElectionActor(
  request: Request,
  opts: { adminOnly?: boolean; mutation?: boolean } = {},
): Promise<ElectionActor> {
  const mode = getAwsBackendMode();
  if (mode === "misconfigured") {
    return { ok: false, status: 503, error: "auth_mode_invalid", message: "인증 설정을 확인할 수 없습니다." };
  }
  if (mode === "aws") {
    if (opts.mutation && !isSameOriginMutation(request)) {
      return { ok: false, status: 403, error: "origin_forbidden", message: "요청 출처를 확인할 수 없습니다." };
    }
    const user = await getAwsRequestMember(request);
    if (!user) {
      return { ok: false, status: 401, error: "unauthorized", message: "모아이투표 로그인이 필요합니다." };
    }
    if (opts.adminOnly && user.member.role !== "admin") {
      return { ok: false, status: 403, error: "forbidden", message: "모아이투표 관리자 권한이 필요합니다." };
    }
    return { ok: true, userId: user.authUserId, isAdmin: user.member.role === "admin" };
  }
  const auth = opts.adminOnly ? await requireAdmin(request) : await requireVoteCreator(request);
  if (!auth.ok) return auth;
  return { ok: true, userId: auth.user.user.id, isAdmin: auth.member.role === "admin" };
}

/** 관리자만 다른 사람이 만든 선거를 변경할 수 있다. */
export function canActorManageElection(actor: Creator, createdBy: string | null): boolean {
  return actor.isAdmin || (createdBy !== null && createdBy === actor.userId);
}
