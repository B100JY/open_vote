import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { castAwsPublicVote } from "@/lib/aws/vote-store";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getClientIp, jsonError } from "@/lib/api-response";
import { recordFailedAttempt, checkRateLimit } from "@/lib/rate-limit";
import { getServiceDbSupabase } from "@/lib/supabase/server";
import { loadVoterLinkStatus } from "@/lib/vote-link-status";
import { publicVoteFailure, voteErrorStatus } from "@/lib/vote-status";
import { grantElectionView } from "@/lib/election-view-access";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function tokenHash(token: string) {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

/** 문자 토큰으로 선거/후보/투표 방식/참여상태를 조회한다(PII 미노출). */
export async function GET(request: Request) {
  try {
    if (getAwsBackendMode() === "misconfigured") return jsonError("인증 설정을 확인할 수 없습니다.", 503);
    const { searchParams } = new URL(request.url);
    const token = searchParams.get("token")?.trim() ?? "";
    if (!token) {
      return jsonError("투표 토큰이 필요합니다.", 400, "missing_token");
    }

    const status = await loadVoterLinkStatus("token_hash", tokenHash(token));
    if (!status) {
      return jsonError("유효하지 않은 투표 링크입니다.", 404, "invalid_token");
    }
    return grantElectionView(NextResponse.json(status), status.election.id);
  } catch (error) {
    return jsonError(getAwsBackendMode() === "aws" ? "투표 정보를 불러오지 못했습니다." : error instanceof Error ? error.message : "투표 정보를 불러오지 못했습니다.", 500);
  }
}

/** 문자 토큰으로 기표한다(cast_link_ballot). 기간·선택 규칙 검증은 DB 함수가 한다. */
export async function POST(request: Request) {
  const ipAddress = getClientIp(request);
  const endpoint = "cast_link_vote";

  try {
    const mode = getAwsBackendMode();
    if (mode === "misconfigured") return jsonError("인증 설정을 확인할 수 없습니다.", 503);
    const limit = await checkRateLimit(ipAddress, endpoint);
    if (limit.blocked) {
      return jsonError(
        `너무 많은 시도로 인해 ${limit.remainingSeconds}초간 투표할 수 없습니다.`,
        429,
        "rate_limit_exceeded",
      );
    }

    const body = (await request.json()) as Record<string, unknown>;
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const selection = body.selection;
    const receiptHash = typeof body.receiptHash === "string" ? body.receiptHash.trim().toLowerCase() : "";

    if (!token || !selection || typeof selection !== "object" || !/^[a-f0-9]{64}$/.test(receiptHash)) {
      await recordFailedAttempt(ipAddress, endpoint);
      return jsonError("필수 항목이 누락되었거나 형식이 올바르지 않습니다.", 400);
    }

    const { data: result, error } = mode === "aws"
      ? { data: await castAwsPublicVote("link", token, selection, receiptHash), error: null }
      : await getServiceDbSupabase().rpc("cast_link_ballot", {
          p_token: token,
          p_selection: selection,
          p_receipt_hash: receiptHash,
        });

    if (error) {
      await recordFailedAttempt(ipAddress, endpoint);
      return jsonError("투표 처리 중 오류가 발생했습니다.", 500, error.message);
    }

    const voteResult = result as
      | { success?: boolean; error?: string; message?: string; receipt_hash?: string }
      | null;

    if (!voteResult?.success) {
      // 선택 규칙 위반은 사용자 실수이므로 무차별 대입 카운트에 넣지 않는다
      if (voteErrorStatus(voteResult?.error) !== 400) {
        await recordFailedAttempt(ipAddress, endpoint);
      }
      const publicFailure = publicVoteFailure(voteResult?.error, voteResult?.message);
      return jsonError(publicFailure.message, publicFailure.status, publicFailure.error);
    }

    if (mode === "legacy") scheduleNotifications();
    return NextResponse.json({
      success: true,
      message: voteResult.message ?? "투표가 완료되었습니다.",
      receiptHash: voteResult.receipt_hash ?? receiptHash,
    });
  } catch (error) {
    await recordFailedAttempt(ipAddress, endpoint);
    return jsonError(getAwsBackendMode() === "aws" ? "투표 처리 중 오류가 발생했습니다." : error instanceof Error ? error.message : "투표 처리 중 오류가 발생했습니다.", 500);
  }
}
import { scheduleNotifications } from "@/lib/admin-notifications";
