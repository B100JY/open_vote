import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getAwsPool } from "./db";
import { sealEmailDelivery } from "./email-payload";
import { ELECTION_UUID } from "./election-store";

const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const cookiePrefix="moai_email_";

export function emailCookieName(electionId:string) {
  if(!ELECTION_UUID.test(electionId))throw Error("INVALID_ELECTION_ID");
  return cookiePrefix+electionId.replaceAll("-","");
}
export function canQueueEmail() {
  return process.env.VOTE_AWS_EMAIL_QUEUE_ENABLED==="true" &&
    /^[a-f0-9]{64}$/i.test(process.env.VOTE_AWS_EMAIL_OUTBOX_KEY??"");
}
function safeBaseUrl(url:string) {
  // 운영에서는 인증 링크의 호스트를 요청 Host/Origin 헤더로 결정하지 않는다.
  const configured=process.env.VOTE_LINK_BASE_URL||process.env.NEXT_PUBLIC_APP_URL;
  if(process.env.NODE_ENV!=="development" && !configured)
    throw Error("EMAIL_ORIGIN_NOT_CONFIGURED");
  const u=new URL(configured||url);
  if(configured && new URL(url).origin!==u.origin)
    throw Error("EMAIL_ORIGIN_MISMATCH");
  if(u.protocol!=="https:" &&
     !(process.env.NODE_ENV==="development" && u.hostname==="127.0.0.1" && u.protocol==="http:")) {
    throw Error("INVALID_EMAIL_LINK_ORIGIN");
  }
  if(u.pathname!=="/" || u.search || u.hash || u.username || u.password)throw Error("INVALID_EMAIL_LINK_ORIGIN");
  return u.origin;
}

export type QueueEmailResult={ok:true;queued:boolean}|{ok:false;status:number;error:string};

/** 명부에 있는지 여부는 API의 공개 응답에서 절대 구별하지 않는다. */
export async function queueAwsEmailVoter(
  electionId:string,email:string,baseUrl:string,client?:PoolClient,
):Promise<QueueEmailResult> {
  if(!canQueueEmail())return {ok:false,status:503,error:"email_queue_not_ready"};
  if(!ELECTION_UUID.test(electionId))return {ok:false,status:400,error:"invalid_election"};
  const clean=email.trim().toLowerCase();
  if(clean.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean))return {ok:false,status:400,error:"invalid_email"};
  let origin:string;
  try{origin=safeBaseUrl(baseUrl);}catch{return {ok:false,status:503,error:"email_origin_unavailable"};}
  const db=client??await getAwsPool().connect();
  try {
    // 내부 외부 트랜잭션 혼용을 금지. 호출자는 독립적으로 요청한다.
    if(client)throw Error("EMAIL_TRANSACTION_NESTING_UNSUPPORTED");
    await db.query("BEGIN");
    const {rows}=await db.query<{id:string;registry_id:string;email:string}>(
      `SELECT e.id::text,v.id::text AS registry_id,v.email
         FROM app_open_vote.elections e
         JOIN app_open_vote.voter_registry v ON v.election_id=e.id
        WHERE e.id=$1::uuid AND e.auth_mode='email_link'
          AND e.status='active' AND e.trashed_at IS NULL AND NOT v.has_voted
          AND (e.starts_at IS NULL OR e.starts_at<=now())
          AND (e.ends_at IS NULL OR e.ends_at>now()) AND lower(v.email)=$2
        LIMIT 1 FOR UPDATE OF v`,[electionId,clean],
    );
    const voter=rows[0];
    if(!voter){
      await db.query("ROLLBACK");
      return {ok:true,queued:false};
    }
    const {rows:limited}=await db.query<{ count:string; pending:boolean }>(
      `SELECT count(*) FILTER(
           WHERE l.created_at>now()-interval '1 hour')::text AS count,
        coalesce(bool_or(
          o.state IN ('pending','sending','unknown')
          OR (o.state='accepted' AND l.created_at>now()-interval '60 seconds')
        ),false) AS pending
      FROM app_open_vote.aws_email_magic_links l
      JOIN app_open_vote.aws_email_outbox o ON o.link_id=l.id
      WHERE l.registry_id=$1::uuid`,
      [voter.registry_id],
    );
    if(Number(limited[0]?.count??0)>=3||limited[0]?.pending){
      await db.query("ROLLBACK");return {ok:true,queued:false};
    }
    const linkId=randomUUID(),token=randomBytes(32).toString("base64url");
    const url=`${origin}/vote/${electionId}/email-verify#token=${token}`;
    const payload=sealEmailDelivery({
      to:clean,subject:"모아이투표 일회용 투표 인증",
      text:`모아이투표 인증 링크입니다. 본인이 요청하지 않았다면 무시하세요.\n\n${url}\n\n이 링크는 15분 동안 한 번만 사용할 수 있습니다.`,
    },linkId);
    await db.query(
      `INSERT INTO app_open_vote.aws_email_magic_links
        (id,election_id,registry_id,token_hash,expires_at)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::text,now()+interval '15 minutes')`,
      [linkId,electionId,voter.registry_id,sha(token)],
    );
    await db.query(
      `INSERT INTO app_open_vote.aws_email_outbox(link_id,sealed_payload)
       VALUES ($1::uuid,$2::text)`,[linkId,payload],
    );
    await db.query("COMMIT");
    return {ok:true,queued:true};
  } catch {
    await db.query("ROLLBACK").catch(()=>undefined);
    return {ok:false,status:503,error:"email_queue_failed"};
  } finally {if(!client)db.release();}
}

export type EmailSession={registryId:string;email:string;hasVoted:boolean};
export async function readAwsEmailSession(request:Request,electionId:string):Promise<EmailSession|null>{
  if(!ELECTION_UUID.test(electionId))return null;
  const name=emailCookieName(electionId);
  const value=(request.headers.get("cookie")??"").split(";").map(x=>x.trim())
    .find(x=>x.startsWith(name+"="))?.slice(name.length+1);
  if(!value || !/^[A-Za-z0-9_-]{35,64}$/.test(value))return null;
  const {rows}=await getAwsPool().query<{registry_id:string;email:string;has_voted:boolean}>(
    `SELECT s.registry_id::text,v.email,v.has_voted
      FROM app_open_vote.aws_email_voter_sessions s
      JOIN app_open_vote.voter_registry v ON v.id=s.registry_id
      JOIN app_open_vote.elections e ON e.id=s.election_id
      WHERE s.token_hash=$1::text AND s.election_id=$2::uuid
        AND s.revoked_at IS NULL AND s.expires_at>now()
        AND e.auth_mode='email_link' AND e.trashed_at IS NULL`,
    [sha(value),electionId],
  );
  const item=rows[0];
  return item?{registryId:item.registry_id,email:item.email,hasVoted:item.has_voted}:null;
}

/** HTTP GET에서 자동 소비하지 않음: 메일 보안 스캐너의 링크 미리보기는 무해하다. */
export async function consumeAwsEmailMagicLink(
  electionId:string,token:string,
):Promise<string|null>{
  if(!ELECTION_UUID.test(electionId)||!/^[A-Za-z0-9_-]{35,64}$/.test(token))return null;
  const client=await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    const {rows}=await client.query<{registry_id:string}>(
      `UPDATE app_open_vote.aws_email_magic_links l SET consumed_at=now()
        WHERE l.token_hash=$1::text AND l.election_id=$2::uuid
          AND l.consumed_at IS NULL AND l.expires_at>now()
          AND EXISTS(SELECT 1 FROM app_open_vote.aws_email_outbox o
            WHERE o.link_id=l.id AND o.state='accepted')
          AND EXISTS(SELECT 1 FROM app_open_vote.voter_registry v
            JOIN app_open_vote.elections e ON e.id=v.election_id
            WHERE v.id=l.registry_id AND NOT v.has_voted AND e.status='active'
              AND (e.ends_at IS NULL OR e.ends_at>now()))
        RETURNING registry_id::text`,[sha(token),electionId],
    );
    if(!rows[0]){await client.query("ROLLBACK");return null;}
    const raw=randomBytes(32).toString("base64url");
    await client.query(
      `INSERT INTO app_open_vote.aws_email_voter_sessions
         (token_hash,election_id,registry_id,expires_at)
       VALUES ($1::text,$2::uuid,$3::uuid,now()+interval '1 hour')`,
      [sha(raw),electionId,rows[0].registry_id],
    );
    await client.query("COMMIT");
    return raw;
  } catch {
    await client.query("ROLLBACK").catch(()=>undefined);
    return null;
  } finally {client.release();}
}

export async function revokeAwsEmailSession(request:Request,electionId:string) {
  if(!ELECTION_UUID.test(electionId))return;
  const name=emailCookieName(electionId);
  const value=(request.headers.get("cookie")??"").split(";").map(x=>x.trim())
    .find(x=>x.startsWith(name+"="))?.slice(name.length+1);
  if(!value)return;
  await getAwsPool().query(
    `UPDATE app_open_vote.aws_email_voter_sessions SET revoked_at=now()
      WHERE token_hash=$1::text AND election_id=$2::uuid AND revoked_at IS NULL`,
    [sha(value),electionId],
  );
}
