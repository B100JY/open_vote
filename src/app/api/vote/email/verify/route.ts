import { NextResponse } from "next/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { isSameOriginMutation } from "@/lib/aws/origin-guard";
import { consumeAwsEmailMagicLink, emailCookieName } from "@/lib/aws/email-voter";
import { ELECTION_UUID } from "@/lib/aws/election-store";

export const dynamic="force-dynamic";
export async function POST(request:Request){
  if(getAwsBackendMode()!=="aws")return NextResponse.json({message:"이메일 인증 설정을 확인해주세요."},{status:503});
  if(!isSameOriginMutation(request))return NextResponse.json({message:"요청 출처가 올바르지 않습니다."},{status:403});
  try{
    const body=(await request.json()) as Record<string,unknown>;
    const id=typeof body.electionId==="string"?body.electionId:"";
    const token=typeof body.token==="string"?body.token:"";
    if(!ELECTION_UUID.test(id))return NextResponse.json({message:"선거를 찾을 수 없습니다."},{status:404});
    const session=await consumeAwsEmailMagicLink(id,token);
    if(!session)return NextResponse.json({message:"인증 링크가 만료되었거나 이미 사용되었습니다."},{status:403});
    const response=NextResponse.json({success:true},{headers:{"Cache-Control":"private, no-store"}});
    response.cookies.set(emailCookieName(id),session,{
      httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"lax",path:"/",
      maxAge:3600,
    });
    return response;
  }catch{
    return NextResponse.json({message:"이메일 인증을 처리하지 못했습니다."},{status:503});
  }
}
