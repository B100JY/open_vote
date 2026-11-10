import { NextResponse } from "next/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";

export const dynamic = "force-dynamic";

/** UI가 서버의 로그인 제공자만 판별. 환경변수나 인증 토큰은 노출하지 않는다. */
export async function GET() {
  const mode = getAwsBackendMode();
  return NextResponse.json({ mode }, {
    status: mode === "misconfigured" ? 503 : 200,
    headers: { "Cache-Control": "private, no-store" },
  });
}
