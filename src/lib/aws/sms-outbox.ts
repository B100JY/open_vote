import "server-only";

import { createHash, randomInt, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getAwsPool } from "./db";
import { sealSmsPayload } from "./sms-payload";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

type QueueResult = {
  ok: true; challenge: string; expiresIn: number; retryAfter: number; queued: true;
} | { ok: false; status: number; error: string };

export function awsSmsQueueEnabled() {
  return process.env.VOTE_AWS_SMS_QUEUE_ENABLED === "true" &&
    /^[a-f0-9]{64}$/i.test(process.env.VOTE_AWS_SMS_OUTBOX_KEY ?? "");
}

/**
 * 감사 OTP 예약·차감 + AES-GCM 암호문 큐 입력을 하나의 트랜잭션에서 확정.
 * 이전 불명확 전송/처리중/대기 작업이 있다면 새 OTP를 발급하거나 과금하지 않는다.
 */
export async function queueAwsAuditOtp(registryId: string): Promise<QueueResult> {
  if (!awsSmsQueueEnabled() || !process.env.MOAI_OTP_TEMPLATE) {
    return { ok: false, status: 503, error: "sms_queue_not_configured" };
  }
  const client: PoolClient = await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    // 한 유권자에 대한 두 동시 OTP 요청은 한 대기열만 만들도록 직렬화.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,11))", [registryId]);
    const { rows: pending } = await client.query<{ id: string }>(
      `SELECT id FROM app_open_vote.aws_sms_outbox
       WHERE registry_id=$1::uuid AND kind='otp'
         AND state IN ('pending','sending','unknown') LIMIT 1`,
      [registryId],
    );
    if (pending.length) {
      await client.query("ROLLBACK");
      return { ok: false, status: 429, error: "sms_pending_review" };
    }

    const challenge = randomUUID();
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const { rows } = await client.query<{ result: {
      ok?: boolean; phone?: string; error?: string;
    } }>(
      `SELECT app_open_vote.audit_otp_issue(
       $1::uuid,$2::uuid,$3::text,$4::integer) AS result`,
      [registryId, challenge, hash(`${challenge}:${code}`), 1],
    );
    const result = rows[0]?.result;
    if (!result?.ok || typeof result.phone !== "string") {
      await client.query("ROLLBACK");
      return { ok: false, status: 429, error: result?.error ?? "otp_unavailable" };
    }
    const payload = sealSmsPayload({
      phone: result.phone, variables: { code },
      template: process.env.MOAI_OTP_TEMPLATE,
    }, `otp:${challenge}`);
    await client.query(
      `INSERT INTO app_open_vote.aws_sms_outbox(
        kind,entity_id,election_id,registry_id,payload_sealed,provider_key)
       SELECT 'otp',$2::uuid,v.election_id,v.id,$3::text,$4::text
       FROM app_open_vote.voter_registry v WHERE v.id=$1::uuid`,
      [registryId, challenge, payload, `moai-otp-${challenge}`],
    );
    await client.query("COMMIT");
    return { ok: true, challenge, expiresIn: 300, retryAfter: 60, queued: true };
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    return { ok: false, status: 503, error: "sms_queue_failed" };
  } finally {
    client.release();
  }
}
