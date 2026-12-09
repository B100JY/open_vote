// 독립 이메일 유권자 SES 작업자. 실제 송신은 사용자 운영 승인 후 별도 플래그/명령 필요.
import pg from "pg";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { openEmailDelivery } from "../src/lib/aws/email-payload.ts";

export async function processOneEmailJob(pool, deliver) {
  const client=await pool.connect();
  let job;
  try{
    await client.query("BEGIN");
    const {rows}=await client.query(`SELECT o.id::text,o.link_id::text,o.sealed_payload,
      l.election_id::text,l.registry_id::text
      FROM app_open_vote.aws_email_outbox o
      JOIN app_open_vote.aws_email_magic_links l ON l.id=o.link_id
      WHERE o.state='pending' ORDER BY o.created_at,o.id
      LIMIT 1 FOR UPDATE OF o SKIP LOCKED`);
    job=rows[0];
    if(!job){await client.query("ROLLBACK");return null;}
    await client.query(`UPDATE app_open_vote.aws_email_outbox
      SET state='sending',claimed_at=now() WHERE id=$1::uuid`,[job.id]);
    await client.query("COMMIT");
  }catch{
    await client.query("ROLLBACK").catch(()=>undefined);
    throw Error("EMAIL_OUTBOX_CLAIM_FAILED");
  }finally{client.release();}

  // 클레임 이후 크래시·응답 소실은 sending으로 보류. 자동 재발송은 없다.
  let state="unknown",providerId=null;
  try{
    const payload=openEmailDelivery(job.sealed_payload,job.link_id);
    const {rows}=await pool.query(`SELECT 1 FROM app_open_vote.aws_email_magic_links l
      JOIN app_open_vote.voter_registry v ON v.id=l.registry_id
      JOIN app_open_vote.elections e ON e.id=l.election_id
      WHERE l.id=$1::uuid AND l.expires_at>now() AND l.consumed_at IS NULL
        AND NOT v.has_voted AND e.status='active' AND e.trashed_at IS NULL
        AND (e.ends_at IS NULL OR e.ends_at>now())`,[job.link_id]);
    if(!rows.length)state="failed"; // 송신 전 유효기간/투표 자격 확인
    else{
      try{
        const result=await deliver(payload);
        if(result?.accepted===true){state="accepted";providerId=result.messageId??null;}
        else if(result?.definitelyFailed===true)state="failed";
      }catch(e){
        // AWS SES 클라이언트 타임아웃·5xx·응답 유실은 '전송 불명확'으로 보류.
        if(e?.$metadata?.httpStatusCode>=400 && e.$metadata.httpStatusCode<500 &&
          ["MessageRejected","BadRequestException","NotFoundException"].includes(e.name))state="failed";
      }
    }
  }catch{state="unknown";}
  const settle=await pool.connect();
  try{
    await settle.query("BEGIN");
    const {rows}=await settle.query(
      "SELECT state FROM app_open_vote.aws_email_outbox WHERE id=$1::uuid FOR UPDATE",[job.id]);
    if(rows[0]?.state!=="sending")throw Error("EMAIL_OUTBOX_STATE_CONFLICT");
    await settle.query(`UPDATE app_open_vote.aws_email_outbox
      SET state=$2::text,settled_at=now(),
        sealed_payload=CASE WHEN $2::text IN ('accepted','failed') THEN NULL ELSE sealed_payload END,
        provider_id=$3::text
      WHERE id=$1::uuid`,[job.id,state,providerId]);
    await settle.query("COMMIT");
  }catch{
    await settle.query("ROLLBACK").catch(()=>undefined);
    throw Error("EMAIL_OUTBOX_SETTLEMENT_UNCONFIRMED");
  }finally{settle.release();}
  return {id:job.id,state};
}

export function createEmailDelivery() {
  const region = process.env.AWS_REGION;
  const from = process.env.VOTE_AWS_SES_FROM_EMAIL;
  if (!region || !from) throw new Error("EMAIL_WORKER_CONFIG_MISSING");
  // SES 송신 결과가 불명확하면 SDK도 같은 메일을 자동 재전송하지 않는다.
  const client = new SESv2Client({region, maxAttempts: 1});
  return {
    async deliver({to, subject, text}) {
      const sent = await client.send(new SendEmailCommand({
        FromEmailAddress: from,
        Destination: {ToAddresses: [to]},
        Content: {Simple: {Subject: {Data: subject, Charset: "UTF-8"},
          Body: {Text: {Data: text, Charset: "UTF-8"}}}},
      }), {abortSignal: AbortSignal.timeout(15_000)});
      return {accepted: !!sent.MessageId, messageId: sent.MessageId};
    },
    close: () => client.destroy(),
  };
}

async function main(){
  if(process.argv[2]!=="--execute" ||
      process.env.VOTE_AWS_EMAIL_SEND_ENABLED!=="true" ||
      process.env.VOTE_AWS_AUTH_PREVIEW!=="true" ||
      process.env.VOTE_AWS_DATA_PREVIEW!=="true")throw Error("EMAIL_WORKER_NOT_ENABLED");
  if(!process.env.DATABASE_URL)throw Error("EMAIL_WORKER_CONFIG_MISSING");
  const email = createEmailDelivery();
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,
    ssl:process.env.VOTE_DB_SSL_VERIFY==="false"?false:{rejectUnauthorized:true}});
  try{
    while(true){
      const outcome=await processOneEmailJob(pool,email.deliver);
      if(!outcome)break;
      process.stdout.write(JSON.stringify(outcome)+"\n");
    }
  }finally{email.close();await pool.end();}
}
if(process.argv[1] && import.meta.url?.endsWith(process.argv[1].replaceAll("\\","/"))){
  main().catch(e=>{process.stderr.write((e?.message??"EMAIL_WORKER_FAILED")+"\n");process.exitCode=1;});
}
