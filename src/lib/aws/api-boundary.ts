import type { AwsBackendMode } from "./backend-mode";

/**
 * AWS 모드에서만 이전 완료된 API를 명시적으로 허용한다.
 * 기존 운영(Supabase)은 현재 라우트 동작 그대로 둔다.
 */
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const electionPath = new RegExp(`^/api/elections/${uuid}(?:/(stats|results|ledger|audit|participants|lifecycle))?$`);
const invitePath = new RegExp(`^/api/elections/${uuid}/participants/sms-invite$`);
const resendPath = new RegExp(`^/api/elections/${uuid}/participants/${uuid}/resend$`);

export function isMigratedAwsApi(pathname: string, method: string): boolean {
  if (pathname === "/api/auth/provider" || pathname === "/api/v1/health") {
    return method === "GET" || method === "HEAD";
  }
  if (pathname === "/api/aws-auth" || pathname.startsWith("/api/aws-auth/")) return true;
  if (pathname === "/api/auth/me") return method === "GET" || method === "PATCH";
  if (pathname === "/api/auth/status") return method === "GET";
  if (["/api/vote/email/request","/api/vote/email/verify","/api/vote/email/logout"].includes(pathname))
    return method === "POST";
  if (pathname === "/api/credits" || pathname === "/api/admin/members") return method === "GET";
  if (pathname === "/api/contacts") return ["GET","POST","PATCH","DELETE"].includes(method);
  if (pathname === "/api/admin/credits/grant") return method === "POST";
  if (pathname === "/api/elections/public-summary") return method === "GET";
  if (pathname === "/api/elections") return method === "GET" || method === "POST";
  if (pathname === "/api/vote/link") return method === "GET" || method === "POST";
  if (["/api/vote", "/api/vote/audit", "/api/vote/otp", "/api/vote/code",
    "/api/vote/code/status", "/api/vote/resend", "/api/vote/objection"].includes(pathname))
    return method === "POST";
  if (invitePath.test(pathname)) return method === "GET" || method === "POST";
  if (resendPath.test(pathname)) return method === "POST";
  const emailInvitePath = new RegExp(`^/api/elections/${uuid}/participants/invite$`);
  if (emailInvitePath.test(pathname)) return method === "POST";
  const titlePath=new RegExp(`^/api/elections/${uuid}/sms-title$`);
  const receiptBundlePath=new RegExp(`^/api/elections/${uuid}/receipt-bundle$`);
  if(titlePath.test(pathname))return method==="PATCH";
  if(receiptBundlePath.test(pathname))return method==="POST";
  const match = pathname.match(electionPath);
  if (!match) return false;
  switch (match[1]) {
    case undefined: return method === "GET" || method === "PATCH";
    case "stats":
    case "results":
    case "ledger":
    case "participants": return method === "GET";
    case "audit": return method === "GET" || method === "POST";
    case "lifecycle": return method === "POST";
    default: return false;
  }
}

export function allowAwsApi(mode: AwsBackendMode, pathname: string, method: string) {
  if (mode === "legacy") return true;
  if (pathname === "/api/auth/provider") return true;
  if (mode === "misconfigured") return false;
  return isMigratedAwsApi(pathname, method);
}
