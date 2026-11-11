import "server-only";
import { createHash } from "node:crypto";
import { getAwsPool } from "./db";
import { pgWire } from "./election-store";
import { normalizeElection } from "@/lib/utils";

type VoteRpc = { success?: boolean; error?: string; message?: string; receipt_hash?: string };
type ElectionRow = Record<string, unknown> & {
  id: string; trashed_at: string | null; starts_at: string | null;
  ends_at: string | null; status: string;
};
type LinkRow = {
  id: string; election_id: string; has_voted: boolean; token_expires_at: string | null;
  election: ElectionRow; deletion_held: boolean;
};

export function sha256VoteLink(token: string) {
  return createHash("sha256").update(token.trim()).digest("hex");
}

/** 원본 단일 SQL 함수가 명부 잠금·중복투표·기간·규칙·영수증을 한 트랜잭션에서 검증한다. */
export async function castAwsPublicVote(
  kind: "code" | "link",
  credential: string,
  selection: unknown,
  receiptHash: string,
): Promise<VoteRpc | null> {
  const name = kind === "code" ? "cast_code_ballot" : "cast_link_ballot";
  const { rows } = await getAwsPool().query<{ result: VoteRpc }>(
    `SELECT app_open_vote.${name}($1::text,$2::jsonb,$3::text) AS result`,
    [credential, JSON.stringify(selection), receiptHash],
  );
  return rows[0]?.result ?? null;
}

/**
 * 토큰/코드의 해시로만 조회한다. 응답에는 유권자 이름, 연락처, 명부 ID가 없다.
 * 토큰 원문도 DB에 저장하거나 요청 로그에 남기지 않는다.
 */
export async function readAwsVoteLinkStatus(
  column: "token_hash" | "code_hash",
  hash: string,
) {
  const pool = getAwsPool();
  await pool.query("SELECT app_open_vote.close_expired_elections()");
  const { rows } = await pool.query<LinkRow>(
    `SELECT v.id::text,v.election_id::text,v.has_voted,v.token_expires_at,
        row_to_json(e)::jsonb AS election,
        EXISTS(SELECT 1 FROM app_open_vote.election_objections x
          WHERE x.election_id=e.id) AS deletion_held
       FROM app_open_vote.voter_registry v
       JOIN app_open_vote.elections e ON e.id=v.election_id
       WHERE v.${column}=$1::text LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (!row) return null;
  const election = normalizeElection(pgWire(row.election));
  const now = Date.now();
  return {
    deletionPending: !!election.trashed_at,
    purgeAfter: election.purge_after,
    deletionHeld: row.deletion_held,
    election: {
      id: election.id,
      audit_version: election.audit_version,
      name: election.name,
      organization_name: election.organization_name,
      description: election.trashed_at ? null : election.description,
      candidates: election.trashed_at ? [] : election.candidates,
      status: election.status,
      starts_at: election.starts_at,
      ends_at: election.ends_at,
      ballot_type: election.ballot_type,
      min_choices: election.min_choices,
      max_choices: election.max_choices,
      allow_blank: election.allow_blank,
    },
    hasVoted: row.has_voted,
    expired: row.token_expires_at ? new Date(row.token_expires_at).getTime() < now : false,
    ended: election.ends_at ? new Date(election.ends_at).getTime() <= now : false,
    notStarted: election.starts_at ? new Date(election.starts_at).getTime() > now : false,
  };
}
