import { readAwsEmailSession } from "./email-voter";
import "server-only";
import { NextResponse } from "next/server";
import { getAwsPool } from "./db";
import { getAwsRequestMember } from "./request-member";
import { getVoterCodePepper } from "@/lib/voter-code";
import { validViewToken, viewCookieName } from "@/lib/election-view-token";

const ID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

export async function requireAwsElectionView(request: Request, electionId: string) {
  if (!ID.test(electionId)) return NextResponse.json(
    { message: "투표를 찾을 수 없습니다." }, { status: 404 },
  );
  const { rows } = await getAwsPool().query<{
    id: string;
    created_by: string | null;
    content_restricted: boolean;
    trashed_at: Date | null;
  }>(`SELECT id::text, created_by::text, content_restricted, trashed_at
       FROM app_open_vote.elections WHERE id=$1::uuid`, [electionId]);
  const e = rows[0];
  if (!e || e.trashed_at) return NextResponse.json(
    { message: "투표를 찾을 수 없습니다." }, { status: 404 },
  );
  if (e.content_restricted === false) return null;

  const secret = getVoterCodePepper();
  if (secret) {
    const name = viewCookieName(electionId);
    const cookie = (request.headers.get("cookie") ?? "")
      .split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="))
      ?.slice(name.length + 1) ?? "";
    if (validViewToken(cookie, electionId, secret)) return null;
  }

  const member = await getAwsRequestMember(request);
  if (member && (member.member.role === "admin" || member.authUserId === e.created_by)) return null;
  if (await readAwsEmailSession(request,electionId)) return null;

  // 미검증 이메일·기존 공유 Supabase Bearer로 선거 내용 열람 허용 금지.
  return NextResponse.json({
    message: "문자로 받은 투표 링크를 열거나 투표 코드를 입력해주세요.",
    error: "vote_access_required",
  }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
}
