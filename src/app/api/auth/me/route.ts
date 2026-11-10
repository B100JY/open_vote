import { NextResponse } from "next/server";
import { getRequestMember } from "@/lib/supabase/auth";
import { normalizeDisplayName } from "@/lib/member-fields";
import type { Member } from "@/lib/standalone-members";
import { getServiceDbSupabase } from "@/lib/supabase/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsRequestMember } from "@/lib/aws/request-member";
import { getAwsPool } from "@/lib/aws/db";
import { isSameOriginMutation } from "@/lib/aws/origin-guard";

export const dynamic = "force-dynamic";

/** 운영에서 사용 중인 설정 화면 JSON 계약. */
function memberBody(member: Member, googleLinked: boolean, displayName?: string) {
  const { id, email, display_name, role, email_verified } = member;
  return {
    member: {
      id,
      email,
      display_name: displayName ?? display_name,
      role,
      email_verified,
      google_linked: googleLinked,
    },
  };
}

export async function GET(request: Request) {
  const mode = getAwsBackendMode();
  if (mode === "misconfigured") return NextResponse.json({ error: "인증 전환 설정 오류" }, { status: 503 });
  if (mode === "aws") {
    try {
      const user = await getAwsRequestMember(request);
      if (!user) return NextResponse.json({ error: "모아이투표 계정 로그인이 필요합니다." }, { status: 401 });
      return NextResponse.json(memberBody(user.member, user.googleLinked), {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return NextResponse.json({ error: "모아이투표 회원 정보를 확인할 수 없습니다." }, { status: 503 });
    }
  }
  const user = await getRequestMember(request);
  if (!user) return NextResponse.json({ error: "모아이투표 계정 로그인이 필요합니다." }, { status: 401 });
  return NextResponse.json(memberBody(
    user.member, typeof user.user.app_metadata?.google_sub === "string",
  ), { headers: { "Cache-Control": "no-store" } });
}

/** 개인 설정: 표시 이름만 변경. 사용자 ID·권한·메일 수정 금지. */
export async function PATCH(request: Request) {
  const mode = getAwsBackendMode();
  if (mode === "misconfigured") return NextResponse.json({ error: "인증 전환 설정 오류" }, { status: 503 });
  if (mode === "aws" && !isSameOriginMutation(request)) {
    return NextResponse.json({ error: "요청 출처를 확인할 수 없습니다." }, { status: 403 });
  }

  let user: Awaited<ReturnType<typeof getAwsRequestMember>> | Awaited<ReturnType<typeof getRequestMember>>;
  try {
    user = mode === "aws"
      ? await getAwsRequestMember(request)
      : await getRequestMember(request);
  } catch {
    return NextResponse.json({ error: "회원 인증 정보를 확인할 수 없습니다." }, { status: 503 });
  }
  if (!user) return NextResponse.json({ error: "모아이투표 계정 로그인이 필요합니다." }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  const name = normalizeDisplayName(body?.displayName);
  if (!name) return NextResponse.json({ error: "이름은 2자 이상 60자 이하로 입력해 주세요." }, { status: 400 });

  try {
    if (mode === "aws") {
      if (!("authUserId" in user)) throw new Error("AUTH_MODE_MISMATCH");
      const changed = await getAwsPool().query(
        "UPDATE app_open_vote.members SET display_name=$1,updated_at=now() WHERE id=$2::uuid AND auth_user_id=$3::uuid RETURNING id",
        [name, user.member.id, user.authUserId],
      );
      if (changed.rowCount !== 1) throw new Error("MEMBER_NOT_FOUND");
    } else {
      const { error } = await getServiceDbSupabase()
        .from("members")
        .update({ display_name: name })
        .eq("id", user.member.id);
      if (error) throw new Error("UPDATE_FAILED");
    }
  } catch {
    return NextResponse.json({ error: "이름을 저장하지 못했습니다." }, { status: 500 });
  }

  const googleLinked = "authUserId" in user
    ? user.googleLinked
    : typeof user.user.app_metadata?.google_sub === "string";
  return NextResponse.json(memberBody(user.member, googleLinked, name), {
    headers: { "Cache-Control": "no-store" },
  });
}
