// 독립 모아이투표 SMS outbox 작업자 (Node 24). 운영 실행은 명시적 플래그/승인 필요.
// 한 번 claimed된 작업은 중단 시 자동 재전송하지 않는다. sending/unknown은 수동 확인.
import pg from "pg";
import { openSmsPayload } from "../src/lib/aws/sms-payload.ts";
import { getNotifierConfig, sendNotifierBatch, SimplyNotifierError } from "../src/lib/simply-notifier.ts";

function classify(err) {
  return err instanceof SimplyNotifierError && err.status >= 400 && err.status < 500
    ? "failed" : "unknown";
}

export async function processOneSmsJob(pool, deliver) {
  const client = await pool.connect();
  let job;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT * FROM app_open_vote.aws_sms_outbox
      WHERE state='pending' ORDER BY created_at,id
      LIMIT 1 FOR UPDATE SKIP LOCKED`);
    job = rows[0];
    if (!job) { await client.query("ROLLBACK"); return null; }
    await client.query(`UPDATE app_open_vote.aws_sms_outbox
      SET state='sending',claimed_at=now() WHERE id=$1::uuid`, [job.id]);
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    throw new Error("SMS_OUTBOX_CLAIM_FAILED");
  } finally { client.release(); }

  // 이 구간에서 프로세스가 죽었다면 sending에 보류: 자동 재시도 금지.
  let state="unknown", payload;
  let providerCalled=false;
  try {
    payload = openSmsPayload(job.payload_sealed, `${job.kind}:${job.entity_id}`);
    const { rows: eligible } = await pool.query(
      job.kind === "otp" ? `SELECT 1 FROM app_open_vote.audit_otp_charges c
        JOIN app_open_vote.audit_otp a ON a.challenge=c.challenge
        JOIN app_open_vote.voter_registry v ON v.id=c.registry_id
        JOIN app_open_vote.elections e ON e.id=c.election_id
        WHERE c.challenge=$1::uuid AND c.state='sending' AND a.ready=false
          AND a.expires_at>now() AND a.challenge=c.challenge
          AND NOT v.has_voted AND e.status='active'
          AND (e.ends_at IS NULL OR e.ends_at>now())` :
        `SELECT 1 FROM app_open_vote.sms_dispatches d
        JOIN app_open_vote.voter_registry v ON v.id=d.registry_id
        JOIN app_open_vote.elections e ON e.id=d.election_id
        WHERE d.id=$1::uuid AND d.state='pending'
          AND NOT v.has_voted AND v.token_hash=$2
          AND e.status='active' AND e.trashed_at IS NULL
          AND (e.ends_at IS NULL OR e.ends_at>now())`,
      job.kind === "otp" ? [job.entity_id] : [job.entity_id,payload.issuedHash],
    );
    if (!eligible.length) {
      state="failed"; // 제공자 호출 전이므로 확정 실패
    } else {
      providerCalled=true;
      try {
        state = await deliver({
          phone:payload.phone, variables:payload.variables,
          template:payload.template, providerKey:job.provider_key,
        });
      } catch(err) { state=classify(err); }
      if (!["sent","failed"].includes(state)) state="unknown";
    }
  } catch {
    // 페이로드 해독 실패/키 오류도 장부 상태를 확인할 수 없으므로 보류.
    state="unknown";
  }
  const settlement = await pool.connect();
  try {
    await settlement.query("BEGIN");
    const { rows: locked }=await settlement.query(
      "SELECT state FROM app_open_vote.aws_sms_outbox WHERE id=$1::uuid FOR UPDATE",[job.id]);
    if (locked[0]?.state!=="sending") throw new Error("SMS_OUTBOX_STATE_CONFLICT");
    if (job.kind==="otp") {
      if (state!=="unknown") await settlement.query(
        "SELECT app_open_vote.audit_otp_settle($1::uuid,$2::boolean)",[job.entity_id,state==="sent"]);
    } else {
      if (state==="failed" && payload) {
        await settlement.query(
          "SELECT app_open_vote.restore_voter_tokens($1::uuid,$2::jsonb)",
          [job.election_id,JSON.stringify([{id:job.registry_id,hash:payload.issuedHash,
            previous_hash:payload.previousHash??null,
            previous_code_hash:payload.previousCodeHash??null}])]);
      }
      await settlement.query("SELECT app_open_vote.sms_settle($1::uuid,$2::text)",
        [job.entity_id,state]);
    }
    await settlement.query(`UPDATE app_open_vote.aws_sms_outbox SET state=$2::text,
      settled_at=now(),payload_sealed=CASE WHEN $2::text IN ('sent','failed')
        THEN NULL ELSE payload_sealed END
      WHERE id=$1::uuid`,[job.id,state]);
    await settlement.query("COMMIT");
  } catch {
    await settlement.query("ROLLBACK").catch(() => undefined);
    // 전송 성공 가능성이 있으면 자동 재시도하면 안 된다.
    throw new Error("SMS_OUTBOX_SETTLEMENT_UNCONFIRMED");
  } finally { settlement.release(); }
  return { id:job.id, kind:job.kind, state, providerCalled };
}

export function createSmsDelivery() {
  const cfg = getNotifierConfig();
  if (!cfg) throw new Error("SMS_WORKER_CONFIG_MISSING");
  return async (job) => {
    const result = await sendNotifierBatch({...cfg, template: job.template}, {
      recipients: [{phone: job.phone, variables: job.variables}],
      idempotencyKey: job.providerKey,
      timeoutMs: 15_000,
    });
    if (result.sent === 1 && result.results?.[0]?.status === "sent") return "sent";
    if (["failed", "error", "skipped"].includes(result.results?.[0]?.status))
      return "failed";
    return "unknown";
  };
}

async function main() {
  if (process.env.VOTE_AWS_SMS_SEND_ENABLED !== "true" ||
      process.argv[2] !== "--execute" ||
      process.env.VOTE_AWS_AUTH_PREVIEW !== "true" ||
      process.env.VOTE_AWS_DATA_PREVIEW !== "true") {
    throw new Error("SMS_WORKER_NOT_ENABLED");
  }
  if (!process.env.DATABASE_URL) throw new Error("SMS_WORKER_CONFIG_MISSING");
  const deliver = createSmsDelivery();
  const pool = new pg.Pool({ connectionString:process.env.DATABASE_URL,
    ssl:process.env.VOTE_DB_SSL_VERIFY==="false" ? false : {rejectUnauthorized:true} });
  try {
    while (true) {
      const done = await processOneSmsJob(pool, deliver);
      if (!done) break;
      // 송신 대상·번호·OTP·링크는 로그에 출력하지 않는다.
      process.stdout.write(JSON.stringify(done)+"\n");
    }
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url?.endsWith(process.argv[1].replaceAll("\\","/"))) {
  main().catch(e=>{process.stderr.write((e?.message??"SMS_WORKER_FAILED")+"\n");process.exitCode=1;});
}
