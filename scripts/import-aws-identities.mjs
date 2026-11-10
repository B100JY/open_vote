// 사전 검증 + 신규 독립 DB 인증 계정 이관만 담당. 원본 Supabase 자격증명 사용 금지.
// 기본은 dry-run이며 --apply 는 운영용 독립 DB 생성·이전 승인 이후에만 가능.
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import {
  importLegacyIdentities,
  summarizeLegacyIdentities,
  validateLegacyIdentitySnapshot,
} from "../src/lib/aws/legacy-identity-import.ts";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const inputIdx = args.indexOf("--input");
  if (inputIdx < 0 || !args[inputIdx + 1]) {
    throw new Error("USAGE: node scripts/import-aws-identities.mjs --input <private-json> [--apply]");
  }
  const filename = args[inputIdx + 1];
  const raw = await readFile(filename, "utf8");
  if (raw.length > 5_000_000) throw new Error("SNAPSHOT_TOO_LARGE");
  const snapshot = validateLegacyIdentitySnapshot(JSON.parse(raw));
  const summary = summarizeLegacyIdentities(snapshot);
  // 사용자 이메일, UUID, 구글 subject, 파일명/경로는 로그에 출력하지 않는다.
  if (!apply) {
    console.log("DRY_RUN_VALID", JSON.stringify(summary));
    return;
  }
  if (process.env.VOTE_AWS_MEMBER_IMPORT_CONFIRM !== "APPROVED_NEW_DB_ONLY") {
    throw new Error("AUTH_IMPORT_EXPLICIT_CONFIRM_REQUIRED");
  }
  const connectionString = process.env.DATABASE_URL_MIGRATE;
  if (!connectionString) throw new Error("MIGRATION_DATABASE_NOT_CONFIGURED");
  const url = new URL(connectionString);
  const targetDb = decodeURIComponent(url.pathname.slice(1));
  if (targetDb !== "open_vote" || /supabase\.(co|com)|pooler\.supabase\.com/i.test(url.hostname)) {
    throw new Error("UNSAFE_MIGRATION_DATABASE_TARGET");
  }
  if (process.env.VOTE_DB_SSL_VERIFY !== "true") throw new Error("MIGRATION_TLS_REQUIRED");
  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  });
  try {
    await client.connect();
    const checked = await client.query("SELECT current_database() AS db");
    if (checked.rows[0]?.db !== "open_vote") throw new Error("WRONG_DATABASE");
    const result = await importLegacyIdentities(client, snapshot);
    console.log("AUTH_IDENTITY_IMPORT_APPLIED", JSON.stringify(result));
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  // DB 오류에 SQL 값/개인정보가 담길 수 있어 코드는 정해진 범위 내에서만 출력
  const code = typeof error?.message === "string" && /^[A-Z0-9_]{4,80}$/.test(error.message)
    ? error.message : "AUTH_IDENTITY_IMPORT_FAILED";
  console.error(code);
  process.exitCode = 1;
});
