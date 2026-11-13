import { readAwsEmailSession } from "@/lib/aws/email-voter";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { canManageElection, getRequestMember } from "@/lib/supabase/auth";
import { getServiceSupabase } from "@/lib/supabase/server";
import type { ElectionStatus } from "@/lib/types";
import { normalizeElection } from "@/lib/utils";
import { canViewElection, canViewPrivateElection, grantElectionView, electionForViewer } from "@/lib/election-view-access";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { requireElectionActor } from "@/lib/aws/election-authority";
import { getAwsRequestMember } from "@/lib/aws/request-member";
import { ELECTION_UUID, readAwsElectionDetail, updateAwsElectionStatus } from "@/lib/aws/election-store";
import { awsCanViewContent, awsCanViewPrivate } from "@/lib/aws/election-visibility";

export const dynamic = "force-dynamic";

const statuses = new Set<ElectionStatus>(["draft", "active", "paused", "closed"]);

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const mode = getAwsBackendMode();
    if (mode === "misconfigured") return jsonError("인증 설정을 확인할 수 없습니다.", 503);
    if (mode === "aws") {
      if (!ELECTION_UUID.test(id)) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
      const detail = await readAwsElectionDetail(id);
      if (!detail) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
      const e = detail.election;
      const actorMember = request.headers.has("cookie") ? await getAwsRequestMember(request) : null;
      const actor = actorMember
        ? { userId: actorMember.authUserId, isAdmin: actorMember.member.role === "admin" } : null;
      const policy = {
        id,
        created_by: typeof e.created_by === "string" ? e.created_by : null,
        content_restricted: e.content_restricted !== false,
      };
      if (e.trashed_at || !["active", "closed"].includes(String(e.status))) {
        if (!actor || !(actor.isAdmin || actor.userId === policy.created_by)) {
          return jsonError("선거 정보를 찾을 수 없습니다.", 404);
        }
      }
      const emailSession = e.auth_mode === "email_link" ? await readAwsEmailSession(request,id) : null;
      if (!awsCanViewContent(request, policy, actor) && !emailSession) {
        return NextResponse.json({ restricted: true, election: {
          id, name: e.name, content_restricted: true,
          auth_mode: ["sms_token","email_link","member_session"].includes(String(e.auth_mode))
            ? e.auth_mode : null,
        } }, { headers: { "Cache-Control": "private, no-store" } });
      }
      const privateAccess = Boolean(emailSession) || awsCanViewPrivate(request, policy, actor);
      const election = normalizeElection(privateAccess || e.description_public === true
        ? e : { ...e, description: null });
      const response = NextResponse.json({
        can_verify: e.description_public === true || privateAccess,
        election,
        cast_count: detail.castCount, voter_count: detail.voterCount,
      }, { headers: { "Cache-Control": "private, no-store" } });
      return privateAccess ? grantElectionView(response, id) : response;
    }
    const supabase = getServiceSupabase();
    await supabase.rpc("close_expired_elections");
    const { data, error } = await supabase
      .from("elections")
      .select("*")
      .eq("id", id)
      .single();

    if (error || !data) {
      return jsonError("선거 정보를 찾을 수 없습니다.", 404, error?.message);
    }
    if (data.trashed_at || !["active", "closed"].includes(data.status)) {
      const user = await getRequestMember(request);
      if (!user || !["admin","creator"].includes(user.member.role) || !canManageElection({ user, isAdmin: user.member.role === "admin" },data.created_by)) {
        return jsonError("선거 정보를 찾을 수 없습니다.",404);
      }
    }

    if (!await canViewElection(request, data)) {
      return NextResponse.json({restricted:true,election:{id:data.id,name:data.name,content_restricted:true,auth_mode: ["sms_token", "email_link", "member_session"].includes(data.auth_mode ?? "") ? data.auth_mode : null}},{headers:{"Cache-Control":"private, no-store"}});
    }
    // 집계 수치만 노출한다(익명성 유지: 표 내용/후보별 득표 비노출).
    //  - cast_count : 총 투표수(ballots) — 연동 앱의 "수정/삭제 가능" 판단에 사용.
    //  - voter_count: 명부 규모(voter_registry).
    const [{ count: castCount }, { count: voterCount }] = await Promise.all([
      supabase.from("ballots").select("id", { count: "exact", head: true }).eq("election_id", id),
      supabase.from("voter_registry").select("id", { count: "exact", head: true }).eq("election_id", id),
    ]);

    const privateAccess = await canViewPrivateElection(request,data);
    const response = NextResponse.json({
      can_verify: data.description_public === true || privateAccess,
      election: normalizeElection(await electionForViewer(request,data)),
      cast_count: castCount ?? 0,
      voter_count: voterCount ?? 0,
    }, { headers: { "Cache-Control": "private, no-store" } });
    return privateAccess ? grantElectionView(response, id) : response;
  } catch (error) {
    return jsonError(
      getAwsBackendMode() === "aws" ? "선거 정보를 불러오지 못했습니다." : error instanceof Error ? error.message : "선거 정보를 불러오지 못했습니다.",
      500,
    );
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireElectionActor(request, { mutation: true });
    if (!auth.ok) {
      return jsonError(auth.message, auth.status, auth.error);
    }

    const { id } = await context.params;
    const body = (await request.json()) as Record<string, unknown>;
    const statusValue = typeof body.status === "string" ? body.status : "";

    if (!statuses.has(statusValue as ElectionStatus)) {
      return jsonError("변경할 수 없는 선거 상태입니다.");
    }

    const status = statusValue as ElectionStatus;
    const mode = getAwsBackendMode();
    if (mode === "aws") {
      if (!ELECTION_UUID.test(id)) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
      const changed = await updateAwsElectionStatus(id, { userId: auth.userId, isAdmin: auth.isAdmin }, status);
      if (!changed.ok) return jsonError(changed.message, changed.status, changed.code);
      return NextResponse.json({ election: normalizeElection(changed.election) });
    }
    const supabase = getServiceSupabase();

    // 관리자는 모든 선거를, 투표 생성자는 자신이 만든 선거만 변경할 수 있습니다.
    const { data: existing, error: existingError } = await supabase
      .from("elections")
      .select("id, created_by")
      .eq("id", id)
      .single();

    if (existingError || !existing) {
      return jsonError("선거 정보를 찾을 수 없습니다.", 404, existingError?.message);
    }

    if (!auth.isAdmin && auth.userId !== existing.created_by) {
      return jsonError("이 선거를 변경할 권한이 없습니다.", 403, "forbidden");
    }

    const { data, error } = await supabase
      .from("elections")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("*")
      .single();

    if (error?.code === "23514") {
      // guard_election_status 트리거: 종료 후 재개, 준비중으로 되돌리기
      return jsonError(error.message, 409, "invalid_status_transition");
    }

    if (error || !data) {
      return jsonError("선거 상태를 변경하지 못했습니다.", 500, error?.message);
    }

    await supabase.from("audit_logs").insert({
      event_type: "election_status_changed",
      election_id: id,
      details: {
        status,
        actor: auth.userId,
        changed_at: new Date().toISOString(),
      },
    });

    return NextResponse.json({ election: normalizeElection(data) });
  } catch (error) {
    return jsonError(
      getAwsBackendMode() === "aws" ? "선거 상태를 변경하지 못했습니다." : error instanceof Error ? error.message : "선거 상태를 변경하지 못했습니다.",
      500,
    );
  }
}
