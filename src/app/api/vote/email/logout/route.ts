import { NextResponse } from "next/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { isSameOriginMutation } from "@/lib/aws/origin-guard";
import { revokeAwsEmailSession, emailCookieName } from "@/lib/aws/email-voter";
import { ELECTION_UUID } from "@/lib/aws/election-store";

export const dynamic="force-dynamic";
export async function POST(request:Request){
  if(getAwsBackendMode()!=="aws")return NextResponse.json({message:"이메일 인증 설정을 확인해주세요."},{status:503});
  if(!isSameOriginMutation(request))return NextResponse.json({message:"요청 출처가 올바르지 않습니다."},{status:403});
  const body=(await request.json().catch(()=>({}))) as Record<string,unknown>;
  const id=typeof body.electionId==="string"?body.electionId:"";
  if(!ELECTION_UUID.test(id))return NextResponse.json({message:"선거를 찾을 수 없습니다."},{status:404});
  await revokeAwsEmailSession(request,id);
  const response=NextResponse.json({success:true},{headers:{"Cache-Control":"private, no-store"}});
  response.cookies.delete(emailCookieName(id));
  return response;
}
