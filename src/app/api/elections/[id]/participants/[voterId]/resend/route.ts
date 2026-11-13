import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { requireElectionActor, canActorManageElection } from "@/lib/aws/election-authority";
import { ELECTION_UUID } from "@/lib/aws/election-store";
import { getAwsPool } from "@/lib/aws/db";
import { queueAwsVoteInvites } from "@/lib/aws/sms-invites";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { parseSmsFormat } from "@/lib/sms-format";
import { getVoteLinkBaseUrl, sendVoteInviteSms } from "@/lib/sms-invite";
import { canManageElection, requireVoteCreator } from "@/lib/supabase/auth";
import { getServiceDbSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 생성자(또는 관리자)가 유권자 한 명에게 새 링크·코드를 다시 보낸다. 유권자당 최대 5회.
 * 1인 단가만큼 생성자 포인트에서 차감하고, 문자가 나가지 않으면 환불한다.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string; voterId: string }> }) {
  if (getAwsBackendMode() !== "legacy") {
    const actor=await requireElectionActor(request,{mutation:true});
    if (!actor.ok) return jsonError(actor.message,actor.status,actor.error);
    const {id,voterId}=await context.params;
    if (!ELECTION_UUID.test(id) || !ELECTION_UUID.test(voterId))
      return jsonError("유권자 정보를 찾을 수 없습니다.",404);
    const { rows }=await getAwsPool().query<{created_by:string|null}>(
      "SELECT created_by::text FROM app_open_vote.elections WHERE id=$1::uuid",[id]);
    if (!rows[0] || !canActorManageElection(actor,rows[0].created_by))
      return jsonError("이 선거를 관리할 권한이 없습니다.",403,"forbidden");
    const body=(await request.json().catch(()=>({}))) as Record<string,unknown>;
    const format=parseSmsFormat(body.format);
    if (!format) return jsonError("문자 형식을 확인해주세요.",400);
    const queued=await queueAwsVoteInvites({
      electionId:id,actorId:actor.userId,
      baseUrl:getVoteLinkBaseUrl(request),
      voterIds:[voterId],kind:"admin",format,
      smsTitle:typeof body.smsTitle==="string"?body.smsTitle:undefined,
    });
    if (!queued.ok) return jsonError(queued.message,queued.status,queued.error);
    if (!queued.queued) return jsonError("재발송할 수 있는 대상이 없습니다.",409);
    return NextResponse.json({success:true,queued:queued.queued,
      resendCount:queued.resendCount,cost:0,reserved:queued.reserved,refunded:0,
      message:"문자 발송 대기열에 접수되었습니다. 발송 확인 전에는 재요청하지 마세요."},
      {status:202,headers:{"Cache-Control":"private, no-store"}});
  }
  const auth = await requireVoteCreator(request);
  if (!auth.ok) return jsonError(auth.message, auth.status, auth.error);

  const { id, voterId } = await context.params;
  const supabase = getServiceDbSupabase();
  const { data: election } = await supabase.from("elections").select("id, created_by").eq("id", id).maybeSingle();
  if (!election) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
  if (!canManageElection(auth, election.created_by)) return jsonError("이 선거를 관리할 권한이 없습니다.", 403, "forbidden");

  const body = await request.json().catch(() => ({}));
  const format = parseSmsFormat(body.format);
  if (!format) return jsonError("문자 형식을 확인해주세요.",400);
  const actor = auth.user.user.id;
  const sent = await sendVoteInviteSms({
    electionId: id,
    baseUrl: getVoteLinkBaseUrl(request),
    voterIds: [voterId],
    actorId: actor,
    kind: "admin", format,
    smsTitle: typeof body.smsTitle === "string" ? body.smsTitle : undefined,
  });

  if (!sent.ok) return jsonError(sent.message,sent.status,sent.error);
  if (sent.summary.sent === 0 || sent.summary.uncertain) return jsonError(sent.summary.stopped ?? "문자를 보내지 못해 예약 포인트를 반환했습니다.",502,"send_failed");

  return NextResponse.json({
    success: true,
    resendCount: sent.summary.resendCount ?? null,
    cost: sent.summary.cost,
    refunded: sent.summary.refunded,
    message: "새 투표 문자를 보냈습니다. 예전 링크·코드는 더 쓸 수 없습니다.",
  });
}
