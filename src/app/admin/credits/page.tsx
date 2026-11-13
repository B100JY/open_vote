"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, Coins } from "lucide-react";
import { AdminGate } from "@/components/admin-gate";
import { Alert, Button, Field, Panel } from "@/components/ui";
import { authHeaders } from "@/lib/client-auth";
import { fetchJson } from "@/lib/client-fetch";

const CREDIT_PENDING_KEY = "moai-admin-credit-pending-v1";

/**
 * 서버 응답이 유실돼도 같은 입력으로 다시 누르면 동일 요청 UUID를 사용한다.
 * 세션 저장소에는 이메일·금액·사유 대신 입력 내용의 SHA-256만 남긴다.
 */
async function creditRequestKey(payload: { email: string; amount: number; memo: string }): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const stored = sessionStorage.getItem(CREDIT_PENDING_KEY);
  if (stored) {
    try {
      const pending = JSON.parse(stored) as { hash?: string; id?: string };
      if (pending.hash === hash && typeof pending.id === "string" &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(pending.id)) {
        return pending.id;
      }
    } catch { /* 이전 기록이 손상되었으면 새 UUID로 교체한다. */ }
  }
  const id = crypto.randomUUID();
  sessionStorage.setItem(CREDIT_PENDING_KEY, JSON.stringify({ hash, id }));
  return id;
}

/** 독립형 투표에 사용하는 개인 지갑만 관리합니다. 노조링크 조합 지갑은 잠정 중단. */
export default function CreditsPage() {
  return (
    <AdminGate adminOnly>
      <OwnerCreditGrant />
    </AdminGate>
  );
}

function OwnerCreditGrant() {
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function grant(event: React.FormEvent) {
    event.preventDefault();
    setLoading(true);
    setNotice("");
    setError("");
    try {
      const payload = { email: email.trim().toLowerCase(), amount: Number(amount), memo: memo.trim() };
      const requestId = await creditRequestKey(payload);
      const data = await fetchJson<{ success: true; balance: number; replayed?: boolean }>("/api/admin/credits/grant", {
        method: "POST",
        headers: { ...(await authHeaders()), "Idempotency-Key": requestId },
        body: JSON.stringify(payload),
      });
      sessionStorage.removeItem(CREDIT_PENDING_KEY);
      setNotice(`${data.replayed ? "이미 처리된 요청을 확인했습니다." : "처리 완료."} 현재 잔액 ${data.balance.toLocaleString()}P`);
      setAmount("");
      setMemo("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "포인트 지급에 실패했습니다.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto grid max-w-2xl gap-5">
      <Link href="/admin/manage" className="inline-flex w-fit items-center gap-1 text-sm font-semibold text-blue-700">
        <ArrowLeft size={16} aria-hidden="true" />
        관리자 메뉴
      </Link>
      <Panel className="p-5 sm:p-6">
        <div className="mb-5 flex items-start gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
            <Coins size={22} aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-xl font-semibold text-slate-950">독립형 투표 포인트 지급</h1>
            <p className="mt-1 text-sm leading-6 text-slate-500">
              모아이투표에서 직접 생성하는 선거의 개인 포인트 잔액을 관리합니다.
              외부 앱 연동 키 및 노조링크 조합 지갑 관리는 잠정 중단했습니다.
            </p>
          </div>
        </div>
        <form className="grid gap-4" onSubmit={grant}>
          <Field
            label="지급 대상 회원 이메일"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="member@example.com"
          />
          <Field
            label="포인트 (음수면 차감)"
            type="number"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            placeholder="1000"
          />
          <Field
            label="지급 사유 (선택)"
            value={memo}
            onChange={(event) => setMemo(event.target.value)}
            placeholder="포인트 지급"
          />
          {notice ? <Alert tone="success">{notice}</Alert> : null}
          {error ? <Alert>{error}</Alert> : null}
          <Button type="submit" disabled={loading || !email.trim() || !amount || Number(amount) === 0}>
            <Coins size={18} aria-hidden="true" />
            {loading ? "처리 중" : "포인트 지급"}
          </Button>
        </form>
      </Panel>
    </div>
  );
}
