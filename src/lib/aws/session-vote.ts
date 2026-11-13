import { readAwsEmailSession } from "./email-voter";
import "server-only";
import { getAwsPool } from "./db";
import { getAwsRequestMember } from "./request-member";
import { isSameOriginMutation } from "./origin-guard";
import { ELECTION_UUID } from "./election-store";

type VoteResult = { success?: boolean; error?: string; message?: string; receipt_hash?: string };
type Rejected = { ok: false; status: number; error: string; message: string };
type Accepted = { ok: true; result: VoteResult | null };

/**
 * 관리자·생성자용 Better Auth 쿠키와 독립 등록 명부만 사용한다.
 * 이메일만 같은 사용자로 명부를 찾아주지 않으며, 감사 선거는 audit_cast 전용 경로로 보낸다.
 */
export async function castAwsSessionVote(
  request: Request, electionId: string,
  selection: unknown, receiptHash: string,
): Promise<Rejected | Accepted> {
  if (!isSameOriginMutation(request)) {
    return { ok: false, status: 403, error: "origin_forbidden",
      message: "요청 출처를 확인할 수 없습니다." };
  }
  if (!ELECTION_UUID.test(electionId)) {
    return { ok: false, status: 403, error: "election_not_found",
      message: "선거 정보를 찾을 수 없습니다." };
  }
  const { rows } = await getAwsPool().query<{ auth_mode: string; audit_version: number }>(
    "SELECT auth_mode,audit_version FROM app_open_vote.elections WHERE id=$1::uuid",
    [electionId],
  );
  const election = rows[0];
  if (!election) {
    return { ok: false, status: 403, error: "election_not_found",
      message: "선거 정보를 찾을 수 없습니다." };
  }
  if (election.auth_mode === "sms_token") {
    return { ok: false, status: 403, error: "auth_mode_mismatch",
      message: "이 투표는 문자로 받은 개별 링크로만 참여할 수 있습니다." };
  }
  if (election.auth_mode === "email_link") {
    const session = await readAwsEmailSession(request, electionId);
    if (!session) {
      return { ok: false, status: 401, error: "unauthorized",
        message: "이메일 인증 링크로 먼저 본인 확인을 해주세요." };
    }
    if (election.audit_version === 1) {
      return { ok: false, status: 409, error: "audit_required",
        message: "감사 선거는 서명 확인증 접수 경로를 이용해주세요." };
    }
    const { rows: cast } = await getAwsPool().query<{ result: VoteResult }>(
      `SELECT app_open_vote.cast_ballot_internal($1::uuid,$2::uuid,NULL,$3::jsonb,$4::text) AS result`,
      [electionId, session.registryId, JSON.stringify(selection), receiptHash],
    );
    return { ok:true, result:cast[0]?.result ?? null };
  }
  if (election.auth_mode !== "member_session") {
    return { ok: false, status: 403, error: "auth_mode_mismatch",
      message: "지원하지 않는 투표 인증 방식입니다." };
  }
  const member = await getAwsRequestMember(request);
  if (!member) {
    return { ok: false, status: 401, error: "unauthorized",
      message: "로그인이 필요합니다." };
  }
  if (election.audit_version === 1) {
    return { ok: false, status: 409, error: "audit_required",
      message: "감사 선거는 서명 확인증 접수 경로를 이용해주세요." };
  }
  const { rows: cast } = await getAwsPool().query<{ result: VoteResult }>(
    `SELECT app_open_vote.cast_member_ballot(
      $1::uuid,$2::uuid,$3::jsonb,$4::text
    ) AS result`,
    [electionId, member.authUserId, JSON.stringify(selection), receiptHash],
  );
  return { ok: true, result: cast[0]?.result ?? null };
}
