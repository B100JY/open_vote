// AWS independent election API end-to-end test: local disposable PostgreSQL 17 and local Next dev.
// Never connects to Supabase, AWS, SMS provider or real OAuth.
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, createHmac } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeSignedCookie } from "better-call";
import pg from "pg";
import { processOneSmsJob } from "./aws-sms-worker.mjs";
import { processOneEmailJob } from "./aws-email-worker.mjs";

const root = await mkdtemp(join(tmpdir(), "moai-aws-routes-"));
const bin = process.env.PG_TEST_BIN ?? "C:/Program Files/PostgreSQL/17/bin";
const exe = (name) => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
const uuidCreator = "11111111-1111-4111-8111-111111111111";
const uuidOther = "22222222-2222-4222-8222-222222222222";
const memberCreator = "33333333-3333-4333-8333-333333333333";
const memberOther = "44444444-4444-4444-8444-444444444444";
const secret = "local-synthetic-aws-election-session-only-secret";
const port = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const value = server.address().port;
    server.close(() => resolve(value));
  });
});
const [pgPort, appPort] = await Promise.all([port(), port()]);
const args = ["-X", "-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres",
  "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"];
function sql(query) {
  return execFileSync(exe("psql"),args,{
    input: query, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 16*1024*1024,
  }).trim();
}
async function initDb() {
  execFileSync(exe("initdb"),["-D",join(root,"db"),"-U","postgres",
    "--auth=trust","--encoding=UTF8","--locale=C"],{stdio:"pipe"});
  execFileSync(exe("pg_ctl"),["-D",join(root,"db"),"-l",join(root,"postgres.log"),
    "-o",`-p ${pgPort} -h 127.0.0.1`,"-w","start"],{stdio:"ignore"});
  sql("CREATE ROLE open_vote_app NOLOGIN; CREATE ROLE open_vote_migrate NOLOGIN;");
  for(const file of [
    "drizzle/aws/0000_jazzy_lorna_dane.sql","drizzle/aws/0001_condemned_doomsday.sql",
    "drizzle/aws/runtime-grants.sql",
    ...["00_bootstrap.sql","01_tables.sql","02_constraints.sql","03_indexes.sql",
      ...Array.from({length:9},(_,i)=>`04_functions_${String(i+1).padStart(2,"0")}.sql`),
      "04_functions_security.sql","05_triggers.sql","06_runtime_privileges.sql",
      "07_operational_defaults.sql"].map(x=>"db/aws-baseline/"+x),
  ]) sql(await readFile(file,"utf8"));
  // 후속 독립 모아이투표 DB migration은 공유 Supabase에 적용하지 않는다.
  const creditMigration=await readFile("db/aws-incremental/20261113_admin_credit_requests.sql","utf8");
  sql(creditMigration);
  sql(creditMigration); // 재적용 멱등성
  const outboxSql=await readFile("db/aws-incremental/20261113_sms_outbox.sql","utf8");
  sql(outboxSql);sql(outboxSql);
  const emailSql=await readFile("db/aws-incremental/20261113_email_voter_ses.sql","utf8");
  sql(emailSql);sql(emailSql);
  const purgeSql=await readFile("db/aws-incremental/20261113_outbox_retention_purge.sql","utf8");
  sql(purgeSql);sql(purgeSql);
  assert.equal(sql("SET ROLE open_vote_app; SELECT count(*) FROM app_open_vote.admin_credit_requests;"),"0");
  assert.equal(sql("SELECT has_table_privilege('open_vote_app','app_open_vote.admin_credit_requests','INSERT');"),"t");
  assert.equal(sql("SELECT has_table_privilege('open_vote_app','app_open_vote.admin_credit_requests','UPDATE');"),"f");
  assert.equal(sql("SELECT has_table_privilege('open_vote_app','app_open_vote.admin_credit_requests','DELETE');"),"f");

  const people = [
    [uuidCreator, memberCreator, "one@example.invalid","creator","google-sub-fixture-001", "local-opaque-session-001"],
    [uuidOther, memberOther, "two@example.invalid","creator","google-sub-fixture-002", "local-opaque-session-002"],
  ];
  for(const [id,mid,email,role,sub,token] of people){
    sql(`INSERT INTO vote_auth."user"(id,name,email,email_verified)
         VALUES ('${id}','합성 회원','${email}',true);
       INSERT INTO vote_auth.account(id,account_id,provider_id,user_id)
         VALUES (gen_random_uuid(),'${sub}','google','${id}');
       INSERT INTO app_open_vote.members(id,auth_user_id,email,display_name,role,email_verified)
         VALUES ('${mid}','${id}','${email}','합성 회원','${role}',true);
       INSERT INTO vote_auth.session(id,user_id,token,expires_at)
         VALUES (gen_random_uuid(),'${id}','${token}', now()+interval '4 hours');
       INSERT INTO app_open_vote.credit_accounts(user_id,balance)
         VALUES ('${id}',1000);`);
  }
}
let dbStarted = false, next;
let output = "";
const capture = (stream) => stream?.on("data",(chunk)=>{
  output=(output+chunk.toString("utf8")).slice(-5000);
});
try {
  await initDb();
  dbStarted=true;
  const env=Object.fromEntries(
    Object.entries(process.env).filter(([k])=>
      /^(PATH|Path|SYSTEMROOT|SystemRoot|TEMP|TMP|COMSPEC|ComSpec|USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH)$/i.test(k)),
  );
  const ephemeralAuditKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ format: "jwk" });
  Object.assign(env,{
    NODE_ENV:"development",NEXT_TELEMETRY_DISABLED:"1",
    VOTE_AWS_AUTH_PREVIEW:"true",VOTE_AWS_DATA_PREVIEW:"true",
    VOTE_DB_SSL_VERIFY:"false",
    DATABASE_URL:`postgres://postgres@127.0.0.1:${pgPort}/postgres`,
    BETTER_AUTH_URL:`http://127.0.0.1:${appPort}`,
    BETTER_AUTH_SECRET:secret,
    MOAI_AUDIT_PRIVATE_JWK:JSON.stringify(ephemeralAuditKey),
    OPENVOTE_CODE_PEPPER:"local-only-voter-view-pepper-1234567890",
    VOTE_AWS_SMS_QUEUE_ENABLED:"true",
    VOTE_AWS_SMS_OUTBOX_KEY:"ab".repeat(32),
    VOTE_AWS_EMAIL_QUEUE_ENABLED:"true",
    VOTE_AWS_EMAIL_OUTBOX_KEY:"ce".repeat(32),
    MOAI_OTP_TEMPLATE:"synthetic-otp-only",
    GOOGLE_OAUTH_CLIENT_ID:"local-only-google-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET:"local-only-google-client-secret",
  });
  next=spawn(process.execPath,["node_modules/next/dist/bin/next","dev","--hostname","127.0.0.1","--port",String(appPort)],{
    cwd:process.cwd(), env, stdio:["ignore","pipe","pipe"],windowsHide:true,
  });
  capture(next.stdout);capture(next.stderr);
  const origin=`http://127.0.0.1:${appPort}`;
  async function request(path, opts={}) {
    const response=await fetch(origin+path,{signal:AbortSignal.timeout(12000),...opts});
    const raw=await response.text();
    let body;try {body=JSON.parse(raw);}catch {body={raw:raw.slice(0,120)};}
    return {status:response.status,body,setCookie:response.headers.get("set-cookie")};
  }
  let ready=false;
  for(let i=0;i<80;i++){
    if(next.exitCode!==null)break;
    try{
      const {status,body}=await request("/api/auth/provider");
      if(status===200&&body.mode==="aws"){ready=true;break;}
    }catch{}
    await new Promise(r=>setTimeout(r,500));
  }
  assert.ok(ready, "local Next server unavailable: "+output.slice(-1800));
  const cookie=async (token)=> (await serializeSignedCookie(
    "better-auth.session_token",token,secret,{httpOnly:true,path:"/"}
  )).split(";")[0];
  const blockedLegacy=await request("/api/auth/login", { method:"POST",
    headers:{"Content-Type":"application/json"}, body:JSON.stringify({}) });
  assert.equal(blockedLegacy.status,503,JSON.stringify(blockedLegacy.body));
  assert.equal(blockedLegacy.body.error,"aws_route_not_migrated");
  const blockedApi=await request("/api/v1/wallet");
  assert.equal(blockedApi.status,503,JSON.stringify(blockedApi.body));
  const creatorCookie=await cookie("local-opaque-session-001");
  const otherCookie=await cookie("local-opaque-session-002");
  const hdr=(cookieValue, mutation=false)=>({
    ...(cookieValue?{Cookie:cookieValue}:{}),
    ...(mutation?{Origin:origin,"Content-Type":"application/json"}:{}),
  });
  const now=Date.now();
  const createBody={
    name:"합성 테스트 선거",description:"비공개 시험",
    candidates:[{id:"a",name:"찬성"},{id:"b",name:"반대"}],
    voters:[{phone:"01012340001",name:"가상 A"},{phone:"01012340002",name:"가상 B"}],
    startsAt:new Date(now-5000).toISOString(),
    endsAt:new Date(now+3600_000).toISOString(),
    contentRestricted:true,enableAudit:false,descriptionPublic:false,
  };
  const create=()=>request("/api/elections",{method:"POST",headers:hdr(creatorCookie,true),
    body:JSON.stringify(createBody)});
  let r=await request("/api/elections",{method:"POST",headers:hdr(undefined,true),body:JSON.stringify(createBody)});
  assert.equal(r.status,401,JSON.stringify(r.body));
  r=await request("/api/elections",{method:"POST",headers:{
    ...hdr(creatorCookie,true),Origin:"https://unrelated.example"},body:JSON.stringify(createBody)});
  assert.equal(r.status,403,JSON.stringify(r.body));
  const created=await create();
  assert.equal(created.status,200,JSON.stringify(created.body));
  assert.equal(created.body.voters.length,2);
  assert.equal(created.body.billing.cost,0);
  const eid=created.body.election.id;
  assert.match(eid,/^[0-9a-f-]{36}$/i);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.elections WHERE id='${eid}'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_logs WHERE election_id='${eid}' AND event_type='voter_registry_created'`),"1");
  const owned=await request("/api/elections?scope=mine",{headers:hdr(creatorCookie)});
  assert.equal(owned.status,200,JSON.stringify(owned.body));
  assert.ok(owned.body.elections.some(e=>e.id===eid));
  const notOwned=await request("/api/elections?scope=mine",{headers:hdr(otherCookie)});
  assert.equal(notOwned.status,200);
  assert.ok(!notOwned.body.elections.some(e=>e.id===eid));
  // 새 선거는 준비중(draft)이므로 소유자가 직접 시작한 뒤에만 공개 목록에 등장한다.
  const activated=await request(`/api/elections/${eid}`,{method:"PATCH",
    headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
  assert.equal(activated.status,200,JSON.stringify(activated.body));
  const publicList=await request("/api/elections?visibility=public");
  assert.equal(publicList.status,200,JSON.stringify(publicList.body));
  assert.ok(publicList.body.elections.some(e=>e.id===eid && e.restricted === true &&
    !("description" in e) && !("candidates" in e)));
  const privateDetail=await request(`/api/elections/${eid}`);
  assert.equal(privateDetail.status,200,JSON.stringify(privateDetail.body));
  assert.equal(privateDetail.body.restricted,true);
  assert.ok(!("candidates" in privateDetail.body.election));
  const ownerDetail=await request(`/api/elections/${eid}`,{headers:hdr(creatorCookie)});
  assert.equal(ownerDetail.status,200,JSON.stringify(ownerDetail.body));
  assert.equal(ownerDetail.body.election.id,eid);
  assert.equal(ownerDetail.body.voter_count,2);
  assert.equal(ownerDetail.body.cast_count,0);
  assert.equal(ownerDetail.body.can_verify,true);
  const allDenied=await request("/api/elections?scope=all",{headers:hdr(creatorCookie)});
  assert.equal(allDenied.status,403,JSON.stringify(allDenied.body));
  const anonymousRoster=await request(`/api/elections/${eid}/participants`);
  assert.equal(anonymousRoster.status,401,JSON.stringify(anonymousRoster.body));

  const noOwner=await request(`/api/elections/${eid}/participants`,{headers:hdr(otherCookie)});
  assert.equal(noOwner.status,403,JSON.stringify(noOwner.body));
  const roster=await request(`/api/elections/${eid}/participants`,{headers:hdr(creatorCookie)});
  assert.equal(roster.status,200,JSON.stringify(roster.body));
  assert.equal(roster.body.voters.length,2);
  assert.ok(roster.body.voters.every(v=>!("token_hash" in v) && !("code_hash" in v)));
  // AWS 기표 경로: 토큰/코드만 아는 익명 유권자, 쿠키 열람, 비밀투표, 개표 잠금을 검증한다.
  const voterIds=sql(`SELECT id::text FROM app_open_vote.voter_registry
    WHERE election_id='${eid}' ORDER BY id ASC`).split("\n").map(x=>x.trim());
  assert.equal(voterIds.length,2);
  const linkToken="local-only-synthetic-voter-token-one";
  const testCode="ABC234";
  const linkHash=createHash("sha256").update(linkToken).digest("hex");
  const codeHash=createHmac("sha256",env.OPENVOTE_CODE_PEPPER).update(testCode).digest("hex");
  sql(`UPDATE app_open_vote.voter_registry SET token_hash='${linkHash}'
    WHERE id='${voterIds[0]}';
    UPDATE app_open_vote.voter_registry SET code_hash='${codeHash}'
    WHERE id='${voterIds[1]}';`);
  const initialTimes=sql(`SELECT string_agg(id::text||'|'||created_at::text||'|'||updated_at::text, ';'
    ORDER BY id) FROM app_open_vote.voter_registry WHERE election_id='${eid}'`);
  const viewDenied=await request(`/api/elections/${eid}/results`);
  assert.equal(viewDenied.status,403,JSON.stringify(viewDenied.body));
  const ownerPending=await request(`/api/elections/${eid}/results`,{headers:hdr(creatorCookie)});
  assert.equal(ownerPending.status,200,JSON.stringify(ownerPending.body));
  assert.equal(ownerPending.body.results,null);
  const ownerLedgerPending=await request(`/api/elections/${eid}/ledger`,{headers:hdr(creatorCookie)});
  assert.equal(ownerLedgerPending.status,200,JSON.stringify(ownerLedgerPending.body));
  assert.equal(ownerLedgerPending.body.ledger,null);
  const linkStatus=await request(`/api/vote/link?token=${encodeURIComponent(linkToken)}`);
  assert.equal(linkStatus.status,200,JSON.stringify(linkStatus.body));
  assert.equal(linkStatus.body.election.id,eid);
  assert.ok(!("voter_name" in linkStatus.body) && !("phone" in linkStatus.body));
  const privateView=linkStatus.setCookie?.split(";")[0];
  assert.ok(privateView,"temporary viewer cookie missing");
  const viewPending=await request(`/api/elections/${eid}/ledger`,{headers:hdr(privateView)});
  assert.equal(viewPending.status,200);
  assert.equal(viewPending.body.ledger,null);

  const receiptA="a".repeat(64);
  const receiptB="b".repeat(64);
  const linkVote=()=>request("/api/vote/link",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:linkToken,selection:{choices:["a"]},receiptHash:receiptA})});
  let vote=await linkVote();
  assert.equal(vote.status,200,JSON.stringify(vote.body));
  assert.equal(vote.body.receiptHash,receiptA);
  vote=await linkVote();
  assert.equal(vote.status,403,JSON.stringify(vote.body));
  assert.equal(vote.body.error,"vote_unavailable");
  const statusByCode=await request("/api/vote/code/status",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({code:"ABC-234",electionId:eid})});
  assert.equal(statusByCode.status,200,JSON.stringify(statusByCode.body));
  assert.equal(statusByCode.body.election.id,eid);
  assert.equal(statusByCode.body.hasVoted,false);
  const otherElectionCode=await request("/api/vote/code/status",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({code:"ABC-234",electionId:uuidOther})});
  assert.equal(otherElectionCode.status,404);
  assert.equal(otherElectionCode.body.error,"invalid_code");
  assert.equal(otherElectionCode.setCookie,null);
  vote=await request("/api/vote/code",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({code:"ABC-234",selection:{choices:["b"]},receiptHash:receiptB})});
  assert.equal(vote.status,200,JSON.stringify(vote.body));
  assert.equal(vote.body.receiptHash,receiptB);
  const postVoteTimes=sql(`SELECT string_agg(id::text||'|'||created_at::text||'|'||updated_at::text, ';'
    ORDER BY id) FROM app_open_vote.voter_registry WHERE election_id='${eid}'`);
  assert.equal(postVoteTimes,initialTimes,"voter timestamps changed on cast: anonymity violation");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${eid}'`),"2");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.voter_registry WHERE election_id='${eid}' AND has_voted`),"2");
  const pendingAfterVotes=await request(`/api/elections/${eid}/results`,{headers:hdr(creatorCookie)});
  assert.equal(pendingAfterVotes.body.results,null,"interim counts leaked after voting");
  for(let i=0;i<4;i++){
    const bad=await request("/api/vote/code/status",{method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({code:"BBBBBB"})});
    assert.equal(bad.status,404,JSON.stringify(bad.body));
  }
  const blocked=await request("/api/vote/code/status",{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify({code:"ABC-234"})});
  assert.equal(blocked.status,429,JSON.stringify(blocked.body));
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.rate_limits WHERE endpoint='vote_code'`),"1");

  let patch=await request(`/api/elections/${eid}`,{method:"PATCH",
    headers:hdr(otherCookie,true),body:JSON.stringify({status:"closed"})});
  assert.equal(patch.status,403,JSON.stringify(patch.body));
  patch=await request(`/api/elections/${eid}`,{method:"PATCH",
    headers:hdr(creatorCookie,true),body:JSON.stringify({status:"closed"})});
  assert.equal(patch.status,200,JSON.stringify(patch.body));
  patch=await request(`/api/elections/${eid}`,{method:"PATCH",
    headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
  assert.equal(patch.status,409,JSON.stringify(patch.body));
  assert.equal(sql(`SELECT status FROM app_open_vote.elections WHERE id='${eid}'`),"closed");
  const closedResults=await request(`/api/elections/${eid}/results`,{headers:hdr(creatorCookie)});
  assert.equal(closedResults.status,200,JSON.stringify(closedResults.body));
  assert.equal(closedResults.body.results.success,true);
  const closedLedger=await request(`/api/elections/${eid}/ledger`,{headers:hdr(privateView)});
  assert.equal(closedLedger.status,200,JSON.stringify(closedLedger.body));
  assert.equal(closedLedger.body.ledger.success,true);
  assert.ok(!JSON.stringify(closedLedger.body.ledger).includes(voterIds[0]));
  assert.ok(!JSON.stringify(closedLedger.body.ledger).includes(voterIds[1]));

  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_logs
    WHERE election_id='${eid}' AND event_type='election_status_changed'`),"2");
  const lifecycle=await request(`/api/elections/${eid}/lifecycle`,{method:"POST",
    headers:hdr(otherCookie,true),body:JSON.stringify({action:"trash"})});
  assert.equal(lifecycle.status,403,JSON.stringify(lifecycle.body));
  const ownLifecycle=await request(`/api/elections/${eid}/lifecycle`,{method:"POST",
    headers:hdr(creatorCookie,true),body:JSON.stringify({action:"home_visibility",days:14})});
  assert.equal(ownLifecycle.status,200,JSON.stringify(ownLifecycle.body));
  assert.equal(sql(`SELECT home_closed_days FROM app_open_vote.elections WHERE id='${eid}'`),"14");
  const invalidLifecycle=await request(`/api/elections/${eid}/lifecycle`,{method:"POST",
    headers:hdr(creatorCookie,true),body:JSON.stringify({action:"home_visibility",days:999})});
  assert.equal(invalidLifecycle.status,400,JSON.stringify(invalidLifecycle.body));
  const trashed=await request(`/api/elections/${eid}/lifecycle`,{method:"POST",
    headers:hdr(creatorCookie,true),body:JSON.stringify({action:"trash"})});
  assert.equal(trashed.status,200,JSON.stringify(trashed.body));
  const trashList=await request("/api/elections?scope=mine&trash=1",{headers:hdr(creatorCookie)});
  assert.equal(trashList.status,200,JSON.stringify(trashList.body));
  assert.ok(trashList.body.elections.some(e=>e.id===eid));
  const objection=await request("/api/vote/objection",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:linkToken,reason:"합성 결과 삭제 보류 요청"})});
  assert.equal(objection.status,200,JSON.stringify(objection.body));
  assert.equal(objection.body.held,true);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.election_objections
    WHERE election_id='${eid}'`),"1");

  const restored=await request(`/api/elections/${eid}/lifecycle`,{method:"POST",
    headers:hdr(creatorCookie,true),body:JSON.stringify({action:"restore"})});
  assert.equal(restored.status,200,JSON.stringify(restored.body));
  assert.equal(sql(`SELECT status FROM app_open_vote.elections WHERE id='${eid}'`),"closed");
  // 감사 선거도 현재 운영 RPC와 동일하게 원자 생성되는지 시험 (합성 서명키만 사용).
  const auditCreated=await request("/api/elections",{method:"POST",
    headers:hdr(creatorCookie,true),
    body:JSON.stringify({ ...createBody, name:"합성 감사 선거",
      voters:[{phone:"01012340003",name:"가상 감사"}],enableAudit:true }),
  });
  assert.equal(auditCreated.status,200,JSON.stringify(auditCreated.body));
  const auditId=auditCreated.body.election.id;
  assert.equal(auditCreated.body.election.audit_version,1);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_elections WHERE election_id='${auditId}'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_logs WHERE election_id='${auditId}'
    AND event_type='voter_registry_created'`),"1");

  // 감사 v1 선거는 일반 기표를 거부하며 독립 audit_cast와 서명 영수증만 허용한다.
  const auditAnon=await request(`/api/elections/${auditId}/audit`);
  assert.equal(auditAnon.status,403,JSON.stringify(auditAnon.body));
  const auditSetupUnauthorized=await request(`/api/elections/${auditId}/audit`,{
    method:"POST",headers:hdr(otherCookie,true),body:"{}"});
  assert.equal(auditSetupUnauthorized.status,403,JSON.stringify(auditSetupUnauthorized.body));
  const auditSetup=await request(`/api/elections/${auditId}/audit`,{
    method:"POST",headers:hdr(creatorCookie,true),body:"{}"});
  assert.equal(auditSetup.status,200,JSON.stringify(auditSetup.body));
  assert.match(auditSetup.body.manifest.signature,/^[a-f0-9]{128}$/);
  const auditStarted=await request(`/api/elections/${auditId}`,{
    method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
  assert.equal(auditStarted.status,200,JSON.stringify(auditStarted.body));
  const initialAudit=await request(`/api/elections/${auditId}/audit`,{headers:hdr(creatorCookie)});
  assert.equal(initialAudit.status,200,JSON.stringify(initialAudit.body));
  assert.equal(initialAudit.body.height,0);
  const auditManifestHash=initialAudit.body.manifestHash;
  const auditToken="local-only-synthetic-audited-token";
  const auditedVoter=sql(`SELECT id::text FROM app_open_vote.voter_registry
    WHERE election_id='${auditId}' LIMIT 1`).trim();
  sql(`UPDATE app_open_vote.voter_registry SET token_hash=
    encode(extensions.digest('${auditToken}','sha256'),'hex')
    WHERE id='${auditedVoter}'`);
  const balanceBeforeOtp=sql(`SELECT balance FROM app_open_vote.credit_accounts
    WHERE user_id='${uuidCreator}'`);
  const disabledOtp=await request("/api/vote/otp",{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:auditToken,action:"request"})});
  assert.equal(disabledOtp.status,429,JSON.stringify(disabledOtp.body));
  assert.equal(sql(`SELECT balance FROM app_open_vote.credit_accounts
    WHERE user_id='${uuidCreator}'`),balanceBeforeOtp);
  // 임시 DB에 안전하게 준비한 합성 OTP의 확인/재요청: 실제 문자발송·과금 없음.
  const otpChallenge="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const otpCode="123456", otpGrant="4".repeat(64);
  const otpHash=createHash("sha256").update(`${otpChallenge}:${otpCode}`).digest("hex");
  sql(`INSERT INTO app_open_vote.audit_otp
    (registry_id,challenge,code_hash,expires_at,sent_at,sends,ready,consumed)
    VALUES ('${auditedVoter}','${otpChallenge}','${otpHash}',now()+interval '5 minutes',now(),1,true,false)`);
  const verifyOtp=()=>request("/api/vote/otp",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:auditToken,action:"verify",challenge:otpChallenge,
      otp:otpCode,grant:otpGrant})});
  let otpVerified=await verifyOtp();
  assert.equal(otpVerified.status,200,JSON.stringify(otpVerified.body));
  assert.equal(otpVerified.body.grant,otpGrant);
  otpVerified=await verifyOtp();
  assert.equal(otpVerified.status,200,"same grant confirmation must be idempotent");
  const otpDenied=await request("/api/vote/otp",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:auditToken,action:"verify",challenge:otpChallenge,
      otp:otpCode,grant:"5".repeat(64)})});
  assert.equal(otpDenied.status,403,JSON.stringify(otpDenied.body));
  const auditReceipt="c".repeat(64), auditCommit="d".repeat(64);
  const auditedBody={
    token:auditToken,selection:{choices:["a"]},receiptHash:auditReceipt,
    commitment:auditCommit,manifestHash:auditManifestHash,
  };
  const genericAuditVote=await request("/api/vote/link",{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:auditToken,selection:{choices:["a"]},receiptHash:auditReceipt})});
  assert.equal(genericAuditVote.status,500,"regular cast must not bypass audit guard");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${auditId}'`),"0");
  let auditedCast=await request("/api/vote/audit",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(auditedBody)});
  assert.equal(auditedCast.status,200,JSON.stringify(auditedCast.body));
  assert.equal(auditedCast.body.success,true);
  assert.equal(auditedCast.body.receiptHash,auditReceipt);
  assert.equal(auditedCast.body.audit.witness.payload.payload.commitment,auditCommit);
  assert.match(auditedCast.body.audit.witness.signature,/^[a-f0-9]{128}$/);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_seals
    WHERE election_id='${auditId}' AND index=1`),"1");
  const auditRepeat=await request("/api/vote/audit",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(auditedBody)});
  assert.equal(auditRepeat.status,200,JSON.stringify(auditRepeat.body));
  assert.equal(auditRepeat.body.success,false);
  assert.equal(auditRepeat.body.existingPublicEvent,true);
  const otherCommit={...auditedBody,commitment:"e".repeat(64)};
  const auditedDuplicate=await request("/api/vote/audit",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(otherCommit)});
  assert.equal(auditedDuplicate.status,409,JSON.stringify(auditedDuplicate.body));
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${auditId}'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_events WHERE election_id='${auditId}'`),"1");
  const publicAuditHit=await request(`/api/elections/${auditId}/audit?commitment=${auditCommit}`,{
    headers:hdr(creatorCookie)});
  assert.equal(publicAuditHit.status,200,JSON.stringify(publicAuditHit.body));
  assert.equal(publicAuditHit.body.witness.signature,auditedCast.body.audit.witness.signature);
  const auditPendingBundle=await request(`/api/elections/${auditId}/audit?bundle=1`,{
    headers:hdr(creatorCookie)});
  assert.equal(auditPendingBundle.status,503,"audit bundle before closing must fail");
  const auditClosed=await request(`/api/elections/${auditId}`,{
    method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"closed"})});
  assert.equal(auditClosed.status,200,JSON.stringify(auditClosed.body));
  const auditFinalBundle=await request(`/api/elections/${auditId}/audit?bundle=1`,{
    headers:hdr(creatorCookie)});
  assert.equal(auditFinalBundle.status,200,JSON.stringify(auditFinalBundle.body));
  assert.ok(Array.isArray(auditFinalBundle.body.events));
  assert.equal(auditFinalBundle.body.events.at(-1).kind,"final");
  assert.ok(auditFinalBundle.body.report.every(x=>x.status!=="FAIL"),
    JSON.stringify(auditFinalBundle.body.report));
  const receiptResult=await request(`/api/elections/${auditId}/receipt-bundle`,{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({witness:auditedCast.body.audit.witness}),
  });
  assert.equal(receiptResult.status,200,JSON.stringify(receiptResult.body));
  assert.equal(receiptResult.body.format,"moai-audit-bundle-v1");
  const forgedWitness=structuredClone(auditedCast.body.audit.witness);
  forgedWitness.signature="0".repeat(128);
  const forgedBundle=await request(`/api/elections/${auditId}/receipt-bundle`,{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({witness:forgedWitness}),
  });
  assert.equal(forgedBundle.status,403,JSON.stringify(forgedBundle.body));


  // 쿠키 기반 member_session 선거: 검증된 모아이투표 계정 UUID와 명부 UUID를 정확히 대조.
  const memberCreated=await request("/api/elections",{
    method:"POST",headers:hdr(creatorCookie,true),
    body:JSON.stringify({ ...createBody,name:"합성 회원 인증 선거",
      voters:[{phone:"01012340004",name:"합성 회원"}],enableAudit:false }),
  });
  assert.equal(memberCreated.status,200,JSON.stringify(memberCreated.body));
  const memberId=memberCreated.body.election.id;
  sql(`UPDATE app_open_vote.elections SET auth_mode='member_session' WHERE id='${memberId}';
       UPDATE app_open_vote.voter_registry SET auth_user_id='${uuidCreator}'
       WHERE election_id='${memberId}';`);
  const memberActive=await request(`/api/elections/${memberId}`,{
    method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
  assert.equal(memberActive.status,200,JSON.stringify(memberActive.body));
  const memberBody=JSON.stringify({
    electionId:memberId,selection:{choices:["a"]},receiptHash:"f".repeat(64),
  });
  const crossSite=await request("/api/vote",{
    method:"POST",headers:{"Content-Type":"application/json",Cookie:creatorCookie,
      Origin:"https://evil.invalid"},body:memberBody});
  assert.equal(crossSite.status,403,JSON.stringify(crossSite.body));
  const anonymousMember=await request("/api/vote",{
    method:"POST",headers:{"Content-Type":"application/json",Origin:origin},body:memberBody});
  assert.equal(anonymousMember.status,401,JSON.stringify(anonymousMember.body));
  const memberVote=()=>request("/api/vote",{
    method:"POST",headers:hdr(creatorCookie,true),body:memberBody});
  let castMember=await memberVote();
  assert.equal(castMember.status,200,JSON.stringify(castMember.body));
  assert.equal(castMember.body.receiptHash,"f".repeat(64));
  castMember=await memberVote();
  assert.equal(castMember.status,409,JSON.stringify(castMember.body));
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${memberId}'`),"1");

  const emailCreated=await request("/api/elections",{
    method:"POST",headers:hdr(creatorCookie,true),
    body:JSON.stringify({ ...createBody,name:"합성 이메일 인증 선거",
      voters:[{email:"one@example.invalid",name:"합성 이메일"}],enableAudit:false }),
  });
  assert.equal(emailCreated.status,200,JSON.stringify(emailCreated.body));
  assert.equal(emailCreated.body.election.auth_mode,"email_link");
  const emailId=emailCreated.body.election.id;
  const emailStarted=await request(`/api/elections/${emailId}`,{
    method:"PATCH",headers:hdr(creatorCookie,true),
    body:JSON.stringify({status:"active"}),
  });
  assert.equal(emailStarted.status,200,JSON.stringify(emailStarted.body));
  const emailBallot={electionId:emailId,selection:{choices:["a"]},receiptHash:"a".repeat(64)};
  const emailVoteDenied=await request("/api/vote",{
    method:"POST",headers:hdr(creatorCookie,true),body:JSON.stringify(emailBallot),
  });
  assert.equal(emailVoteDenied.status,401,"matching member email alone must not authorize voting");
  const emailRequest=(address)=>request("/api/vote/email/request",{
    method:"POST",headers:{"Content-Type":"application/json",Origin:origin},
    body:JSON.stringify({electionId:emailId,email:address}),
  });
  const unknownEmail=await emailRequest("unknown@example.invalid");
  assert.equal(unknownEmail.status,202,JSON.stringify(unknownEmail.body));
  const requestedEmail=await emailRequest("one@example.invalid");
  assert.equal(requestedEmail.status,202,JSON.stringify(requestedEmail.body));
  assert.deepEqual(requestedEmail.body,unknownEmail.body,"roster must not be enumerable");
  const pendingEmail=await emailRequest("one@example.invalid");
  assert.equal(pendingEmail.status,202,JSON.stringify(pendingEmail.body));
  const emailLinkCount=sql(`SELECT count(*) FROM app_open_vote.aws_email_magic_links
    WHERE election_id='${emailId}'`);
  assert.equal(emailLinkCount,"1");
  const beforeDelivery=await request("/api/auth/status?electionId="+emailId);
  assert.equal(beforeDelivery.status,401);
  const emailPool=new pg.Pool({connectionString:env.DATABASE_URL,ssl:false});
  process.env.VOTE_AWS_EMAIL_OUTBOX_KEY=env.VOTE_AWS_EMAIL_OUTBOX_KEY;
  try {
    let magicUrl="";
    const firstDelivery=await processOneEmailJob(emailPool,async ({to,text})=>{
      assert.equal(to,"one@example.invalid");
      magicUrl=text.match(/https?:\/\/[^\s]+/)?.[0]??"";
      return {accepted:true,messageId:"synthetic-ses-message-1"};
    });
    assert.equal(firstDelivery?.state,"accepted");
    const parsed=new URL(magicUrl);
    assert.equal(parsed.pathname,`/vote/${emailId}/email-verify`);
    assert.ok(parsed.hash.startsWith("#token="));
    const magicToken=new URLSearchParams(parsed.hash.slice(1)).get("token");
    assert.ok(magicToken?.length>=35);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_email_magic_links
      WHERE election_id='${emailId}' AND token_hash=encode(extensions.digest('${magicToken}','sha256'),'hex')`),"1");
    const consume=()=>request("/api/vote/email/verify",{
      method:"POST",headers:{"Content-Type":"application/json",Origin:origin},
      body:JSON.stringify({electionId:emailId,token:magicToken}),
    });
    const verified=await consume();
    assert.equal(verified.status,200,JSON.stringify(verified.body));
    const emailCookie=verified.setCookie?.split(";")[0];
    assert.ok(emailCookie?.startsWith("moai_email_"));
    const reused=await consume();
    assert.equal(reused.status,403,JSON.stringify(reused.body));
    const voterStatus=await request("/api/auth/status?electionId="+emailId,{
      headers:{Cookie:emailCookie},
    });
    assert.equal(voterStatus.status,200,JSON.stringify(voterStatus.body));
    assert.equal(voterStatus.body.registered,true);
    assert.equal(voterStatus.body.hasVoted,false);
    const emailDetail=await request(`/api/elections/${emailId}`,{
      headers:{Cookie:emailCookie},
    });
    assert.equal(emailDetail.status,200,JSON.stringify(emailDetail.body));
    assert.equal(emailDetail.body.election.id,emailId);
    const emailVote=()=>request("/api/vote",{
      method:"POST",headers:{"Content-Type":"application/json",Origin:origin,Cookie:emailCookie},
      body:JSON.stringify(emailBallot),
    });
    const castEmail=await emailVote();
    assert.equal(castEmail.status,200,JSON.stringify(castEmail.body));
    assert.equal(castEmail.body.receiptHash,emailBallot.receiptHash);
    const duplicateEmail=await emailVote();
    assert.equal(duplicateEmail.status,409,JSON.stringify(duplicateEmail.body));
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.ballots WHERE election_id='${emailId}'`),"1");
    const logout=await request("/api/vote/email/logout",{
      method:"POST",headers:{"Content-Type":"application/json",Origin:origin,Cookie:emailCookie},
      body:JSON.stringify({electionId:emailId}),
    });
    assert.equal(logout.status,200,JSON.stringify(logout.body));
    const afterLogout=await request("/api/auth/status?electionId="+emailId,{
      headers:{Cookie:emailCookie},
    });
    assert.equal(afterLogout.status,401);
    // SES 서버 응답 유실은 배송 가능성이 있어 자동 재발송 금지: 한 시간 경과 후에도 보류.
    const uncertainElection=await request("/api/elections",{
      method:"POST",headers:hdr(creatorCookie,true),
      body:JSON.stringify({...createBody,name:"합성 SES 결과 불명확",
        voters:[{email:"two@example.invalid",name:"미확정 수신자"}]}),
    });
    assert.equal(uncertainElection.status,200);
    const uncertainId=uncertainElection.body.election.id;
    const activeEmail=await request(`/api/elections/${uncertainId}`,{
      method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"}),
    });
    assert.equal(activeEmail.status,200);
    const uncertainRequest=()=>request("/api/vote/email/request",{
      method:"POST",headers:{"Content-Type":"application/json",Origin:origin},
      body:JSON.stringify({electionId:uncertainId,email:"two@example.invalid"}),
    });
    assert.equal((await uncertainRequest()).status,202);
    const unsure=await processOneEmailJob(emailPool,async()=>{throw Error("SES timeout");});
    assert.equal(unsure?.state,"unknown");
    sql(`UPDATE app_open_vote.aws_email_magic_links
      SET created_at=now()-interval '2 hours' WHERE election_id='${uncertainId}'`);
    assert.equal((await uncertainRequest()).status,202);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_email_magic_links
      WHERE election_id='${uncertainId}'`),"1",
      "unknown SES delivery must block re-enqueue even after one hour");
    assert.equal(await processOneEmailJob(emailPool,async()=>{throw Error("must not resend");}),null);

  } finally {
    await emailPool.end();
    delete process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
  }

  // 독립 outbox: 실제 provider 없이 감사 OTP 과금·실패 환불·성공 승인·불명확 보류.
  const workerPool = new pg.Pool({
    connectionString:env.DATABASE_URL,ssl:false,
  });
  process.env.VOTE_AWS_SMS_OUTBOX_KEY=env.VOTE_AWS_SMS_OUTBOX_KEY;
  try {
    const otpElection=await request("/api/elections",{
      method:"POST",headers:hdr(creatorCookie,true),
      body:JSON.stringify({ ...createBody,name:"합성 OTP 대기열 선거",
        voters:[{phone:"01012340009",name:"테스트 OTP"}],
        enableAudit:true,smsRequired:true }),
    });
    assert.equal(otpElection.status,200,JSON.stringify(otpElection.body));
    const otpElectionId=otpElection.body.election.id;
    const otpVoter=sql(`SELECT id::text FROM app_open_vote.voter_registry
       WHERE election_id='${otpElectionId}'`).trim();
    const otpToken="local-only-otp-invite-token";
    sql(`UPDATE app_open_vote.voter_registry SET token_hash=
       encode(extensions.digest('${otpToken}','sha256'),'hex') WHERE id='${otpVoter}'`);
    const act=await request(`/api/elections/${otpElectionId}`,{
      method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
    assert.equal(act.status,200,JSON.stringify(act.body));
    const req=()=>request("/api/vote/otp",{method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({token:otpToken,action:"request"})});
    const startBalance=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`));
    const [first,second]=await Promise.all([req(),req()]);
    assert.equal([first.status,second.status].filter(status=>status===200).length,1,
      JSON.stringify([first.body,second.body]));
    assert.equal([first.status,second.status].filter(status=>status===429).length,1);
    const token=first.status===200?first.body.challenge:second.body.challenge;
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),startBalance-1);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_sms_outbox
      WHERE kind='otp' AND entity_id='${token}'`),"1");
    const failed=await processOneSmsJob(workerPool,async job=>{
      assert.equal(job.template,"synthetic-otp-only");
      assert.match(job.variables.code,/^[0-9]{6}$/);
      return "failed";
    });
    assert.equal(failed?.state,"failed");
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),startBalance);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.credit_transactions
      WHERE memo='문자 인증 발송 실패 환불' AND election_id='${otpElectionId}'`),"1");
    assert.equal(await processOneSmsJob(workerPool,async()=>{throw Error("should not retry");}),null);
    sql(`UPDATE app_open_vote.audit_otp SET sent_at=now()-interval '2 minutes'
      WHERE registry_id='${otpVoter}'`);
    const again=await req();
    assert.equal(again.status,200,JSON.stringify(again.body));
    const delivered=await processOneSmsJob(workerPool,async job=>{
      assert.equal(job.phone,"01012340009");
      return "sent";
    });
    assert.equal(delivered?.state,"sent");
    assert.equal(sql(`SELECT ready FROM app_open_vote.audit_otp
      WHERE registry_id='${otpVoter}'`),"t");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_otp_charges
      WHERE registry_id='${otpVoter}' AND state='sent'`),"1");
    assert.equal(await processOneSmsJob(workerPool,async()=>{throw Error("duplicate!");}),null);

    const unknownElection=await request("/api/elections",{
      method:"POST",headers:hdr(creatorCookie,true),
      body:JSON.stringify({ ...createBody,name:"불명확 전송 테스트",
        voters:[{phone:"01012340008",name:"미확정"}],
        enableAudit:true,smsRequired:true }),
    });
    assert.equal(unknownElection.status,200,JSON.stringify(unknownElection.body));
    const unknownId=unknownElection.body.election.id;
    const unknownVoter=sql(`SELECT id::text FROM app_open_vote.voter_registry
       WHERE election_id='${unknownId}'`).trim();
    const unknownToken="local-only-unknown-otp";
    sql(`UPDATE app_open_vote.voter_registry SET token_hash=
       encode(extensions.digest('${unknownToken}','sha256'),'hex') WHERE id='${unknownVoter}'`);
    const activeUnknown=await request(`/api/elections/${unknownId}`,{
      method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
    assert.equal(activeUnknown.status,200);
    const unknownRequest=()=>request("/api/vote/otp",{method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({token:unknownToken,action:"request"})});
    const unknownQueued=await unknownRequest();
    assert.equal(unknownQueued.status,200,JSON.stringify(unknownQueued.body));
    const balanceBeforeTimeout=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`));
    const unknown=await processOneSmsJob(workerPool,async()=>{throw Error("transport timeout");});
    assert.equal(unknown?.state,"unknown");
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),balanceBeforeTimeout);
    const unknownRetry=await unknownRequest();
    assert.equal(unknownRetry.status,429,JSON.stringify(unknownRetry.body));
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_otp_charges
      WHERE registry_id='${unknownVoter}' AND state='sending'`),"1");
    assert.equal(await processOneSmsJob(workerPool,async()=>{throw Error("no retry");}),null);
  } finally {
    await workerPool.end();
    delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
  }
  // 일반 초대/관리자 재발송: 예약·토큰 교체·암호화 큐 원자성 / 확정 실패 환불 / 불명확 전송 보류.
  const invitePool=new pg.Pool({connectionString:env.DATABASE_URL,ssl:false});
  process.env.VOTE_AWS_SMS_OUTBOX_KEY=env.VOTE_AWS_SMS_OUTBOX_KEY;
  try {
    const inviteElection=await request("/api/elections",{
      method:"POST",headers:hdr(creatorCookie,true),
      body:JSON.stringify({...createBody,name:"합성 문자 초대",enableAudit:false}),
    });
    assert.equal(inviteElection.status,200,JSON.stringify(inviteElection.body));
    const inviteElectionId=inviteElection.body.election.id;
    const inviteStarted=await request(`/api/elections/${inviteElectionId}`,{
      method:"PATCH",headers:hdr(creatorCookie,true),body:JSON.stringify({status:"active"})});
    assert.equal(inviteStarted.status,200,JSON.stringify(inviteStarted.body));
    const titleDenied=await request(`/api/elections/${inviteElectionId}/sms-title`,{
      method:"PATCH",headers:hdr(otherCookie,true),
      body:JSON.stringify({smsTitle:"접근하면 안됨"}),
    });
    assert.equal(titleDenied.status,403,JSON.stringify(titleDenied.body));
    const titleSaved=await request(`/api/elections/${inviteElectionId}/sms-title`,{
      method:"PATCH",headers:hdr(creatorCookie,true),
      body:JSON.stringify({smsTitle:"가상 투표 안내"}),
    });
    assert.equal(titleSaved.status,200,JSON.stringify(titleSaved.body));
    assert.equal(titleSaved.body.election.sms_title,"가상 투표 안내");

    const inviteUrl=`/api/elections/${inviteElectionId}/participants/sms-invite`;
    const quote=await request(inviteUrl,{headers:hdr(creatorCookie)});
    assert.equal(quote.status,200,JSON.stringify(quote.body));
    assert.equal(quote.body.count,2);
    const beforeInvite=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`));
    const enqueue=()=>request(inviteUrl,{method:"POST",
      headers:hdr(creatorCookie,true),
      body:JSON.stringify({format:"standard",smsTitle:"합성 초대"})});
    const reserved=await enqueue();
    assert.equal(reserved.status,202,JSON.stringify(reserved.body));
    assert.equal(reserved.body.queued,2);
    assert.equal(reserved.body.sent,0);
    assert.equal(reserved.body.reserved,quote.body.standard);
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),beforeInvite-quote.body.standard);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_sms_outbox
      WHERE kind='invite' AND election_id='${inviteElectionId}' AND state='pending'`),"2");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_sms_outbox
      WHERE election_id='${inviteElectionId}'
      AND payload_sealed LIKE '%0101234%'`),"0","phone plaintext in outbox");
    const duplicateEnqueue=await enqueue();
    assert.equal(duplicateEnqueue.status,409,JSON.stringify(duplicateEnqueue.body));
    let gotSent=false,gotFailed=false;
    const processedInviteStates=[];
    for(let i=0;i<2;i++){
      const dispatched=await processOneSmsJob(invitePool,async job=>{
        const inviteLink=new URL(job.variables.url);
        assert.ok(inviteLink.pathname.startsWith("/v/"));
        assert.ok(inviteLink.protocol==="https:" || inviteLink.origin===origin);
        assert.match(job.variables.code,/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
        return job.phone==="01012340001"?"sent":"failed";
      });
      processedInviteStates.push(dispatched ? `${dispatched.state}/${dispatched.providerCalled}` : "none");
      if(dispatched?.state==="sent")gotSent=true;
      if(dispatched?.state==="failed")gotFailed=true;
    }
    assert.ok(gotSent&&gotFailed,"one sent and one failure: "+processedInviteStates.join(","));
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.sms_dispatches
      WHERE election_id='${inviteElectionId}' AND state='sent'`),"1");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.sms_dispatches
      WHERE election_id='${inviteElectionId}' AND state='failed'`),"1");
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),beforeInvite-quote.body.standard/2);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.voter_registry
      WHERE election_id='${inviteElectionId}' AND invited_at IS NOT NULL`),"1");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.voter_registry
      WHERE election_id='${inviteElectionId}' AND token_hash IS NOT NULL`),"1",
      "definite failure must restore unused credentials");
    const sentVoterId=sql(`SELECT id::text FROM app_open_vote.voter_registry
      WHERE election_id='${inviteElectionId}' AND invited_at IS NOT NULL`).trim();
    const resend=()=>request(`/api/elections/${inviteElectionId}/participants/${sentVoterId}/resend`,{
      method:"POST",headers:hdr(creatorCookie,true),body:JSON.stringify({format:"compact",smsTitle:"재발송 시험"})});
    const resendQueued=await resend();
    assert.equal(resendQueued.status,202,JSON.stringify(resendQueued.body));
    assert.equal(resendQueued.body.queued,1);
    const balanceBeforeUnknown=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`));
    const smsUnknown=await processOneSmsJob(invitePool,async()=>{throw Error("provider timeout");});
    assert.equal(smsUnknown?.state,"unknown");
    assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
      WHERE user_id='${uuidCreator}'`)),balanceBeforeUnknown);
    assert.equal((await resend()).status,409,"unconfirmed SMS must block auto-resend");
    assert.equal(await processOneSmsJob(invitePool,async()=>{throw Error("never retry");}),null);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.sms_dispatches
      WHERE election_id='${inviteElectionId}' AND state='unknown'`),"1");
    // 본인 재발송은 명부 노출 없이 1회만 예약. 확정 실패에서만 한도 복원/환불.
    const selfResend=()=>request("/api/vote/resend",{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({electionId:inviteElectionId,phone:"01012340002"}),
    });
    const selfFirst=await selfResend();
    assert.equal(selfFirst.status,200,JSON.stringify(selfFirst.body));
    assert.deepEqual((await selfResend()).body,selfFirst.body);
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.sms_dispatches
      WHERE election_id='${inviteElectionId}' AND kind='self'`),"1");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.voter_registry
      WHERE election_id='${inviteElectionId}' AND phone='01012340002'
      AND self_resend_used`),"1");
    const selfFailure=await processOneSmsJob(invitePool,async()=> "failed");
    assert.equal(selfFailure?.state,"failed");
    assert.equal(sql(`SELECT count(*) FROM app_open_vote.voter_registry
      WHERE election_id='${inviteElectionId}' AND phone='01012340002'
      AND self_resend_used`),"0");
    sql(`BEGIN;
      SELECT set_config('moai.lifecycle','${inviteElectionId}',true);
      UPDATE app_open_vote.elections
        SET trashed_at=now()-interval '70 days',purge_after=now()-interval '1 day'
        WHERE id='${inviteElectionId}';
      COMMIT;`);
    assert.equal(sql("SELECT app_open_vote.workspace_purge(25)"),"0",
      "uncertain SMS outbox must block election purge");


  } finally {
    await invitePool.end();
    delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
  }
  // 완료된 SES 이메일/쿠키 세션은 보존기간이 지난 선거와 함께 정리한다.
  sql(`BEGIN;
    SELECT set_config('moai.lifecycle','${emailId}',true);
    UPDATE app_open_vote.elections
      SET trashed_at=now()-interval '70 days',purge_after=now()-interval '1 day'
      WHERE id='${emailId}';
    COMMIT;`);
  assert.equal(sql("SELECT app_open_vote.workspace_purge(25)"),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_email_outbox o
    JOIN app_open_vote.aws_email_magic_links l ON l.id=o.link_id
    WHERE l.election_id='${emailId}'`),"0");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.aws_email_voter_sessions
    WHERE election_id='${emailId}'`),"0");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.elections WHERE id='${emailId}'`),"0");

  // 독립 연락처/그룹: 소유자 격리·일괄 저장·원자 변경·자기 것만 삭제.
  const contactApi="/api/contacts";
  const contactsDenied=await request(contactApi);
  assert.equal(contactsDenied.status,401,JSON.stringify(contactsDenied.body));
  const madeGroup=await request(contactApi,{
    method:"POST",headers:hdr(creatorCookie,true),
    body:JSON.stringify({kind:"group",name:"합성 교대조"}),
  });
  assert.equal(madeGroup.status,200,JSON.stringify(madeGroup.body));
  const groupId=madeGroup.body.group.id;
  const foreignGroup=await request(contactApi,{
    method:"PATCH",headers:hdr(otherCookie,true),
    body:JSON.stringify({contactId:"11111111-1111-4111-8111-111111111111",groupId,assigned:true}),
  });
  assert.equal(foreignGroup.status,404,JSON.stringify(foreignGroup.body));
  const savedContact=await request(contactApi,{
    method:"POST",headers:hdr(creatorCookie,true),
    body:JSON.stringify({contacts:[{name:"가상 담당자",phone:"01088887777",groupIds:[groupId]}]}),
  });
  assert.equal(savedContact.status,200,JSON.stringify(savedContact.body));
  assert.equal(savedContact.body.saved,1);
  const ownedContacts=await request(contactApi,{headers:hdr(creatorCookie)});
  assert.equal(ownedContacts.status,200,JSON.stringify(ownedContacts.body));
  const contact=ownedContacts.body.contacts.find(c=>c.phone==="01088887777");
  assert.deepEqual(contact.groupIds,[groupId]);
  const othersContacts=await request(contactApi,{headers:hdr(otherCookie)});
  assert.equal(othersContacts.status,200);
  assert.ok(!othersContacts.body.contacts.some(c=>c.id===contact.id));
  const foreignRemove=await request(contactApi,{
    method:"DELETE",headers:hdr(otherCookie,true),
    body:JSON.stringify({kind:"contact",id:contact.id}),
  });
  assert.equal(foreignRemove.status,200);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.contacts WHERE id='${contact.id}'`),"1");
  const removeGroup=await request(contactApi,{
    method:"DELETE",headers:hdr(creatorCookie,true),
    body:JSON.stringify({kind:"group",id:groupId}),
  });
  assert.equal(removeGroup.status,200,JSON.stringify(removeGroup.body));
  const cleanedContacts=await request(contactApi,{headers:hdr(creatorCookie)});
  assert.equal(cleanedContacts.status,200);
  assert.deepEqual(cleanedContacts.body.contacts.find(c=>c.id===contact.id).groupIds,[]);
  const removeContact=await request(contactApi,{
    method:"DELETE",headers:hdr(creatorCookie,true),
    body:JSON.stringify({kind:"contact",id:contact.id}),
  });
  assert.equal(removeContact.status,200);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.contacts WHERE id='${contact.id}'`),"0");

  // 권한 변경은 캐시/쿠키만 믿지 않고 최신 DB 회원 역할로 판정한다.
  sql(`UPDATE app_open_vote.members SET role='admin' WHERE auth_user_id='${uuidOther}'`);
  const memberListDenied=await request("/api/admin/members",{headers:hdr(creatorCookie)});
  assert.equal(memberListDenied.status,403,JSON.stringify(memberListDenied.body));
  const memberList=await request("/api/admin/members",{headers:hdr(otherCookie)});
  assert.equal(memberList.status,200,JSON.stringify(memberList.body));
  assert.equal(memberList.body.members.length,2);
  assert.ok(memberList.body.members.every(m=>!m.auth_user_id && !m.google_sub));
  const allAllowed=await request("/api/elections?scope=all",{headers:hdr(otherCookie)});
  assert.equal(allAllowed.status,200,JSON.stringify(allAllowed.body));
  assert.ok(allAllowed.body.elections.some(e=>e.id===auditId));
  const adminRoster=await request(`/api/elections/${auditId}/participants`,{headers:hdr(otherCookie)});
  assert.equal(adminRoster.status,200,JSON.stringify(adminRoster.body));
  // 관리자 포인트 지급: 중복 네트워크 전송/동시 요청에도 원장·감사·잔액은 한 번만 변경.
  const creditPayload={email:"one@example.invalid",amount:500,memo:"합성 관리자 포인트"};
  const grantKey="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const grant=(key,payload=creditPayload,cookieValue=otherCookie,originValue=origin)=>
    request("/api/admin/credits/grant",{method:"POST",headers:{
      ...hdr(cookieValue,true),"Idempotency-Key":key,Origin:originValue},
      body:JSON.stringify(payload)});
  const beforeGrant=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts WHERE user_id='${uuidCreator}'`));
  const deniedGrant=await grant(grantKey,creditPayload,creatorCookie);
  assert.equal(deniedGrant.status,403,JSON.stringify(deniedGrant.body));
  const wrongOriginGrant=await grant(grantKey,creditPayload,otherCookie,"https://evil.invalid");
  assert.equal(wrongOriginGrant.status,403,JSON.stringify(wrongOriginGrant.body));
  const noKeyGrant=await grant("",creditPayload);
  assert.equal(noKeyGrant.status,400,JSON.stringify(noKeyGrant.body));
  const unknownGrant=await grant("cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    {email:"missing@example.invalid",amount:30,memo:"없는 회원"});
  assert.equal(unknownGrant.status,404,JSON.stringify(unknownGrant.body));
  const [parallelA,parallelB]=await Promise.all([grant(grantKey),grant(grantKey)]);
  for(const result of [parallelA,parallelB]){
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.balance,beforeGrant+500);
    assert.equal(result.body.userId,uuidCreator);
  }
  assert.equal([parallelA.body.replayed,parallelB.body.replayed].filter(Boolean).length,1,
    "the same idempotency key must post only once");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.admin_credit_requests
    WHERE request_id='${grantKey}'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.credit_transactions
    WHERE user_id='${uuidCreator}' AND amount=500 AND tx_type='charge'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.audit_logs
    WHERE event_type='credits_granted' AND details->>'request_id'='${grantKey}'`),"1");
  assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts WHERE user_id='${uuidCreator}'`)),
    beforeGrant+500);
  const mismatchGrant=await grant(grantKey,{...creditPayload,amount:501});
  assert.equal(mismatchGrant.status,409,JSON.stringify(mismatchGrant.body));
  const insufficientKey="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const insufficient=await grant(insufficientKey,
    {...creditPayload,amount:-10_000,memo:"초과 차감"});
  assert.equal(insufficient.status,400,JSON.stringify(insufficient.body));
  assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts WHERE user_id='${uuidCreator}'`)),
    beforeGrant+500);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.admin_credit_requests
    WHERE request_id='${insufficientKey}'`),"0");
  const debitKey="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const debit=await grant(debitKey,{...creditPayload,amount:-200,memo:"차감 시험"});
  assert.equal(debit.status,200,JSON.stringify(debit.body));
  assert.equal(debit.body.balance,beforeGrant+300);
  const delayedReplay=await grant(grantKey);
  assert.equal(delayedReplay.status,200,JSON.stringify(delayedReplay.body));
  assert.equal(delayedReplay.body.replayed,true);
  assert.equal(delayedReplay.body.balance,beforeGrant+500,
    "replay must return original committed result, not the current wallet balance");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.credit_transactions
    WHERE user_id='${uuidCreator}' AND amount=-200 AND tx_type='admin_adjust'`),"1");
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.admin_credit_requests r
    JOIN app_open_vote.credit_transactions t ON t.id=r.transaction_id
    WHERE r.request_id='${debitKey}' AND t.amount=-200`),"1");

  // 임시 PostgreSQL에만 테스트 트리거를 설치해 감사 저장 실패 시 금전 트랜잭션 전체 롤백 확인.
  sql(`CREATE FUNCTION app_open_vote.test_credit_audit_abort() RETURNS trigger
    LANGUAGE plpgsql AS $audit_rollback$ BEGIN
      IF NEW.event_type='credits_granted' THEN RAISE EXCEPTION 'synthetic_audit_abort'; END IF;
      RETURN NEW;
    END $audit_rollback$;
    CREATE TRIGGER test_credit_audit_abort BEFORE INSERT ON app_open_vote.audit_logs
    FOR EACH ROW EXECUTE FUNCTION app_open_vote.test_credit_audit_abort();`);
  const rollbackKey="ffffffff-ffff-4fff-8fff-ffffffffffff";
  const beforeRollback=Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
    WHERE user_id='${uuidCreator}'`));
  const preTransactions=sql(`SELECT count(*) FROM app_open_vote.credit_transactions
    WHERE user_id='${uuidCreator}'`);
  const rollbackAttempt=await grant(rollbackKey,
    {...creditPayload,amount:125,memo:"감사 실패 롤백"});
  assert.equal(rollbackAttempt.status,503,JSON.stringify(rollbackAttempt.body));
  assert.equal(Number(sql(`SELECT balance FROM app_open_vote.credit_accounts
    WHERE user_id='${uuidCreator}'`)),beforeRollback);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.credit_transactions
    WHERE user_id='${uuidCreator}'`),preTransactions);
  assert.equal(sql(`SELECT count(*) FROM app_open_vote.admin_credit_requests
    WHERE request_id='${rollbackKey}'`),"0");
  sql("DROP TRIGGER test_credit_audit_abort ON app_open_vote.audit_logs; DROP FUNCTION app_open_vote.test_credit_audit_abort();");
  const retryAfterRollback=await grant(rollbackKey,
    {...creditPayload,amount:125,memo:"감사 실패 롤백"});
  assert.equal(retryAfterRollback.status,200,JSON.stringify(retryAfterRollback.body));
  assert.equal(retryAfterRollback.body.replayed,false);
  assert.equal(retryAfterRollback.body.balance,beforeRollback+125);

  sql(`UPDATE app_open_vote.members SET role='suspended' WHERE auth_user_id='${uuidOther}'`);
  const revoked=await request(`/api/elections/${auditId}/participants`,{headers:hdr(otherCookie)});
  assert.equal(revoked.status,401,JSON.stringify(revoked.body));

  console.log("PASS local Next AWS cookies + elections + anonymous link/code vote + rate limits + closed-only reports + admin member read + audited cast/seals/OTP + member session cast + legacy API isolation + idempotent admin credits + OTP outbox fake worker");
} catch(error) {
  console.error(String(error?.stack??error).slice(0,2500));
  console.error("NEXT LOG TAIL",output.slice(-2000));
  process.exitCode=1;
} finally {
  if(next && next.exitCode===null){
    try {
      if(process.platform==="win32"){
        execFileSync("taskkill",["/PID",String(next.pid),"/T","/F"],{stdio:"ignore"});
      }else{next.kill("SIGTERM");}
    }catch {next.kill();}
  }
  if(dbStarted){
    try{execFileSync(exe("pg_ctl"),["-D",join(root,"db"),"-m","immediate","-w","stop"],{stdio:"ignore"});}
    catch{console.warn("temp database cleanup failed");}
  }
  await rm(root,{recursive:true,force:true});
}
