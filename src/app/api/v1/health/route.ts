import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** AWS 앱 계약: DB 연결 확인을 포함하고 비밀값·내부 구조는 출력하지 않는다. */
export async function GET() {
  try {
    const { getAwsPool } = await import("@/lib/aws/db");
    await getAwsPool().query("SELECT 1");
    return NextResponse.json(
      { ok: true, version: process.env.RELEASE ?? "local" },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { ok: false },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
