import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { getServiceSupabase } from "@/lib/supabase/server";
import { requireElectionView } from "@/lib/election-view-access";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { requireAwsElectionView } from "@/lib/aws/election-view";
import { getAwsPool } from "@/lib/aws/db";
import { readAwsElectionStats } from "@/lib/aws/read-model";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const mode = getAwsBackendMode();
    if (mode === "misconfigured") return jsonError("인증 전환 설정을 확인할 수 없습니다.", 503);

    const denied = mode === "aws"
      ? await requireAwsElectionView(request, id)
      : await requireElectionView(request, id);
    if (denied) return denied;

    if (mode === "aws") {
      const stats = await readAwsElectionStats(getAwsPool(), id);
      return NextResponse.json({ stats }, { headers: { "Cache-Control": "private, no-store" } });
    }

    const supabase = getServiceSupabase();
    const { data, error } = await supabase.rpc("get_election_stats", {
      p_election_id: id,
    });
    if (error) return jsonError("선거 통계를 불러오지 못했습니다.", 500, error.message);
    return NextResponse.json({ stats: data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return jsonError("선거 통계를 불러오지 못했습니다.", 500);
  }
}
