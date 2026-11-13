import { test } from "node:test";
import assert from "node:assert/strict";
import { sealEmailDelivery, openEmailDelivery } from "../aws/email-payload.ts";

const sample={to:"local@example.invalid",subject:"가상 투표 안내",
  text:"합성 일회용 인증 링크 https://example.invalid/vote/1#token=fictional"};

test("이메일 링크·수신자 정보는 별도 AES-GCM 암호문에만 보관한다",()=>{
  const before=process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
  try{
    process.env.VOTE_AWS_EMAIL_OUTBOX_KEY="ab".repeat(32);
    const sealed=sealEmailDelivery(sample,"11111111-1111-4111-8111-111111111111");
    assert.ok(!sealed.includes(sample.to));
    assert.ok(!sealed.includes("fictional"));
    assert.deepEqual(openEmailDelivery(sealed,"11111111-1111-4111-8111-111111111111"),sample);
    assert.throws(()=>openEmailDelivery(sealed,"22222222-2222-4222-8222-222222222222"));
  }finally{
    if(before===undefined)delete process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
    else process.env.VOTE_AWS_EMAIL_OUTBOX_KEY=before;
  }
});

test("이메일 암호문 변조·키 교체·키 누락은 모두 실패한다",()=>{
  const before=process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
  try{
    process.env.VOTE_AWS_EMAIL_OUTBOX_KEY="cd".repeat(32);
    const sealed=sealEmailDelivery(sample,"local");
    const parts=sealed.split(".");
    parts[1]=parts[1].replace(/^./,x=>x==="A"?"B":"A");
    assert.throws(()=>openEmailDelivery(parts.join("."),"local"));
    process.env.VOTE_AWS_EMAIL_OUTBOX_KEY="ef".repeat(32);
    assert.throws(()=>openEmailDelivery(sealed,"local"));
    delete process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
    assert.throws(()=>sealEmailDelivery(sample,"local"));
  }finally{
    if(before===undefined)delete process.env.VOTE_AWS_EMAIL_OUTBOX_KEY;
    else process.env.VOTE_AWS_EMAIL_OUTBOX_KEY=before;
  }
});
