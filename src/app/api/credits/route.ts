import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { requireVoteCreator } from "@/lib/supabase/auth";
import { getServiceSupabase } from "@/lib/supabase/server";
import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsRequestMember } from "@/lib/aws/request-member";
import { getAwsPool } from "@/lib/aws/db";
import { readAwsCredits } from "@/lib/aws/read-model";
import { getCreditPerVoter, getSmsPrices } from "@/lib/billing";

export const dynamic = "force-dynamic";

/** 기존 응답 JSON 계약을 유지하면서 backend별 인증·조회 경로를 완전히 분리한다. */
export async function GET(request: Request) {
  try {
    const mode = getAwsBackendMode();
    if (mode === "misconfigured") return jsonError("인증 전환 설정을 확인할 수 없습니다.", 503);

    if (mode === "aws") {
      const member = await getAwsRequestMember(request);
      if (!member) return jsonError("모아이투표 로그인이 필요합니다.", 401, "unauthorized");
      const data = await readAwsCredits(getAwsPool(), member.authUserId);
      return NextResponse.json({
        balance: data.balance,
        unitPrice: getCreditPerVoter(),
        smsPrices: getSmsPrices(),
        isAdmin: member.member.role === "admin",
        transactions: data.transactions,
      }, { headers: { "Cache-Control": "private, no-store" } });
    }

    const auth = await requireVoteCreator(request);
    if (!auth.ok) return jsonError(auth.message, auth.status, auth.error);
    const userId = auth.user.user.id;
    const supabase = getServiceSupabase();
    const [{ data: account }, { data: history, error: txError }] =
      await Promise.all([
        supabase
          .from("credit_accounts")
          .select("balance, updated_at")
          .eq("user_id", userId)
          .maybeSingle(),
        supabase
          .from("credit_transactions")
          .select("id, amount, balance_after, tx_type, election_id, memo, created_at")
          .eq("user_id", userId)
          .order("created_at", { ascending: false })
          .limit(50),
      ]);

    if (txError) return jsonError("포인트 내역을 불러오지 못했습니다.", 500, txError.message);
    return NextResponse.json({
      balance: account?.balance ?? 0,
      unitPrice: getCreditPerVoter(),
      smsPrices: getSmsPrices(),
      isAdmin: auth.isAdmin,
      transactions: history ?? [],
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return jsonError("포인트 정보를 불러오지 못했습니다.", 500);
  }
}
