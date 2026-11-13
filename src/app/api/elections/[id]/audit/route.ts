import { readAwsEmailSession } from "@/lib/aws/email-voter";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsPool } from "@/lib/aws/db";
import { ELECTION_UUID } from "@/lib/aws/election-store";
import { getAwsRequestMember } from "@/lib/aws/request-member";
import { requireAwsElectionView } from "@/lib/aws/election-view";
import { awsCanViewPrivate } from "@/lib/aws/election-visibility";
import { requireElectionActor } from "@/lib/aws/election-authority";
import { publicAwsAudit, initializeAwsAudit, awsAuditBundle } from "@/lib/aws/audit-store";
import { NextResponse } from "next/server";
import { publicAudit, initializeAudit, auditBundle } from "@/lib/native-audit-server";
import { HEX, verifyBundle } from "@/lib/native-audit";
import { getServiceDbSupabase } from "@/lib/supabase/server";
import { canManageElection, requireVoteCreator } from "@/lib/supabase/auth";
import { requireElectionView } from "@/lib/election-view-access";

export const dynamic = "force-dynamic";
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const mode = getAwsBackendMode();
    if (mode === "misconfigured") return NextResponse.json({ message: "인증 설정 오류" }, { status: 503 });
    if (mode === "aws") return await getAwsAuditResponse(request, id);
    const denied = await requireElectionView(request, id, true);
    if (denied) return denied;
    const { data: election, error: electionError } = await getServiceDbSupabase().from("elections").select("status").eq("id",id).maybeSingle();
    if(electionError || !election || !["active","closed","paused"].includes(election.status)) return NextResponse.json({message:"선거를 찾을 수 없습니다."},{status:404});
    const url = new URL(request.url), c = url.searchParams.get("commitment");
    if (c && !HEX.test(c)) return NextResponse.json({ message: "약정 형식 오류" }, { status: 400 });
    if (url.searchParams.has("bundle")) {
      const bundle = await auditBundle(id);
      const report = await verifyBundle(bundle);
      return NextResponse.json({ ...bundle, report }, { headers: { "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="moai-audit-${id}.json"` } });
    }
    const data = await publicAudit(id, c ?? undefined);
    if (url.searchParams.has("checkpoint") && data) return NextResponse.json(data, {headers:{"Content-Disposition":`attachment; filename="moai-checkpoint-${id}.json"`,"Cache-Control":"no-store"}});
    if (url.searchParams.has("manifest") && data) return NextResponse.json(data.manifest, {headers:{"Content-Disposition":`attachment; filename="moai-manifest-${id}.json"`,"Cache-Control":"no-store"}});
    return NextResponse.json(data ?? { legacy: true }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ message: "감사 자료를 준비하지 못했습니다. 잠시 후 다시 확인해주세요." }, { status: 503 }); }
}
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    if (getAwsBackendMode() === "misconfigured") return NextResponse.json({ message: "인증 설정 오류" }, { status: 503 });
    if (getAwsBackendMode() === "aws") return await setupAwsAuditResponse(request, (await ctx.params).id);
    const auth = await requireVoteCreator(request);
    if (!auth.ok) return NextResponse.json({ message: auth.message }, { status: auth.status });
    const { id } = await ctx.params;
    const { data, error } = await getServiceDbSupabase().from("elections").select("created_by").eq("id", id).maybeSingle();
    if (error || !data || !canManageElection(auth, data.created_by)) return NextResponse.json({ message: "권한이 없습니다." }, { status: 403 });
    const body = await request.json();
    return NextResponse.json({ manifest: await initializeAudit(id, body.smsRequired === true) });
  } catch { return NextResponse.json({ message: "표가 없는 선거에서만 감사 설정을 고정할 수 있습니다. 서명키와 명부를 확인해주세요." }, { status: 409 }); }
}

async function getAwsAuditResponse(request: Request, id: string) {
  if (!ELECTION_UUID.test(id)) return NextResponse.json({ message: "선거를 찾을 수 없습니다." }, { status: 404 });
  const denied = await requireAwsElectionView(request, id);
  if (denied) return denied;
  const { rows } = await getAwsPool().query<{
    status: string; description_public: boolean;
    created_by: string | null; content_restricted: boolean;
  }>(
    "SELECT status,description_public,created_by::text,content_restricted FROM app_open_vote.elections WHERE id=$1::uuid",
    [id],
  );
  const election = rows[0];
  if (!election || !["active", "closed", "paused"].includes(election.status))
    return NextResponse.json({ message: "선거를 찾을 수 없습니다." }, { status: 404 });
  if (!election.description_public) {
    const member = request.headers.has("cookie") ? await getAwsRequestMember(request) : null;
    const actor = member
      ? { userId: member.authUserId, isAdmin: member.member.role === "admin" } : null;
    if (!awsCanViewPrivate(request, { id, ...election }, actor) &&
        !await readAwsEmailSession(request,id))
      return NextResponse.json({
        message: "문자로 받은 투표 링크를 열거나 투표 코드를 입력해주세요.",
        error: "vote_access_required",
      }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  const url = new URL(request.url);
  const commitment = url.searchParams.get("commitment");
  if (commitment && !HEX.test(commitment))
    return NextResponse.json({ message: "약정 형식 오류" }, { status: 400 });
  if (url.searchParams.has("bundle")) {
    const bundle = await awsAuditBundle(id);
    const report = await verifyBundle(bundle);
    return NextResponse.json({ ...bundle, report }, {
      headers: { "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="moai-audit-${id}.json"` },
    });
  }
  const data = await publicAwsAudit(id, commitment ?? undefined);
  if (url.searchParams.has("checkpoint") && data)
    return NextResponse.json(data, {
      headers: { "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="moai-checkpoint-${id}.json"` },
    });
  if (url.searchParams.has("manifest") && data)
    return NextResponse.json(data.manifest, {
      headers: { "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="moai-manifest-${id}.json"` },
    });
  return NextResponse.json(data ?? { legacy: true }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

async function setupAwsAuditResponse(request: Request, id: string) {
  const actor = await requireElectionActor(request, { mutation: true });
  if (!actor.ok) return NextResponse.json({ message: actor.message }, { status: actor.status });
  if (!ELECTION_UUID.test(id))
    return NextResponse.json({ message: "선거를 찾을 수 없습니다." }, { status: 404 });
  const { rows } = await getAwsPool().query<{ created_by: string | null }>(
    "SELECT created_by::text FROM app_open_vote.elections WHERE id=$1::uuid", [id],
  );
  if (!rows[0] || (!actor.isAdmin && rows[0].created_by !== actor.userId))
    return NextResponse.json({ message: "권한이 없습니다." }, { status: 403 });
  const body = (await request.json()) as Record<string, unknown>;
  return NextResponse.json({ manifest: await initializeAwsAudit(id, body.smsRequired === true) });
}
