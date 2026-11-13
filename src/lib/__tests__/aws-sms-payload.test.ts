import { test } from "node:test";
import assert from "node:assert/strict";
import { sealSmsPayload, openSmsPayload } from "../aws/sms-payload.ts";

const fixture = {
  phone:"01012345678",variables:{code:"ABC-234"},template:"synthetic-otp",
};

test("SMS 대기열 원문은 암호화되고 정확한 목적·키로만 복원한다",()=>{
  const old=process.env.VOTE_AWS_SMS_OUTBOX_KEY;
  try {
    process.env.VOTE_AWS_SMS_OUTBOX_KEY="cd".repeat(32);
    const sealed=sealSmsPayload(fixture,"otp:11111111-1111-4111-8111-111111111111");
    assert.ok(!sealed.includes(fixture.phone));
    assert.ok(!sealed.includes(fixture.variables.code));
    assert.deepEqual(openSmsPayload(sealed,"otp:11111111-1111-4111-8111-111111111111"),fixture);
    assert.throws(()=>openSmsPayload(sealed,"invite:11111111-1111-4111-8111-111111111111"));
  } finally { if(old===undefined)delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
    else process.env.VOTE_AWS_SMS_OUTBOX_KEY=old; }
});

test("SMS 대기열 암호문 변조·키 변경은 무조건 거부한다",()=>{
  const old=process.env.VOTE_AWS_SMS_OUTBOX_KEY;
  try {
    process.env.VOTE_AWS_SMS_OUTBOX_KEY="ef".repeat(32);
    const sealed=sealSmsPayload(fixture,"otp:synthetic");
    const parts=sealed.split(".");
    const encoded=parts[2];
    parts[2]=(encoded[0]==="A"?"B":"A")+encoded.slice(1);
    assert.throws(()=>openSmsPayload(parts.join("."),"otp:synthetic"));
    process.env.VOTE_AWS_SMS_OUTBOX_KEY="ab".repeat(32);
    assert.throws(()=>openSmsPayload(sealed,"otp:synthetic"));
  } finally { if(old===undefined)delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
    else process.env.VOTE_AWS_SMS_OUTBOX_KEY=old; }
});

test("설정되지 않은 봉인키로 SMS 예약 페이로드를 생성할 수 없다",()=>{
  const old=process.env.VOTE_AWS_SMS_OUTBOX_KEY;
  try {
    delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
    assert.throws(()=>sealSmsPayload(fixture,"otp:synthetic"));
  } finally { if(old===undefined)delete process.env.VOTE_AWS_SMS_OUTBOX_KEY;
    else process.env.VOTE_AWS_SMS_OUTBOX_KEY=old; }
});
