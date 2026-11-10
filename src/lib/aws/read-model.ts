import type { Pool } from "pg";

/** 서버 SQL 전용 읽기 모델. DTO 키는 기존 Supabase JSON 계약을 그대로 따른다. */
type SqlReader = Pick<Pool, "query">;

export type AwsMemberRecord = {
  id: string;
  auth_user_id: string;
  email: string;
  display_name: string;
  role: "pending" | "creator" | "admin" | "suspended";
  email_verified: boolean;
  created_at: string;
};

export async function readAwsMemberByAuthId(db: SqlReader, authUserId: string): Promise<AwsMemberRecord | null> {
  const { rows } = await db.query<Omit<AwsMemberRecord, "created_at"> & { created_at: Date | string }>(`
    SELECT id::text, auth_user_id::text, email, display_name, role, email_verified, created_at
      FROM app_open_vote.members
     WHERE auth_user_id=$1::uuid
  `, [authUserId]);
  const row = rows[0];
  return row ? {
    ...row,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  } : null;
}

export type AwsHomeElection = {
  id: string;
  name: string;
  ends_at: string | null;
  starts_at: string | null;
  auth_mode: string | null;
  status: string;
  content_restricted: boolean;
  organization_name: string | null;
};

type RawHomeRow = Omit<AwsHomeElection, "ends_at" | "starts_at"> & {
  ends_at: string | Date | null;
  starts_at: string | Date | null;
};

/** 기존 workspace_home_elections와 정렬 기준을 공유한다. page는 원본 API와 동일한 100건. */
export async function readAwsHomeElections(db: SqlReader, now: number): Promise<AwsHomeElection[]> {
  const at = new Date(now).toISOString();
  const all: AwsHomeElection[] = [];
  for (let offset = 0; ; offset += 100) {
    const { rows } = await db.query<RawHomeRow>(`
      SELECT h.id::text, h.name, h.ends_at, e.starts_at, e.auth_mode,
             h.status, h.content_restricted, e.organization_name
        FROM app_open_vote.workspace_home_elections($1::timestamptz) h
        JOIN app_open_vote.elections e ON e.id=h.id
       ORDER BY (e.status='active' AND (e.ends_at IS NULL OR e.ends_at>$1::timestamptz)) DESC,
                COALESCE(e.closed_at,e.ends_at) DESC NULLS LAST, e.id
       LIMIT 100 OFFSET $2::integer
    `, [at, offset]);
    all.push(...rows.map((row) => ({
      ...row,
      ends_at: row.ends_at instanceof Date ? row.ends_at.toISOString() : row.ends_at,
      starts_at: row.starts_at instanceof Date ? row.starts_at.toISOString() : row.starts_at,
    })));
    if (rows.length < 100) break;
  }
  return all;
}

export async function readAwsElectionStats(db: SqlReader, electionId: string): Promise<unknown> {
  const { rows } = await db.query<{ stats: unknown }>(
    "SELECT app_open_vote.get_election_stats($1::uuid) AS stats", [electionId],
  );
  return rows[0]?.stats ?? null;
}

export type AwsCreditAccount = {
  balance: number;
  updated_at: string | null;
};
export type AwsCreditTransaction = {
  id: string;
  amount: number;
  balance_after: number;
  tx_type: string;
  election_id: string | null;
  memo: string | null;
  created_at: string;
};

/** 포인트 원장은 bigint → Number가 안전할 때만 반환. 안전하지 않으면 데이터 유실 방지를 위해 실패한다. */
function safePointNumber(value: unknown): number {
  const result = typeof value === "string" ? Number(value) : value;
  if (typeof result !== "number" || !Number.isSafeInteger(result)) {
    throw new Error("UNSAFE_POINT_INTEGER");
  }
  return result;
}

export async function readAwsCredits(db: SqlReader, ownerId: string): Promise<{
  balance: number;
  transactions: AwsCreditTransaction[];
}> {
  const [account, history] = await Promise.all([
    db.query<{ balance: string | number }>(
      "SELECT balance FROM app_open_vote.credit_accounts WHERE user_id=$1::uuid", [ownerId],
    ),
    db.query<{
      id: string; amount: string | number; balance_after: string | number;
      tx_type: string; election_id: string | null; memo: string | null; created_at: Date | string;
    }>(`
      SELECT id::text, amount, balance_after, tx_type, election_id::text, memo, created_at
        FROM app_open_vote.credit_transactions
       WHERE user_id=$1::uuid
       ORDER BY created_at DESC LIMIT 50
    `, [ownerId]),
  ]);
  return {
    balance: safePointNumber(account.rows[0]?.balance ?? 0),
    transactions: history.rows.map((row) => ({
      id: row.id,
      amount: safePointNumber(row.amount),
      balance_after: safePointNumber(row.balance_after),
      tx_type: row.tx_type,
      election_id: row.election_id,
      memo: row.memo,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    })),
  };
}
