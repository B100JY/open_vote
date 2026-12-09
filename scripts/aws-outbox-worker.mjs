import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { createSmsDelivery, processOneSmsJob } from "./aws-sms-worker.mjs";
import { createEmailDelivery, processOneEmailJob } from "./aws-email-worker.mjs";

function log(event, details = {}, stream = process.stdout) {
  stream.write(JSON.stringify({ event, ...details }) + "\n");
}

async function main() {
  const smsEnabled = process.env.VOTE_AWS_SMS_SEND_ENABLED === "true";
  const emailEnabled = process.env.VOTE_AWS_EMAIL_SEND_ENABLED === "true";
  if (!smsEnabled && !emailEnabled) {
    log("outbox_worker_disabled");
    return;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString ||
      process.env.VOTE_DB_SSL_VERIFY !== "true" ||
      process.env.VOTE_AWS_AUTH_PREVIEW !== "true" ||
      process.env.VOTE_AWS_DATA_PREVIEW !== "true") {
    throw new Error("OUTBOX_WORKER_CONFIG_MISSING");
  }
  const databaseUrl = new URL(connectionString);
  const sslModes = databaseUrl.searchParams.getAll("sslmode");
  if (sslModes.some((mode) => mode !== "verify-full")) {
    throw new Error("OUTBOX_WORKER_TLS_REQUIRED");
  }
  databaseUrl.searchParams.set("sslmode", "verify-full");

  const sms = smsEnabled ? createSmsDelivery() : null;
  const email = emailEnabled ? createEmailDelivery() : null;
  const pool = new pg.Pool({
    connectionString: databaseUrl.toString(),
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
    application_name: "open_vote_outbox",
  });
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);

  // 유휴 연결이 끊기면 풀이 연결을 버리고 다음 조회 때 다시 연결한다.
  pool.on("error", () => log("outbox_worker_idle_connection_lost", {}, process.stderr));
  try {
    while (!stop.signal.aborted) {
      const sentSms = sms && await processOneSmsJob(pool, sms);
      if (sentSms) log("sms_outbox_settled", sentSms);
      const sentEmail = !stop.signal.aborted && email &&
        await processOneEmailJob(pool, email.deliver);
      if (sentEmail) log("email_outbox_settled", sentEmail);
      if (!sentSms && !sentEmail) {
        try {
          await sleep(5_000, undefined, { signal: stop.signal });
        } catch (error) {
          if (error.name !== "AbortError") throw error;
        }
      }
    }
  } finally {
    process.removeListener("SIGTERM", onStop);
    process.removeListener("SIGINT", onStop);
    email?.close();
    await pool.end();
  }
}

main().catch(() => {
  log("outbox_worker_failed", {}, process.stderr);
  process.exitCode = 1;
});
