import { getVoterCodePepper } from "@/lib/voter-code";
import { validViewToken, viewCookieName } from "@/lib/election-view-token";
import type { AwsActor } from "./election-store";

type Policy = { id: string; created_by: string | null; content_restricted: boolean };

/** 기존 투표 열람 쿠키와 동일한 서명 검증. 인증이 없는 경우에는 공개 자료만. */
export function awsHasViewCookie(request: Request, id: string): boolean {
  const secret = getVoterCodePepper();
  if (!secret) return false;
  const name = viewCookieName(id);
  const token = (request.headers.get("cookie") ?? "")
    .split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="))
    ?.slice(name.length + 1) ?? "";
  return validViewToken(token, id, secret);
}

export function awsCanViewPrivate(
  request: Request,
  election: Policy,
  actor: AwsActor | null,
): boolean {
  return awsHasViewCookie(request, election.id) ||
    Boolean(actor && (actor.isAdmin || (election.created_by && actor.userId === election.created_by)));
}

export function awsCanViewContent(request: Request, election: Policy, actor: AwsActor | null): boolean {
  return election.content_restricted === false || awsCanViewPrivate(request, election, actor);
}
