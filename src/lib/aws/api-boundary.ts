import type { AwsBackendMode } from "./backend-mode";

/**
 * AWS 독립 전환 동안 서버 API의 명시적 허용 목록.
 * 나머지 라우트는 기존 Supabase 서비스 DB를 참조할 수 있으므로 즉시 503으로 차단한다.
 * 프런트엔드 페이지/정적 파일은 검사하지 않는다.
 */
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const electionPath = new RegExp(`^/api/elections/${uuid}(?:/(stats|results|ledger|audit|participants|lifecycle))?$`);

export function isMigratedAwsApi(pathname: string, method: string): boolean {
  if (pathname === "/api/auth/provider" || pathname === "/api/v1/health") {
    return method === "GET" || method === "HEAD";
  }
  if (pathname === "/api/aws-auth" || pathname.startsWith("/api/aws-auth/")) return true;
  if (pathname === "/api/auth/me") return method === "GET" || method === "PATCH";
  if (pathname === "/api/credits" || pathname === "/api/admin/members") return method === "GET";
  if (pathname === "/api/admin/credits/grant") return method === "POST";
  if (pathname === "/api/elections/public-summary") return method === "GET";
  if (pathname === "/api/elections") return method === "GET" || method === "POST";
  if (pathname === "/api/vote/link") return method === "GET" || method === "POST";
  if (["/api/vote", "/api/vote/audit", "/api/vote/otp", "/api/vote/code",
    "/api/vote/code/status"].includes(pathname)) return method === "POST";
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
  if (pathname === "/api/auth/provider") return true; // 자체적으로 503 설정 오류를 반환
  if (mode === "misconfigured") return false;
  return isMigratedAwsApi(pathname, method);
}
