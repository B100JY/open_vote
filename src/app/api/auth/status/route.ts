import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsPool } from "@/lib/aws/db";
import { getAwsRequestMember } from "@/lib/aws/request-member";
import { readAwsEmailSession } from "@/lib/aws/email-voter";
import { ELECTION_UUID } from "@/lib/aws/election-store";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { getRequestUser, getUserEmail } from "@/lib/supabase/auth";
import { getServiceDbSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

type RegistryRow = {
  id: string;
  election_id: string;
  user_id: string | null;
  email: string | null;
  has_voted: boolean;
};

const registrySelect = "id, election_id, user_id, email, has_voted";

export async function GET(request: Request) {
  try {
    if(getAwsBackendMode()!=="legacy"){
      if(getAwsBackendMode()!=="aws")return jsonError("인증 설정을 확인할 수 없습니다.",503);
      const id=new URL(request.url).searchParams.get("electionId")??"";
      if(!ELECTION_UUID.test(id))return jsonError("선거 ID가 올바르지 않습니다.",400);
      const {rows:elections}=await getAwsPool().query<{
        id:string;name:string;status:string;auth_mode:string;
      }>("SELECT id::text,name,status,auth_mode FROM app_open_vote.elections WHERE id=$1::uuid",[id]);
      const election=elections[0];
      if(!election)return jsonError("선거를 찾을 수 없습니다.",404);
      if(election.auth_mode==="email_link"){
        const session=await readAwsEmailSession(request,id);
        if(!session)return jsonError("이메일 인증이 필요합니다.",401,"unauthorized");
        return NextResponse.json({election,registered:true,hasVoted:session.hasVoted,
          voter:{email:session.email}},{headers:{"Cache-Control":"private, no-store"}});
      }
      if(election.auth_mode==="member_session"){
        const member=await getAwsRequestMember(request);
        if(!member)return jsonError("로그인이 필요합니다.",401,"unauthorized");
        const {rows:registrations}=await getAwsPool().query<{
          email:string|null;has_voted:boolean;
        }>(`SELECT email,has_voted FROM app_open_vote.voter_registry
          WHERE election_id=$1::uuid AND auth_user_id=$2::uuid LIMIT 1`,
          [id,member.authUserId]);
        const record=registrations[0];
        return NextResponse.json({election,registered:!!record,
          hasVoted:record?.has_voted??false,
          ...(record?{voter:{email:record.email}}:{})},
          {headers:{"Cache-Control":"private, no-store"}});
      }
      return jsonError("해당 선거는 개별 투표 링크로 참여해야 합니다.",403,"auth_mode_mismatch");
    }
    const userInfo = await getRequestUser(request);
    if (!userInfo) {
      return jsonError("로그인이 필요합니다.", 401, "unauthorized");
    }

    const { searchParams } = new URL(request.url);
    const electionId = searchParams.get("electionId")?.trim() ?? "";
    if (!electionId) {
      return jsonError("선거 ID가 필요합니다.", 400, "missing_election_id");
    }

    const supabase = getServiceDbSupabase();
    const userEmail = getUserEmail(userInfo.user);

    const { data: election, error: electionError } = await supabase
      .from("elections")
      .select("id, name, status, auth_mode")
      .eq("id", electionId)
      .maybeSingle<{ id: string; name: string; status: string; auth_mode: string }>();

    if (electionError || !election) {
      return jsonError("선거 정보를 찾을 수 없습니다.", 404, electionError?.message);
    }

    // 1) member_session: 사전 지정된 auth_user_id 명부
    const { data: registryByAuthUser, error: authUserError } =
      election.auth_mode === "member_session"
        ? await supabase
            .from("voter_registry")
            .select(registrySelect)
            .eq("election_id", electionId)
            .eq("auth_user_id", userInfo.user.id)
            .maybeSingle<RegistryRow>()
        : { data: null, error: null };

    if (authUserError) {
      return jsonError("유권자 상태를 확인하지 못했습니다.", 500, authUserError.message);
    }

    // 2) user_id 클레임
    const { data: registryByUser, error: registryByUserError } = registryByAuthUser
      ? { data: null, error: null }
      : await supabase
          .from("voter_registry")
          .select(registrySelect)
          .eq("election_id", electionId)
          .eq("user_id", userInfo.user.id)
          .maybeSingle<RegistryRow>();

    if (registryByUserError) {
      return jsonError("유권자 상태를 확인하지 못했습니다.", 500, registryByUserError.message);
    }

    // 3) email 매칭(email_link)
    const { data: registryByEmail, error: registryByEmailError } =
      !registryByAuthUser && !registryByUser && userEmail
        ? await supabase
            .from("voter_registry")
            .select(registrySelect)
            .eq("election_id", electionId)
            .ilike("email", userEmail)
            .maybeSingle<RegistryRow>()
        : { data: null, error: null };

    if (registryByEmailError) {
      return jsonError("유권자 상태를 확인하지 못했습니다.", 500, registryByEmailError.message);
    }

    const registry: RegistryRow | null = registryByAuthUser ?? registryByUser ?? registryByEmail;

    if (!registry) {
      return NextResponse.json({
        election,
        registered: false,
        hasVoted: false,
      });
    }

    if (!registry.user_id) {
      await supabase
        .from("voter_registry")
        .update({ user_id: userInfo.user.id, updated_at: new Date().toISOString() })
        .eq("id", registry.id)
        .is("user_id", null);
    }

    return NextResponse.json({
      election,
      registered: true,
      hasVoted: registry.has_voted,
      voter: {
        email: registry.email,
      },
    });
  } catch (error) {
    return jsonError(
      error instanceof Error ? error.message : "유권자 상태를 확인하지 못했습니다.",
      500,
    );
  }
}
