import { NextResponse } from "next/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { isSameOriginMutation } from "@/lib/aws/origin-guard";
import { queueAwsEmailVoter } from "@/lib/aws/email-voter";
import { getClientIp } from "@/lib/api-response";
import { checkRateLimit, recordFailedAttempt } from "@/lib/rate-limit";

export const dynamic="force-dynamic";
export async function POST(request:Request){
  if(getAwsBackendMode()!=="aws")return NextResponse.json({message:"이메일 인증 설정을 확인해주세요."},{status:503});
  if(!isSameOriginMutation(request))return NextResponse.json({message:"요청 출처가 올바르지 않습니다."},{status:403});
  try{
    const ip=getClientIp(request);
    if((await checkRateLimit(ip,"email_magic_request")).blocked)
      return NextResponse.json({message:"요청이 너무 많습니다. 잠시 후 다시 시도해주세요."},{status:429});
    await recordFailedAttempt(ip,"email_magic_request");
    const body=(await request.json()) as Record<string,unknown>;
    const electionId=typeof body.electionId==="string"?body.electionId.trim():"";
    const email=typeof body.email==="string"?body.email.trim():"";
    const baseUrl=process.env.VOTE_LINK_BASE_URL||process.env.NEXT_PUBLIC_APP_URL||new URL(request.url).origin;
    const result=await queueAwsEmailVoter(electionId,email,baseUrl);
    if(!result.ok)return NextResponse.json({
      message:result.status===503?"이메일 인증을 사용할 수 없습니다.":result.error==="invalid_email"?"올바른 이메일을 입력해주세요.":"선거 정보를 확인해주세요.",
    },{status:result.status});
    // 명부 등재 여부·이미 전송중 여부를 무관하게 동일한 공개 응답.
    return NextResponse.json({message:"등록된 이메일이면 인증 링크를 발송 대기열에 접수합니다."},
      {status:202,headers:{"Cache-Control":"private, no-store"}});
  }catch{
    return NextResponse.json({message:"인증 요청을 처리하지 못했습니다."},{status:503});
  }
}
