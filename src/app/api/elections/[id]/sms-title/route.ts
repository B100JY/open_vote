import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { requireElectionActor, canActorManageElection } from "@/lib/aws/election-authority";
import { getAwsPool } from "@/lib/aws/db";
import { ELECTION_UUID } from "@/lib/aws/election-store";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { checkSmsTitle } from "@/lib/sms-title";
import { canManageElection, requireVoteCreator } from "@/lib/supabase/auth";
import { getServiceSupabase } from "@/lib/supabase/server";
import { normalizeElection } from "@/lib/utils";

export const dynamic = "force-dynamic";

/** 안내 문자 제목만 바꾼다(생성자 본인 또는 관리자). 빈 값이면 기본 제목으로 돌아간다. */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  if(getAwsBackendMode()!=="legacy"){
    try{
      const actor=await requireElectionActor(request,{mutation:true});
      if(!actor.ok)return jsonError(actor.message,actor.status,actor.error);
      const {id}=await context.params;
      if(!ELECTION_UUID.test(id))return jsonError("선거 정보를 찾을 수 없습니다.",404);
      const body=(await request.json().catch(()=>({}))) as Record<string,unknown>;
      const title=checkSmsTitle(body.smsTitle);
      if(!title.ok)return jsonError(title.message,400,"invalid_sms_title");
      const db=getAwsPool();
      const {rows:existing}=await db.query<{created_by:string|null;status:string}>(
        "SELECT created_by::text,status FROM app_open_vote.elections WHERE id=$1::uuid",[id]);
      if(!existing[0])return jsonError("선거 정보를 찾을 수 없습니다.",404);
      if(!canActorManageElection(actor,existing[0].created_by))
        return jsonError("이 선거를 변경할 권한이 없습니다.",403,"forbidden");
      if(existing[0].status==="closed")return jsonError("종료된 선거는 바꿀 수 없습니다.",409,"election_closed");
      const {rows:updated}=await db.query<Record<string,unknown>>(
        `UPDATE app_open_vote.elections SET sms_title=$2::text,updated_at=now()
          WHERE id=$1::uuid AND status<>'closed' RETURNING *`,[id,title.value]);
      if(!updated[0])return jsonError("종료된 선거는 바꿀 수 없습니다.",409,"election_closed");
      return NextResponse.json({election:normalizeElection(updated[0] as Parameters<typeof normalizeElection>[0])},
        {headers:{"Cache-Control":"private, no-store"}});
    }catch{
      return jsonError("문자 제목을 저장하지 못했습니다.",503);
    }
  }
  const auth = await requireVoteCreator(request);
  if (!auth.ok) return jsonError(auth.message, auth.status, auth.error);

  const { id } = await context.params;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const title = checkSmsTitle(body.smsTitle);
  if (!title.ok) return jsonError(title.message, 400, "invalid_sms_title");

  const supabase = getServiceSupabase();
  const { data: existing } = await supabase.from("elections").select("id, created_by, status").eq("id", id).maybeSingle();
  if (!existing) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
  if (!canManageElection(auth, existing.created_by)) return jsonError("이 선거를 변경할 권한이 없습니다.", 403, "forbidden");
  if (existing.status === "closed") return jsonError("종료된 선거는 바꿀 수 없습니다.", 409, "election_closed");

  const { data, error } = await supabase
    .from("elections")
    .update({ sms_title: title.value })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) return jsonError("문자 제목을 저장하지 못했습니다.", 500, error?.message);
  return NextResponse.json({ election: normalizeElection(data) });
}
