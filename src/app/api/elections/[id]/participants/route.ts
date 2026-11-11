import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { getServiceSupabase } from "@/lib/supabase/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { requireElectionActor } from "@/lib/aws/election-authority";
import { ELECTION_UUID, readAwsElectionOwner, readAwsRoster, canManageAws } from "@/lib/aws/election-store";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireElectionActor(request);
    if (!auth.ok) {
      return jsonError(auth.message, auth.status, auth.error);
    }

    const { id } = await context.params;
    if (getAwsBackendMode() === "aws") {
      if (!ELECTION_UUID.test(id)) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
      const election = await readAwsElectionOwner(id);
      if (!election) return jsonError("선거 정보를 찾을 수 없습니다.", 404);
      if (!canManageAws({ userId: auth.userId, isAdmin: auth.isAdmin }, election.created_by)) {
        return jsonError("이 선거의 유권자 명부를 볼 권한이 없습니다.", 403, "forbidden");
      }
      const voters = await readAwsRoster(id);
      return NextResponse.json({ election: { id: election.id, name: election.name }, voters },
        { headers: { "Cache-Control": "private, no-store" } });
    }
    const supabase = getServiceSupabase();

    const { data: election, error: electionError } = await supabase
      .from("elections")
      .select("id, name, created_by")
      .eq("id", id)
      .maybeSingle();

    if (electionError || !election) {
      return jsonError("선거 정보를 찾을 수 없습니다.", 404, electionError?.message);
    }

    if (!auth.isAdmin && auth.userId !== election.created_by) {
      return jsonError("이 선거의 유권자 명부를 볼 권한이 없습니다.", 403, "forbidden");
    }

    const { data, error } = await supabase
      .from("voter_registry")
      .select(
        "id, election_id, user_id, email, phone, voter_name, has_voted, invited_at, created_at, admin_resend_count",
      )
      .eq("election_id", id)
      .order("created_at", { ascending: true });

    if (error) {
      return jsonError("유권자 명부를 불러오지 못했습니다.", 500, error.message);
    }

    return NextResponse.json({
      election: { id: election.id, name: election.name },
      voters: data ?? [],
    });
  } catch (error) {
    return jsonError(
      getAwsBackendMode() === "aws" ? "유권자 명부를 불러오지 못했습니다." : error instanceof Error ? error.message : "유권자 명부를 불러오지 못했습니다.",
      500,
    );
  }
}
