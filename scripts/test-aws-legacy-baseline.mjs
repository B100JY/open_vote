// 독립 모아이투표 최종 DB 구조 합성 시험(원본 Supabase·AWS DB 접속 금지).
// 로컬 임시 PostgreSQL 17에서만 실행; DB_DIR/PASSWORD/DATABASE_URL 등 운영 환경변수를 읽지 않음.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { Client } from "pg";
import { importLegacyIdentities, validateLegacyIdentitySnapshot } from "../src/lib/aws/legacy-identity-import.ts";
import { canCreateAwsMemberSession } from "../src/lib/aws/authorization.ts";
import { readAwsMemberByAuthId, readAwsCredits, readAwsHomeElections, readAwsElectionStats } from "../src/lib/aws/read-model.ts";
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
  sql(await read("drizzle/aws/0001_condemned_doomsday.sql"));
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

  // 기존 auth.users UUID와 Google sub를 독립 DB에 안전하게 1:1 보존한다.
  const memberOne = "22222222-2222-4222-8222-222222222222";
  const memberTwo = "33333333-3333-4333-8333-333333333333";
  const fixture = {
    format: "open-vote-auth-identity-v1",
    members: [
      {
        auth_user_id: memberOne, email: "GOOGLE@EXAMPLE.INVALID",
        display_name: "구글 회원", role: "creator", email_verified: true,
        origin_app: "open_vote", google_sub: "123456789012345678901",
      },
      {
        auth_user_id: memberTwo, email: "legacy@example.invalid",
        display_name: "구형 회원", role: "suspended", email_verified: false,
        origin_app: "open_vote", google_sub: null,
      },
    ],
  };
  assert.throws(() => validateLegacyIdentitySnapshot({
    ...fixture,
    members: [{ ...fixture.members[0], origin_app: "nozolink" }],
  }), /FOREIGN_AUTH_APP/);
  assert.throws(() => validateLegacyIdentitySnapshot({
    ...fixture,
    members: [{ ...fixture.members[0], email_verified: false }],
  }), /UNVERIFIED_GOOGLE_IDENTITY/);
  assert.throws(() => validateLegacyIdentitySnapshot({
    ...fixture,
    members: [fixture.members[0], { ...fixture.members[1], google_sub: fixture.members[0].google_sub }],
  }), /UNVERIFIED_GOOGLE_IDENTITY|DUPLICATE_GOOGLE_SUB/);
  const normalized = validateLegacyIdentitySnapshot(fixture);
  assert.equal(normalized.members[0].email, "google@example.invalid");
  const authClient = new Client({
    host: "127.0.0.1", port: Number(port), user: "postgres", database: "postgres",
  });
  await authClient.connect();
  try {
    assert.deepEqual(await importLegacyIdentities(authClient, normalized),
      { users: 2, googleLinked: 1, requiresSeparateVerification: 1 });
    assert.deepEqual(await importLegacyIdentities(authClient, normalized),
      { users: 2, googleLinked: 1, requiresSeparateVerification: 1 });
    assert.equal(qn(`SELECT count(*) FROM vote_auth.account WHERE provider_id='google'`),1);
    assert.equal(qn(`SELECT count(*) FROM vote_auth."user" WHERE id IN ('${memberOne}','${memberTwo}')`),2);
    assert.equal(sql(`SELECT user_id FROM vote_auth.account WHERE account_id='123456789012345678901'`),memberOne);
    // 구글 provider+sub가 이미 연결되었으면 다른 회원에게 중복 저장 불가.
    assert.throws(() => sql(`INSERT INTO vote_auth.account(
      id,account_id,provider_id,user_id)
      VALUES (gen_random_uuid(),'123456789012345678901','google','${memberTwo}')`));
    await assert.rejects(importLegacyIdentities(authClient, validateLegacyIdentitySnapshot({
      ...fixture,
      members: [{ ...fixture.members[0], google_sub: "999999999999999999999" }],
    })), /EXISTING_AUTH_ACCOUNT_CONFLICT/);
    await assert.rejects(importLegacyIdentities(authClient, validateLegacyIdentitySnapshot({
      ...fixture, members: [{ ...fixture.members[0], email: "different@example.invalid" }],
    })), /AUTH_USER_OWNERSHIP_CONFLICT/);
    assert.equal(qn(`SELECT count(*) FROM vote_auth.account WHERE provider_id='google'`),1);

    // Postgres 읽기 모델과 세션 권한: 기존 DTO의 UUID/타입을 유지하며 정지·미인증은 차단.
    sql(`INSERT INTO app_open_vote.members(auth_user_id,email,display_name,role,email_verified)
      VALUES ('${memberOne}','google@example.invalid','구글 회원','creator',true),
             ('${memberTwo}','legacy@example.invalid','구형 회원','suspended',false);`);
    assert.equal(await canCreateAwsMemberSession(authClient,memberOne),true);
    assert.equal(await canCreateAwsMemberSession(authClient,memberTwo),false);
    assert.equal(await canCreateAwsMemberSession(authClient,"invalid-uuid"),false);
    assert.equal((await readAwsMemberByAuthId(authClient,memberOne))?.email,"google@example.invalid");
    assert.equal((await readAwsMemberByAuthId(authClient,memberOne))?.role,"creator");
    const memberData = await readAwsMemberByAuthId(authClient,memberOne);
    assert.match(memberData.created_at,/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/);
    assert.equal(await readAwsMemberByAuthId(authClient,"44444444-4444-4444-8444-444444444444"),null);

    sql(`UPDATE app_open_vote.members SET role='suspended' WHERE auth_user_id='${memberOne}';`);
    assert.equal(await canCreateAwsMemberSession(authClient,memberOne),false);
    sql(`UPDATE app_open_vote.members SET role='creator' WHERE auth_user_id='${memberOne}';`);
    const publicRows=await readAwsHomeElections(authClient,Date.now());
    assert.ok(publicRows.some(x=>x.id===electionId && x.status==="closed"));
    assert.ok(publicRows.some(x=>x.id===auditElectionId && x.status==="closed"));
    assert.ok(publicRows.every(x=>typeof x.id==="string" && typeof x.name==="string"));
    const tally=await readAwsElectionStats(authClient,electionId);
    assert.equal(tally.ballots.total,1);
    const credits=await readAwsCredits(authClient,user);
    assert.equal(credits.balance,996);
    assert.ok(Array.isArray(credits.transactions));
    console.log("PASS AWS SQL read DTO / public summary visibility / credits / denied member sessions");

    // Better Auth가 자체 서명한 쿠키만 DB 세션으로 인식하는지 실제 라이브러리로 검사.
    const { betterAuth } = await import("better-auth");
    const { drizzleAdapter } = await import("@better-auth/drizzle-adapter");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { serializeSignedCookie } = await import("better-call");
    const authSchema = await import("../src/lib/aws/auth-schema.ts");
    const pool = new (await import("pg")).Pool({
      host: "127.0.0.1", port: Number(port), user: "postgres", database: "postgres",
    });
    try {
      const secret = "synthetic-local-only-session-secret-32-chars";
      const authInstance = betterAuth({
        baseURL: "http://127.0.0.1:3100",
        secret,
        database: drizzleAdapter(drizzle(pool, { schema: authSchema }), {
          provider: "pg", schemaName: "vote_auth", schema: authSchema,
        }),
        advanced: { database: { generateId: "uuid" } },
        emailAndPassword: { enabled: false },
        socialProviders: {
          google: { clientId: "test-only", clientSecret: "test-only", disableSignUp: true },
        },
      });
      const token = "synthetic-opaque-session-token-01";
      sql(`INSERT INTO vote_auth.session(id,user_id,token,expires_at)
        VALUES(gen_random_uuid(),'${memberOne}','${token}',now()+interval '1 hour');`);
      const signedCookie = await serializeSignedCookie("better-auth.session_token",token,secret,{
        httpOnly: true, path: "/",
      });
      const cookieValue = signedCookie.split(";")[0];
      const valid = await authInstance.api.getSession({
        headers: new Headers({cookie: cookieValue}),
      });
      assert.equal(valid?.user.id,memberOne);
      assert.equal(valid?.session.userId,memberOne);
      const missing = await authInstance.api.getSession({
        headers: new Headers({"authorization": "Bearer synthetic-invalid"}),
      });
      assert.equal(missing,null);
      const tampered = await authInstance.api.getSession({
        headers: new Headers({cookie: cookieValue+"corrupted"}),
      });
      assert.equal(tampered,null);
      sql(`DELETE FROM vote_auth.session WHERE token='${token}';`);
      const revoked = await authInstance.api.getSession({
        headers: new Headers({cookie: cookieValue}),
      });
      assert.equal(revoked,null);
      console.log("PASS Better Auth signed cookie / session DB lookup / tamper / bearer rejection / revoked session");
    } finally {
      await pool.end();
    }
  } finally {
    await authClient.end();
  }
  console.log("PASS legacy UUID/google-sub import / duplicate guard / idempotency / rollback / unlinked account review");



} finally {
  if (started) {
    try { execFileSync(exe("pg_ctl"), ["-D", join(dir,"data"), "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); }
    catch { console.warn("Temporary PostgreSQL stop failed; check test process"); }
  }
  await rm(dir, { recursive:true, force:true });
}
