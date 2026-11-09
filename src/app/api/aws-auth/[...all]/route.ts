import { NextResponse, type NextRequest } from "next/server";
import { toNextJsHandler } from "better-auth/next-js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 새 AWS 인증 스테이징 경로. 운영 전환 전 기본 404, 현행 /api/auth/* 경로는 유지. */
async function handle(request: NextRequest, method: "GET" | "POST") {
  if (process.env.VOTE_AWS_AUTH_PREVIEW !== "true") {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { getAwsAuth } = await import("@/lib/aws/auth");
  const handler = toNextJsHandler(getAwsAuth());
  return handler[method](request);
}

export async function GET(request: NextRequest) {
  return handle(request, "GET");
}

export async function POST(request: NextRequest) {
  return handle(request, "POST");
}
