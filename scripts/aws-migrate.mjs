// bluerdot-migrate 전용: 신규 독립 open_vote DB 초기 구조 및 후속 SQL.
// 기동 중 자동 실행 금지. 운영 공유 Supabase/다른 앱 DB에 적용하지 않는다.
import { Client } from "pg";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const baseline = [
  "00_bootstrap.sql", "01_tables.sql", "02_constraints.sql", "03_indexes.sql",
  ...Array.from({ length: 9 }, (_, i) => `04_functions_${String(i + 1).padStart(2, "0")}.sql`),
  "04_functions_security.sql", "05_triggers.sql", "06_runtime_privileges.sql",
  "07_operational_defaults.sql",
];
const later = [
  "20261113_admin_credit_requests.sql",
  "20261113_sms_outbox.sql",
  "20261113_email_voter_ses.sql",
  "20261113_outbox_retention_purge.sql",
];
const migrations = [
  ...["0000_jazzy_lorna_dane.sql", "0001_condemned_doomsday.sql",
    "runtime-grants.sql"].map(name => "auth/" + name),
  ...baseline.map(name => "baseline/" + name),
  ...later.map(name => "incremental/" + name),
];
const sha = text => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");

async function main() {
  if (!process.env.DATABASE_URL) throw Error("MIGRATE_DB_URL_MISSING");
  const root = join(process.cwd(), "sql");
  const manifest = JSON.parse(await readFile(join(root, "baseline", "manifest.json"), "utf8"));
  const read = await Promise.all(migrations.map(async name => {
    const content = await readFile(join(root, name), "utf8");
    const hash = sha(content);
    if (name.startsWith("baseline/") &&
      manifest.sql_sha256[name.slice("baseline/".length)] !== hash)
      throw Error("BASELINE_HASH_MISMATCH:" + name);
    return { name, content, hash };
  }));
  const client = new Client({connectionString:process.env.DATABASE_URL});
  await client.connect();
  let transaction=false;
  try {
    const { rows: who } = await client.query(
      "SELECT current_database() AS db,current_user AS role");
    if (who[0]?.db !== "open_vote" || who[0]?.role !== "open_vote_migrate")
      throw Error("WRONG_MIGRATION_DATABASE_OR_ROLE");
    await client.query("BEGIN");
    transaction=true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext('open_vote:schema:migrate'))");
    await client.query(`CREATE TABLE IF NOT EXISTS public.open_vote_schema_migrations (
      filename text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query("REVOKE ALL ON public.open_vote_schema_migrations FROM PUBLIC");
    let applied=0,skipped=0;
    for (const {name,content,hash} of read) {
      const {rows} = await client.query(
        "SELECT sha256 FROM public.open_vote_schema_migrations WHERE filename=$1", [name]);
      if (rows[0]) {
        if (rows[0].sha256 !== hash) throw Error("MIGRATION_CHANGED:" + name);
        skipped++; continue;
      }
      await client.query(content);
      await client.query(
        "INSERT INTO public.open_vote_schema_migrations(filename,sha256) VALUES ($1,$2)",
        [name,hash]);
      applied++;
      process.stdout.write("APPLIED " + name + "\n");
    }
    const { rows: check } = await client.query(
      "SELECT app_open_vote.assert_permission_baseline() AS result");
    if (typeof check[0]?.result !== "string") throw Error("BASELINE_PERMISSIONS_FAILED");
    await client.query("COMMIT"); transaction=false;
    process.stdout.write(`PASS open_vote schema applied=${applied} skipped=${skipped}\n`);
  } catch(err) {
    if(transaction)await client.query("ROLLBACK").catch(()=>undefined);
    throw err;
  } finally {await client.end();}
}
main().catch(error=> {
  process.stderr.write((error instanceof Error ? error.message.split("\n")[0] : "MIGRATION_FAILED")+"\n");
  process.exitCode=1;
});
