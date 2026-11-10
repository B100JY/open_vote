// 합성 PostgreSQL에서만 실행. DATABASE_URL 같은 운영 설정은 절대 사용하지 않는다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.PG_TEST_BIN ?? "C:/Program Files/PostgreSQL/17/bin";
const exe = (name) => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
const root = await mkdtemp(join(tmpdir(), "moai-aws-auth-"));
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const p = String(server.address().port);
    server.close(() => resolve(p));
  });
});
const connArgs = ["-X", "-h", "127.0.0.1", "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"];
const sql = (query) => execFileSync(exe("psql"), connArgs, {
  input: query,
  encoding: "utf8",
  stdio: ["pipe", "pipe", "pipe"],
}).trim();

let started = false;
try {
  execFileSync(exe("initdb"), ["-D", join(root, "data"), "-U", "postgres", "--auth=trust", "--encoding=UTF8", "--locale=C"], { stdio: "pipe" });
  execFileSync(exe("pg_ctl"), ["-D", join(root, "data"), "-l", join(root, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1`, "-w", "start"], { stdio: "ignore" });
  started = true;

  sql("CREATE ROLE open_vote_app NOLOGIN; CREATE ROLE open_vote_migrate NOLOGIN;");
  const ddl = await readFile("drizzle/aws/0000_jazzy_lorna_dane.sql", "utf8");
  assert.match(ddl, /^CREATE SCHEMA IF NOT EXISTS "vote_auth";/);
  sql(ddl);
  sql(await readFile("drizzle/aws/0001_condemned_doomsday.sql", "utf8"));
  sql(await readFile("drizzle/aws/runtime-grants.sql", "utf8"));

  const inventory = JSON.parse(sql(`select json_agg(tablename order by tablename)
    from pg_tables where schemaname='vote_auth';`));
  assert.deepEqual(inventory, ["account", "session", "user", "verification"]);

  const ownerId = "11111111-1111-4111-8111-111111111111";
  const now = new Date();
  const future = new Date(now.getTime() + 3600000).toISOString();
  // 운영 회원의 UUID 값을 동일한 user.id로 사용할 수 있는지 합성 검증.
  sql(`insert into vote_auth."user"(id,name,email) values('${ownerId}','시험 회원','local-example.invalid');
    insert into vote_auth.account(id,account_id,provider_id,user_id)
      values(gen_random_uuid(),'google-fixture','google','${ownerId}');
    insert into vote_auth.session(id,expires_at,token,user_id)
      values(gen_random_uuid(),'${future}','synthetic-session','${ownerId}');`);
  assert.equal(sql(`select user_id from vote_auth.account where provider_id='google';`), ownerId);
  assert.equal(sql(`select user_id from vote_auth.session where token='synthetic-session';`), ownerId);

  // 앱 계정은 읽기·쓰기 권한만; DDL은 거부되어야 한다.
  assert.equal(sql(`select has_table_privilege('open_vote_app','vote_auth.user','SELECT');`), "t");
  assert.equal(sql(`select has_schema_privilege('open_vote_app','vote_auth','CREATE');`), "f");
  assert.equal(sql(`select count(*) from information_schema.role_table_grants
    where table_schema='vote_auth' and table_name='user' and grantee='PUBLIC';`), "0");
  assert.throws(() => sql(`set role open_vote_app; create table vote_auth.illegal(id integer);`));
  assert.throws(() => sql(`insert into vote_auth.session(id,expires_at,token,user_id)
      values(gen_random_uuid(),now(),'bad-fk','00000000-0000-4000-8000-000000000000');`));

  console.log("PASS isolated PG auth schema / preserved UUID / FK / DML-only permissions");
} finally {
  if (started) {
    try { execFileSync(exe("pg_ctl"), ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); }
    catch { console.warn("Temporary DB stop failed; inspect local test process."); }
  }
  await rm(root, { recursive: true, force: true });
}
