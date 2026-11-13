import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsPool } from "@/lib/aws/db";
import { queueAwsVoteInvites } from "@/lib/aws/sms-invites";
import { NextResponse } from "next/server";
import { getClientIp, jsonError } from "@/lib/api-response";
import { checkRateLimit, recordFailedAttempt } from "@/lib/rate-limit";
import { getVoteLinkBaseUrl, sendVoteInviteSms } from "@/lib/sms-invite";
import { getServiceDbSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// 명부에 있는지·포인트가 있는지를 응답으로 알려 주면 남의 번호가 그 단체 명부에 있는지 떠볼 수 있다.
// 그래서 결과와 상관없이 같은 문구를 돌려준다.
const UNIFORM_MESSAGE =
  "요청을 접수했습니다. 재발송이 가능한 경우에만 안내 문자가 전송됩니다. 문자가 오지 않으면 선거 관리자에게 문의해 주세요.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 유권자 본인 재발송(코드 분실). 1인 1회, 비용은 선거 생성자 포인트에서 1인 단가만큼 차감.
 * 새 링크·코드를 보내므로 예전 링크·코드는 무효가 된다. 문자가 나가지 않으면 환불한다.
 */
export async function POST(request: Request) {
  const ipAddress = getClientIp(request);
  const endpoint = "vote_self_resend";
  try {
    const limit = await checkRateLimit(ipAddress, endpoint);
    if (limit.blocked) {
      return jsonError(`요청이 많아 ${limit.remainingSeconds}초 뒤에 다시 시도해 주세요.`, 429, "rate_limit_exceeded");
    }
    // 성공·실패와 상관없이 모든 요청을 센다(번호 떠보기·문자 폭탄 방지)
    await recordFailedAttempt(ipAddress, endpoint);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const electionId = typeof body.electionId === "string" ? body.electionId.trim() : "";
    const phone = typeof body.phone === "string" ? body.phone.replace(/[^0-9]/g, "") : "";
    if (!UUID.test(electionId) || !/^01[0-9]{8,9}$/.test(phone)) {
      return jsonError("휴대폰 번호를 확인해 주세요.", 400, "invalid_phone");
    }

    const mode=getAwsBackendMode();
    if(mode!=="legacy"){
      // 명부·잔액·발송 가능 여부는 외부 응답으로 공개하지 않는다.
      if(mode==="aws"){
        const {rows}=await getAwsPool().query<{id:string}>(
          `SELECT id::text FROM app_open_vote.voter_registry
            WHERE election_id=$1::uuid AND phone=$2::text
              AND NOT has_voted AND NOT self_resend_used LIMIT 1`,
          [electionId,phone],
        );
        if(rows[0]){
          await queueAwsVoteInvites({
            electionId,voterIds:[rows[0].id],kind:"self",actorId:null,
            format:"standard",baseUrl:getVoteLinkBaseUrl(request),
          });
        }
      }
      return NextResponse.json({message:UNIFORM_MESSAGE},
        {headers:{"Cache-Control":"private, no-store"}});
    }
    const supabase = getServiceDbSupabase();
    const { data: voter, error } = await supabase.from("voter_registry").select("id").eq("election_id",electionId).eq("phone",phone).eq("has_voted",false).eq("self_resend_used",false).maybeSingle();
    if (error || !voter) {
      return NextResponse.json({ message: UNIFORM_MESSAGE });
    }

    await sendVoteInviteSms({
      electionId,
      baseUrl: getVoteLinkBaseUrl(request),
      voterIds: [voter.id],
      actorId: "voter_self_resend",
      kind: "self",
    }).catch(() => null);

    return NextResponse.json({ message: UNIFORM_MESSAGE });
  } catch {
    return NextResponse.json({ message: UNIFORM_MESSAGE });
  }
}
