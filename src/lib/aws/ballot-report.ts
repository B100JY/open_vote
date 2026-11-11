import "server-only";
import { NextResponse } from "next/server";
import { getAwsPool } from "./db";
import { requireAwsElectionView } from "./election-view";
import { ELECTION_UUID, pgWire } from "./election-store";
import { getAwsRequestMember } from "./request-member";
import { awsCanViewPrivate } from "./election-visibility";
import { normalizeElection } from "@/lib/utils";
import { jsonError } from "@/lib/api-response";

export type BallotReportType = "results" | "ledger";
type RawElection = Record<string, unknown> & {
  id: string; created_by: string | null; status: string;
  description_public: boolean; content_restricted: boolean;
  trashed_at: string | null;
};

const NO_CACHE = { "Cache-Control": "private, no-store" };

/**
 * 개표 결과/공개 원장 모두 'closed'에서만 원본 SQL 함수로 조회한다.
 * 진행 중인 선거는 어떤 계정(관리자 포함)으로도 득표 내역을 열람하지 못한다.
 * 투표지/명부 연결용 시각, 순번이나 명부 ID를 추가 조회하지 않는다.
 */
export async function awsBallotReport(
  request: Request,
  id: string,
  kind: BallotReportType,
): Promise<NextResponse> {
  if (!ELECTION_UUID.test(id)) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
  const denied = await requireAwsElectionView(request, id);
  if (denied) return denied;

  const pool = getAwsPool();
  await pool.query("SELECT app_open_vote.close_expired_elections()");
  const { rows } = await pool.query<RawElection>(
    "SELECT * FROM app_open_vote.elections WHERE id=$1::uuid", [id],
  );
  const election = rows[0];
  if (!election || election.trashed_at || !["active", "closed"].includes(election.status)) {
    return jsonError("선거 정보를 찾을 수 없습니다.", 404);
  }
  const member = request.headers.has("cookie") ? await getAwsRequestMember(request) : null;
  const actor = member
    ? { userId: member.authUserId, isAdmin: member.member.role === "admin" } : null;
  const privateAccess = awsCanViewPrivate(request, {
    id, created_by: election.created_by, content_restricted: election.content_restricted,
  }, actor);
  const raw = pgWire<RawElection>(election);
  const safeElection = normalizeElection(
    privateAccess || raw.description_public ? raw : { ...raw, description: null },
  );
  const accessScope = raw.content_restricted === false ? "public" : "restricted";

  if (raw.status !== "closed") {
    return kind === "results"
      ? NextResponse.json({
        election: safeElection, results: null, access_scope: accessScope,
        message: "결과는 투표가 종료된 뒤 공개됩니다.",
      }, { headers: NO_CACHE })
      : NextResponse.json({
        election: safeElection, ledger: null,
        message: "공개 원장은 투표가 종료된 뒤 공개됩니다.",
      }, { headers: NO_CACHE });
  }
  const func = kind === "results" ? "get_election_results" : "get_public_ballot_ledger";
  const { rows: data } = await pool.query<{ result: { success?: boolean; message?: string } }>(
    `SELECT app_open_vote.${func}($1::uuid) AS result`, [id],
  );
  const result = data[0]?.result;
  if (!result?.success) return jsonError(
    result?.message ?? "개표·검증 데이터를 불러오지 못했습니다.", 500,
  );
  return kind === "results"
    ? NextResponse.json({
      election: safeElection, results: result, access_scope: accessScope,
    }, { headers: NO_CACHE })
    : NextResponse.json({ election: safeElection, ledger: result }, { headers: NO_CACHE });
}
