// 새 빈 독립 DB에 실제 배포 migration runner를 실행하는 로컬 PostgreSQL 17 회귀시험.
// AWS/shared Supabase 연결 환경변수를 읽지 않고 임시 신뢰 DB만 생성·삭제한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin=process.env.PG_TEST_BIN??"C:/Program Files/PostgreSQL/17/bin";
const exe=name=>join(bin,name+(process.platform==="win32"?".exe":""));
const dir=await mkdtemp(join(tmpdir(),"moai-prod-migrate-"));
const port=await new Promise((resolve,reject)=>{
 const socket=createServer();
 socket.once("error",reject);
 socket.listen(0,"127.0.0.1",()=>{
  const p=socket.address().port;
  socket.close(()=>resolve(p));
 });
});
const psql=(db,sql)=>execFileSync(exe("psql"),["-X","-h","127.0.0.1",
 "-p",String(port),"-U","postgres","-d",db,"-v","ON_ERROR_STOP=1","-qAt"],{
 input:sql,encoding:"utf8",stdio:["pipe","pipe","pipe"],
});
let started=false;
try{
 execFileSync(exe("initdb"),["-D",join(dir,"db"),"-U","postgres",
  "--auth=trust","--encoding=UTF8","--locale=C"],{stdio:"pipe"});
 execFileSync(exe("pg_ctl"),["-D",join(dir,"db"),"-l",join(dir,"postgres.log"),
  "-o",`-p ${port} -h 127.0.0.1`,"-w","start"],{stdio:"ignore"});
 started=true;
 psql("postgres",`
   CREATE ROLE open_vote_migrate LOGIN;
   CREATE ROLE open_vote_app LOGIN;
   CREATE DATABASE open_vote OWNER open_vote_migrate;
   REVOKE ALL ON DATABASE open_vote FROM PUBLIC;
   GRANT CONNECT ON DATABASE open_vote TO open_vote_app;
 `);
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(path|systemroot|temp|tmp|comspec|userprofile|localappdata|appdata|homedrive|homepath)$/i.test(k)));
 env.DATABASE_URL=`postgres://open_vote_migrate@127.0.0.1:${port}/open_vote?sslmode=disable`;
 env.NODE_ENV="test";
 const bundleDir=join(dir,"migrate");
 execFileSync(process.execPath,["scripts/aws-package-migration.mjs",bundleDir],{
  stdio:"pipe",encoding:"utf8",
 });
 const run=()=>execFileSync(process.execPath,[join(bundleDir,"index.js")],{
  cwd:bundleDir,encoding:"utf8",stdio:["ignore","pipe","pipe"],env,
 });
 const first=run();
 assert.match(first,/PASS open_vote schema applied=\d+ skipped=0/);
 const second=run();
 assert.match(second,/PASS open_vote schema applied=0 skipped=\d+/);
 assert.equal(psql("open_vote",
  "SELECT count(*) FROM public.open_vote_schema_migrations;").trim(),"24");
 assert.equal(psql("open_vote",
  "SELECT app_open_vote.assert_permission_baseline();").trim(),
  "ok: open_vote independent DB permission baseline");
 assert.equal(psql("open_vote",
  "SELECT has_schema_privilege('open_vote_app','app_open_vote','CREATE');").trim(),"f");
 env.DATABASE_URL=`postgres://open_vote_migrate@127.0.0.1:${port}/postgres?sslmode=disable`;
 let rejected=false;
 try{run();}catch{rejected=true;}
 assert.equal(rejected,true,"migration must fail on wrong database");
 console.log("PASS fresh independent PostgreSQL17 runtime-role migration + replay + permission baseline + wrong DB refusal");
}finally{
 if(started)try{
  execFileSync(exe("pg_ctl"),["-D",join(dir,"db"),"-m","immediate","-w","stop"],{stdio:"ignore"});
 }catch{}
 await rm(dir,{recursive:true,force:true});
}
