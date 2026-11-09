// 독립 모아이투표 최종 DB 구조 합성 시험(원본 Supabase·AWS DB 접속 금지).
// 로컬 임시 PostgreSQL 17에서만 실행; DB_DIR/PASSWORD/DATABASE_URL 등 운영 환경변수를 읽지 않음.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const exe = (name) => join(process.env.PG_TEST_BIN ?? "C:/Program Files/PostgreSQL/17/bin",
  name + (process.platform === "win32" ? ".exe" : ""));
const dir = await mkdtemp(join(tmpdir(), "moai-independent-schema-"));
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const value = String(server.address().port);
    server.close(() => resolve(value));
  });
});
const args = ["-X", "-h", "127.0.0.1", "-p", port, "-U", "postgres",
  "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"];
const sql = (q) => execFileSync(exe("psql"), args, {
  input: q, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024,
}).trim();
const qn = (n) => Number(sql(n));
const appSql = (q) => sql("SET ROLE open_vote_app;\n" + q);
const read = (path) => readFile(path, "utf8");
const files = ["00_bootstrap.sql", "01_tables.sql", "02_constraints.sql", "03_indexes.sql",
  ...Array.from({ length: 9 }, (_, i) => `04_functions_${String(i + 1).padStart(2,"0")}.sql`),
  "04_functions_security.sql", "05_triggers.sql", "06_runtime_privileges.sql",
  "07_operational_defaults.sql"];
const manifest=JSON.parse(await read("db/aws-baseline/manifest.json"));
assert.deepEqual(Object.keys(manifest.sql_sha256).sort(),files.slice().sort());
for(const file of files) {
  const bytes=await read("db/aws-baseline/"+file);
  assert.equal(createHash("sha256").update(bytes.replaceAll("\r\n","\n"),"utf8").digest("hex"),manifest.sql_sha256[file],
    `baseline SQL 변경됨: ${file}; 검토 후 manifest 갱신 필요`);
}
let started = false;
try {
  execFileSync(exe("initdb"), ["-D", join(dir,"data"), "-U", "postgres",
    "--auth=trust", "--encoding=UTF8", "--locale=C"], { stdio: "pipe" });
  execFileSync(exe("pg_ctl"), ["-D", join(dir,"data"), "-l", join(dir,"postgres.log"),
    "-o", `-p ${port} -h 127.0.0.1`, "-w", "start"], { stdio: "ignore" });
  started = true;
  sql("CREATE ROLE open_vote_app NOLOGIN; CREATE ROLE open_vote_migrate NOLOGIN;");
  sql(await read("drizzle/aws/0000_jazzy_lorna_dane.sql"));
  sql(await read("drizzle/aws/runtime-grants.sql"));
  for(const file of files) {
    try {
      sql(await read(join("db", "aws-baseline", file)));
      console.log("PASS",file);
    } catch (error) {
      console.error("FAIL",file,String(error.stderr??error.message).slice(0,2000));
      throw error;
    }
  }
  const actual = JSON.parse(sql(`select json_build_object(
    'tables',(select count(*) from pg_class where relnamespace='app_open_vote'::regnamespace and relkind='r'),
    'functions',(select count(*) from pg_proc where pronamespace='app_open_vote'::regnamespace),
    'triggers',(select count(*) from pg_trigger t where t.tgrelid in
      (select oid from pg_class where relnamespace='app_open_vote'::regnamespace)
      and not t.tgisinternal),
    'indexes',(select count(*) from pg_class where relnamespace='app_open_vote'::regnamespace and relkind='i'),
    'fk',(select count(*) from pg_constraint where connamespace='app_open_vote'::regnamespace and contype='f'),
    'auth_fk',(select count(*) from pg_constraint where connamespace='app_open_vote'::regnamespace
      and contype='f' and confrelid='vote_auth.user'::regclass)
  )`));
  assert.deepEqual(actual,{tables:29,functions:68,triggers:15,indexes:78,fk:29,auth_fk:12});
  assert.equal(qn(`select count(*) from app_open_vote.permission_baseline_violations()`),0);
  assert.equal(sql("select app_open_vote.assert_permission_baseline();"),"ok: open_vote independent DB permission baseline");
  // private DB의 runtime 역할만 DML. 클라이언트로 접근 금지, DDL 차단.
  assert.equal(sql(`select has_table_privilege('open_vote_app','app_open_vote.elections','INSERT')`),"t");
  assert.equal(sql(`select has_schema_privilege('open_vote_app','app_open_vote','CREATE')`),"f");
  assert.equal(sql(`select has_function_privilege('open_vote_app','app_open_vote.audit_cast(uuid,jsonb,text,text,text,text,uuid)','EXECUTE')`),"t");
  assert.throws(() => sql("SET ROLE open_vote_app; CREATE TABLE app_open_vote.unauthorized(id integer);"));
  assert.equal(qn(`select count(*) from app_open_vote.ballots`),0);
  // 기존 UUID를 인증 테이블에 그대로 넣어 원장/회원 FK를 연결할 수 있는지 확인.
  const user="11111111-1111-4111-8111-111111111111";
  sql(`INSERT INTO vote_auth."user"(id,name,email,email_verified)
     VALUES ('${user}','합성 회원','sample@example.invalid',true);
    INSERT INTO app_open_vote.members(auth_user_id,email,display_name,role)
     VALUES ('${user}','sample@example.invalid','테스트','creator');
    INSERT INTO app_open_vote.credit_accounts(user_id,balance) VALUES ('${user}',1000);`);
  const identity=sql(`select m.auth_user_id from app_open_vote.members m
    join vote_auth."user" u on u.id=m.auth_user_id`);
  assert.equal(identity,user);
  assert.throws(()=>sql(`insert into app_open_vote.credit_accounts(user_id,balance)
    values ('00000000-0000-4000-8000-000000000000',50)`));
  console.log("PASS exact object counts / auth foreign keys / role guards / synthetic UUID continuity");

  // 최종 운영 스키마의 함수·트리거를 사용하여 선거 생성→문자링크 1회 기표→종료/집계 검증.
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.now() + 3_600_000).toISOString();
  const candidates = JSON.stringify([{ id: "a", name: "찬성" }, { id: "b", name: "반대" }]);
  const voters = JSON.stringify([{ phone: "01000000001", name: "합성 유권자A" },
    { phone: "01000000002", name: "합성 유권자B" }]);
  const created = JSON.parse(appSql(`SELECT app_open_vote.create_billed_election(
     '${user}', '합성 투표', '임시 DB 시험', '${candidates}'::jsonb, '${voters}'::jsonb,
     0, '${startedAt}'::timestamptz, '${endsAt}'::timestamptz,
     'single', 1, 1, true);`));
  assert.equal(created.success, true, JSON.stringify(created));
  const electionId = created.election_id;
  assert.ok(electionId);
  appSql(`UPDATE app_open_vote.elections SET status='active' WHERE id='${electionId}';`);
  const syntheticLink = "synthetic-local-voter-token";
  appSql(`UPDATE app_open_vote.voter_registry SET token_hash=encode(extensions.digest('${syntheticLink}', 'sha256'),'hex')
    WHERE id=(SELECT id FROM app_open_vote.voter_registry WHERE election_id='${electionId}' ORDER BY id LIMIT 1);`);
  const cast = () => JSON.parse(appSql(`SELECT app_open_vote.cast_link_ballot(
    '${syntheticLink}', '{"choices":["a"]}'::jsonb, repeat('a',64));`));
  assert.equal(cast().success, true);
  assert.equal(cast().error, "already_voted");
  assert.equal(qn(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${electionId}'`),1);
  assert.equal(qn(`SELECT count(*) FROM app_open_vote.voter_registry WHERE election_id='${electionId}' AND has_voted`),1);
  assert.throws(()=>appSql(`UPDATE app_open_vote.voter_registry SET token_hash='changed'
    WHERE election_id='${electionId}' AND has_voted`));
  appSql(`UPDATE app_open_vote.elections SET status='closed' WHERE id='${electionId}';`);
  const results=JSON.parse(appSql(`SELECT app_open_vote.get_election_results('${electionId}');`));
  assert.equal(results.success,true,JSON.stringify(results));
  assert.equal(qn(`SELECT balance FROM app_open_vote.credit_accounts WHERE user_id='${user}'`),1000);
  console.log("PASS production SQL synthetic election create / one-person-one-vote / close / results / zero-cost balance");

  // 서명 검증은 기존 별도 audit-db/JS 검증 시험이 담당. 여기서는 최종 운영 SQL 감사 체인·과금 검증.
  const pair = (await import("node:crypto")).generateKeyPairSync("ec",{ namedCurve:"prime256v1" });
  const publicKey = pair.publicKey.export({format:"jwk"});
  const auditArgs = JSON.stringify({
    p_creator:user,
    p_name:"합성 감사 선거",
    p_description:"최종 운영 SQL 검증",
    p_candidates:[{id:"a",name:"찬성"},{id:"b",name:"반대"}],
    p_voters:[{phone:"01000000003"},{phone:"01000000004"}],
    p_unit_price:2,
    p_starts_at:startedAt,
    p_ends_at:endsAt,
    p_ballot_type:"single",
    p_min_choices:1,
    p_max_choices:1,
    p_allow_blank:false,
  });
  const audited = JSON.parse(appSql(`SELECT app_open_vote.audit_create_billed(
    '${auditArgs}'::jsonb, '${JSON.stringify(publicKey)}'::jsonb, 'local-synthetic-key', false)`));
  assert.equal(audited.success,true,JSON.stringify(audited));
  const auditElectionId=audited.election_id;
  assert.equal(qn(`SELECT balance FROM app_open_vote.credit_accounts WHERE user_id='${user}'`),996);
  appSql(`UPDATE app_open_vote.elections SET status='active' WHERE id='${auditElectionId}'`);
  const auditRegistryId=sql(`SELECT id FROM app_open_vote.voter_registry
    WHERE election_id='${auditElectionId}' ORDER BY id LIMIT 1`);
  const manifestHash=sql(`SELECT manifest_hash FROM app_open_vote.audit_elections WHERE election_id='${auditElectionId}'`);
  const auditCast=()=>JSON.parse(appSql(`SELECT app_open_vote.audit_cast(
    '${auditRegistryId}', '{"choices":["a"]}'::jsonb, repeat('b',64),
    repeat('c',64), '${manifestHash}')`));
  const receipt=auditCast();
  assert.equal(receipt.success,true,JSON.stringify(receipt));
  assert.equal(auditCast().error,"public_event_exists");
  assert.equal(qn(`SELECT count(*) FROM app_open_vote.audit_events WHERE election_id='${auditElectionId}'`),1);
  appSql(`UPDATE app_open_vote.elections SET status='closed' WHERE id='${auditElectionId}'`);
  assert.equal(qn(`SELECT count(*) FROM app_open_vote.audit_events WHERE election_id='${auditElectionId}'`),2);
  assert.equal(qn(`SELECT count(*) FROM app_open_vote.audit_elections WHERE election_id='${auditElectionId}' AND final_event IS NOT NULL`),1);
  assert.throws(()=>appSql(`DELETE FROM app_open_vote.ballots WHERE election_id='${auditElectionId}'`));
  console.log("PASS production SQL paid audited election / atomic debit / commitment / immutable finalization");


} finally {
  if (started) {
    try { execFileSync(exe("pg_ctl"), ["-D", join(dir,"data"), "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); }
    catch { console.warn("Temporary PostgreSQL stop failed; check test process"); }
  }
  await rm(dir, { recursive:true, force:true });
}
