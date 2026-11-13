import { NextResponse, type NextRequest } from "next/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { allowAwsApi } from "@/lib/aws/api-boundary";

/**
 * AWS 독립 모드에서는 이전하지 않은 API가 공유 Supabase에 연결되지 않도록 차단.
 * legacy 운영 경로는 그대로 허용한다. UI 페이지와 정적 자산은 이 Proxy 대상이 아니다.
 */
export function proxy(request: NextRequest) {
  const mode = getAwsBackendMode();
  const { pathname } = request.nextUrl;
  if (allowAwsApi(mode, pathname, request.method)) return NextResponse.next();
  return NextResponse.json({
    error: mode === "misconfigured" ? "auth_mode_invalid" : "aws_route_not_migrated",
    message: "이 기능의 독립 서버 이전이 완료되지 않았습니다.",
  }, {
    status: 503,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export const config = { matcher: "/api/:path*" };
