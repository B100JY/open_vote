import "server-only";
import type { PoolClient } from "pg";
import { getAwsPool } from "./db";
import { blockStatus, nextFailureState, type RateLimitSnapshot } from "@/lib/rate-limit-window";

type LimitRow = {
  id: number; attempt_count: number; last_attempt_at: Date | null;
  blocked_until: Date | null;
};

const findSql = `SELECT id,attempt_count,last_attempt_at,blocked_until
  FROM app_open_vote.rate_limits WHERE ip_address=$1 AND endpoint=$2
  ORDER BY last_attempt_at DESC NULLS LAST, id DESC LIMIT 1`;

function snapshot(row: LimitRow): RateLimitSnapshot {
  return {
    attemptCount: Number(row.attempt_count),
    lastAttemptAtMs: row.last_attempt_at ? new Date(row.last_attempt_at).getTime() : null,
    blockedUntilMs: row.blocked_until ? new Date(row.blocked_until).getTime() : null,
  };
}

/** 한 IP·엔드포인트에 대한 실패 횟수는 여러 앱 인스턴스에서 원자적으로 갱신한다. */
export async function recordAwsFailedAttempt(ip: string, endpoint: string) {
  const client: PoolClient = await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    // 기존 rate_limits 표에 (ip,endpoint) unique 제약이 없어 advisory lock으로 직렬화.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text,0))",
      [ip, endpoint],
    );
    const { rows } = await client.query<LimitRow>(findSql + " FOR UPDATE", [ip, endpoint]);
    const result = nextFailureState(rows[0] ? snapshot(rows[0]) : null, Date.now());
    const args = [
      result.attemptCount, new Date(result.lastAttemptAtMs),
      result.blockedUntilMs ? new Date(result.blockedUntilMs) : null,
    ];
    if (rows[0]) {
      await client.query(
        `UPDATE app_open_vote.rate_limits SET
          attempt_count=$2,last_attempt_at=$3,blocked_until=$4 WHERE id=$1`,
        [rows[0].id, ...args],
      );
    } else {
      await client.query(
        `INSERT INTO app_open_vote.rate_limits
          (ip_address,endpoint,attempt_count,last_attempt_at,blocked_until)
          VALUES ($1,$2,$3,$4,$5)`,
        [ip, endpoint, ...args],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** 독립 DB가 불가할 때는 무제한 허용하지 않고 API에 오류를 전달한다. */
export async function checkAwsRateLimit(ip: string, endpoint: string) {
  const { rows } = await getAwsPool().query<LimitRow>(findSql, [ip, endpoint]);
  return blockStatus(rows[0]?.blocked_until
    ? new Date(rows[0].blocked_until).getTime() : null, Date.now());
}
