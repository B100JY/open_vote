import { test } from "node:test";
import assert from "node:assert/strict";
import { allowAwsApi, isMigratedAwsApi } from "../aws/api-boundary.ts";

const election = "/api/elections/11111111-1111-4111-8111-111111111111";

test("기존 운영에서는 이전 여부와 관계없이 기존 API를 차단하지 않는다", () => {
  for (const path of ["/api/auth/login", "/api/vote/resend", "/api/elections",
    "/api/admin/credits/grant", "/api/cron/purge-trash"]) {
    assert.equal(allowAwsApi("legacy", path, "POST"), true);
  }
});

test("AWS 모드에는 보호된 선거·기표·관리 API의 정확한 메서드만 허용한다", () => {
  for (const [path, method] of [
    ["/api/auth/provider", "GET"], ["/api/aws-auth/sign-in/social", "POST"],
    ["/api/auth/me", "PATCH"], ["/api/credits", "GET"],
    ["/api/elections/public-summary", "GET"], ["/api/elections", "POST"],
    [election, "PATCH"], [election + "/participants", "GET"],
    [election + "/audit", "POST"], [election + "/results", "GET"],
    [election + "/ledger", "GET"], [election + "/stats", "GET"],
    [election + "/lifecycle", "POST"], [election + "/participants/invite", "POST"],
    ["/api/vote/link", "GET"], ["/api/vote/code", "POST"],
    ["/api/vote/code/status", "POST"], ["/api/vote/audit", "POST"],
    ["/api/vote/otp", "POST"], ["/api/vote", "POST"],
    ["/api/vote/resend", "POST"], ["/api/vote/objection", "POST"],
    ["/api/admin/members", "GET"], ["/api/admin/credits/grant", "POST"],
    ["/api/contacts","GET"], ["/api/contacts","POST"], ["/api/contacts","PATCH"], ["/api/contacts","DELETE"],
    [election + "/sms-title", "PATCH"], [election + "/receipt-bundle", "POST"],
    [election + "/participants/sms-invite", "GET"],
    [election + "/participants/sms-invite", "POST"], ["/api/auth/status", "GET"],
    ["/api/vote/email/request", "POST"], ["/api/vote/email/verify", "POST"],
    ["/api/vote/email/logout", "POST"],
    [election + "/participants/" + "22222222-2222-4222-8222-222222222222" + "/resend", "POST"],
  ]) {
    assert.equal(isMigratedAwsApi(path, method), true, path + ":" + method);
    assert.equal(allowAwsApi("aws", path, method), true);
  }
});

test("미완료 API는 AWS에서 fail-closed, 인증 설정 불일치는 제공자 조회만 허용", () => {
  for (const [path, method] of [
    ["/api/auth/login", "POST"], ["/api/auth/google/start", "GET"],
    ["/api/vote/resend", "GET"], ["/api/vote/objection", "GET"],
    ["/api/admin/credits/grant", "GET"], ["/api/admin/members", "POST"],
    ["/api/elections", "DELETE"], [election + "/audit", "DELETE"],
    [election + "/participants/invite", "GET"], ["/api/vote/email/verify", "GET"],
    ["/api/auth/status", "POST"], [election + "/participants/123/resend", "POST"],
    ["/api/cron/purge-trash", "GET"], ["/api/v1/elections", "POST"],
    ["/api/vote/code", "GET"], ["/api/vote/otp", "GET"],
  ]) {
    assert.equal(allowAwsApi("aws", path, method), false, path + ":" + method);
  }
  assert.equal(allowAwsApi("misconfigured", "/api/auth/provider", "GET"), true);
  assert.equal(allowAwsApi("misconfigured", "/api/elections", "GET"), false);
  assert.equal(allowAwsApi("misconfigured", "/api/aws-auth/sign-in/social", "POST"), false);
  assert.equal(allowAwsApi("aws", "/api/elections/not-a-uuid", "GET"), false);
});
