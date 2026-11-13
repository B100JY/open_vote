import "server-only";

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { getAwsPool } from "./db";
import { ELECTION_UUID } from "./election-store";

export const MAX_ADMIN_CREDIT_GRANT = 100_000_000;
const MAX_SAFE_BALANCE = BigInt(Number.MAX_SAFE_INTEGER);

export type CreditGrantInput = {
  requestId: string;
  actorId: string;
  email: string;
  amount: number;
  memo: string;
};

type Rejected = {
  ok: false; status: number; code: string; message: string;
};
type Granted = {
  ok: true; userId: string; balance: number; replayed: boolean;
};
export type CreditGrantResult = Rejected | Granted;

function rejected(status: number, code: string, message: string): Rejected {
  return { ok: false, status, code, message };
}

export function validCreditGrantRequest(input: CreditGrantInput): Rejected | null {
  if (!ELECTION_UUID.test(input.requestId)) {
    return rejected(400, "missing_idempotency_key", "요청 재시도 식별자(Idempotency-Key)가 필요합니다.");
  }
  if (!ELECTION_UUID.test(input.actorId)) {
    return rejected(401, "unauthorized", "모아이투표 관리자 로그인이 필요합니다.");
  }
  if (!input.email || input.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
    return rejected(400, "missing_email", "지급 대상 이메일을 확인해주세요.");
  }
  if (!Number.isSafeInteger(input.amount) || input.amount === 0 ||
      Math.abs(input.amount) > MAX_ADMIN_CREDIT_GRANT) {
    return rejected(400, "invalid_amount", "지급 금액은 0이 아닌 정수(±1억 이내)여야 합니다.");
  }
  if (input.memo.length > 500) {
    return rejected(400, "invalid_memo", "지급 사유는 500자 이내로 입력해주세요.");
  }
  return null;
}

type RequestRow = {
  actor_id: string; request_hash: string;
  target_user_id: string; balance_after: string;
};

/**
 * 앱 전용 PostgreSQL 트랜잭션:
 *  요청 잠금 -> 기존 성공 기록 확인 -> 검증된 OpenVote 회원 찾기 ->
 *  지갑 행 잠금 -> 잔액/원장/감사/요청 기록 저장 -> 단일 COMMIT.
 * 같은 requestId로 동시 재시도해도 정확히 한 번만 금전 원장을 기록한다.
 */
export async function grantAwsAdminCredits(input: CreditGrantInput): Promise<CreditGrantResult> {
  const email = input.email.trim().toLowerCase();
  const memo = input.memo.trim();
  const normalized = { ...input, email, memo };
  const invalid = validCreditGrantRequest(normalized);
  if (invalid) return invalid;
  const requestHash = createHash("sha256")
    .update(JSON.stringify([email, normalized.amount, memo]), "utf8").digest("hex");

  const client: PoolClient = await getAwsPool().connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    // credit_accounts의 owner lock과 별개: 동일 요청 UUID의 동시 실행/재시도를 직렬화한다.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
      [normalized.requestId],
    );
    const { rows: previous } = await client.query<RequestRow>(
      `SELECT actor_id::text,request_hash,target_user_id::text,balance_after::text
        FROM app_open_vote.admin_credit_requests WHERE request_id=$1::uuid`,
      [normalized.requestId],
    );
    if (previous[0]) {
      if (previous[0].actor_id !== normalized.actorId ||
          previous[0].request_hash !== requestHash) {
        await client.query("ROLLBACK");
        return rejected(409, "idempotency_conflict", "이미 다른 지급 요청에 사용한 식별자입니다.");
      }
      const saved = BigInt(previous[0].balance_after);
      if (saved > MAX_SAFE_BALANCE) throw new Error("CREDIT_BALANCE_NOT_SAFE");
      await client.query("COMMIT");
      committed = true;
      return { ok: true, userId: previous[0].target_user_id,
        balance: Number(saved), replayed: true };
    }

    const { rows: members } = await client.query<{ auth_user_id: string }>(
      `SELECT m.auth_user_id::text
         FROM app_open_vote.members m
         JOIN vote_auth."user" u ON u.id=m.auth_user_id
        WHERE lower(m.email)=$1::text AND m.email_verified=true
          AND u.email_verified=true AND m.role IN ('admin','creator')
        LIMIT 2`,
      [email],
    );
    if (members.length !== 1) {
      await client.query("ROLLBACK");
      return rejected(404, "member_not_found",
        "본인확인과 선거 생성 승인을 받은 모아이투표 회원만 포인트를 지급받을 수 있습니다.");
    }
    const targetId = members[0].auth_user_id;

    await client.query(
      "INSERT INTO app_open_vote.credit_accounts (user_id) VALUES ($1::uuid) ON CONFLICT DO NOTHING",
      [targetId],
    );
    const { rows: balances } = await client.query<{ balance: string }>(
      "SELECT balance::text FROM app_open_vote.credit_accounts WHERE user_id=$1::uuid FOR UPDATE",
      [targetId],
    );
    if (balances.length !== 1) throw new Error("CREDIT_ACCOUNT_MISSING");
    const nextBalance = BigInt(balances[0].balance) + BigInt(normalized.amount);
    if (nextBalance < BigInt(0)) {
      await client.query("ROLLBACK");
      return rejected(400, "insufficient_credits", "포인트 잔액이 부족합니다.");
    }
    if (nextBalance > MAX_SAFE_BALANCE) {
      await client.query("ROLLBACK");
      return rejected(409, "balance_overflow", "표시 가능한 포인트 잔액 범위를 초과했습니다.");
    }

    await client.query(
      `UPDATE app_open_vote.credit_accounts
          SET balance=$2::bigint,updated_at=now() WHERE user_id=$1::uuid`,
      [targetId, nextBalance.toString()],
    );
    const { rows: ledger } = await client.query<{ id: string }>(
      `INSERT INTO app_open_vote.credit_transactions
        (user_id,amount,balance_after,tx_type,memo,created_by)
        VALUES ($1::uuid,$2::bigint,$3::bigint,$4::text,$5::text,$6::uuid)
        RETURNING id::text`,
      [targetId, normalized.amount, nextBalance.toString(),
        normalized.amount > 0 ? "charge" : "admin_adjust",
        memo || `관리자 지급 (${normalized.actorId})`, normalized.actorId],
    );
    if (!ledger[0]) throw new Error("CREDIT_LEDGER_MISSING");

    await client.query(
      `INSERT INTO app_open_vote.audit_logs (event_type,details)
        VALUES ('credits_granted',$1::jsonb)`,
      [JSON.stringify({ target_user: targetId, amount: normalized.amount,
        balance_after: Number(nextBalance), actor: normalized.actorId,
        transaction_id: ledger[0].id, request_id: normalized.requestId })],
    );
    await client.query(
      `INSERT INTO app_open_vote.admin_credit_requests
        (request_id,actor_id,target_user_id,request_hash,transaction_id,balance_after)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::bigint)`,
      [normalized.requestId, normalized.actorId, targetId, requestHash,
        ledger[0].id, nextBalance.toString()],
    );
    await client.query("COMMIT");
    committed = true;
    return { ok: true, userId: targetId, balance: Number(nextBalance), replayed: false };
  } catch {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined);
    return rejected(503, "credit_grant_failed", "포인트 처리 상태를 확인하지 못했습니다. 같은 요청으로 다시 시도해주세요.");
  } finally {
    client.release();
  }
}
