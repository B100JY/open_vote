"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { LogIn, LogOut, Save } from "lucide-react";
import { Alert, Button, Field, Panel } from "@/components/ui";
import { authHeaders, getClientAuthMode, signOutMember } from "@/lib/client-auth";

type Member = {
  email: string;
  display_name: string;
  role: "pending" | "creator" | "admin" | "suspended";
  google_linked: boolean;
};

const roleLabel: Record<Member["role"], string> = {
  pending: "이용 제한 — 운영자에게 문의해주세요",
  creator: "투표 생성자",
  admin: "관리자",
  suspended: "이용 정지",
};

/** 개인 설정: 계정 정보 확인, 이름 변경, 로그아웃. */
export function SettingsClient() {
  const router = useRouter();
  const [member, setMember] = useState<Member | null>(null);
  const [checking, setChecking] = useState(true);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<"legacy" | "aws" | null>(null);

  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const mode = await getClientAuthMode();
        if (!live) return;
        setProvider(mode);
        const headers = await authHeaders();
        if (mode === "legacy" && !headers.Authorization) return;
        const response = await fetch("/api/auth/me", {
          headers, credentials: "same-origin", cache: "no-store",
        });
        if (!response.ok) {
          if (response.status !== 401) throw new Error("MEMBER_READ_FAILED");
          return;
        }
        const result = (await response.json()) as { member: Member };
        if (live) { setMember(result.member); setName(result.member.display_name); }
      } catch {
        if (live) setError("계정 정보를 불러오지 못했습니다.");
      } finally {
        if (live) setChecking(false);
      }
    }
    void load();
    return () => { live = false; };
  }, []);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/auth/me", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...(await authHeaders()) },
        body: JSON.stringify({ displayName: name }),
      });
      const result = (await response.json()) as { member?: Member; error?: string };
      if (!response.ok || !result.member) throw new Error(result.error ?? "저장하지 못했습니다.");
      setMember(result.member);
      setNotice("저장했습니다.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  }

  async function signOut() {
    try {
      await signOutMember();
      router.push("/");
      router.refresh();
    } catch {
      setError("로그아웃하지 못했습니다. 다시 시도해주세요.");
    }
  }

  if (checking) {
    return <Panel className="mx-auto max-w-md p-6 text-center text-sm text-slate-400">불러오는 중</Panel>;
  }

  if (!member) {
    return (
      <Panel className="mx-auto max-w-md p-6 text-center">
        <h1 className="text-lg font-semibold text-slate-950">로그인하지 않았습니다</h1>
        <p className="mt-2 text-sm text-slate-500">설정은 투표를 만드는 회원만 쓸 수 있습니다.</p>
        <Link
          href="/admin"
          className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white transition hover:bg-blue-700"
        >
          <LogIn size={17} aria-hidden="true" /> 로그인
        </Link>
      </Panel>
    );
  }

  return (
    <div className="mx-auto grid max-w-md gap-4">
      <h1 className="text-2xl font-semibold text-slate-950">내 설정</h1>

      <Panel className="p-5">
        <h2 className="text-base font-semibold text-slate-950">계정</h2>
        <dl className="mt-3 grid gap-2 text-sm">
          <div className="flex gap-3">
            <dt className="w-20 shrink-0 text-slate-400">이메일</dt>
            <dd className="break-all text-slate-800">{member.email}</dd>
          </div>
          <div className="flex gap-3">
            <dt className="w-20 shrink-0 text-slate-400">로그인</dt>
            <dd className="text-slate-800">구글 계정</dd>
          </div>
          <div className="flex gap-3">
            <dt className="w-20 shrink-0 text-slate-400">권한</dt>
            <dd className="break-keep text-slate-800">{roleLabel[member.role]}</dd>
          </div>
        </dl>
        {!member.google_linked ? (
          <p className="mt-3 break-keep text-xs leading-5 text-slate-500">
            {provider === "aws"
              ? "새 로그인에서는 이메일만 같다는 이유로 계정을 자동 연결하지 않습니다. 관리자에게 계정 확인을 요청해주세요."
              : "구글로 로그인하려면 로그아웃한 뒤 ‘구글 계정으로 시작하기’를 누르세요. 기존 인증에서는 같은 이메일로 이어질 수 있습니다."}
          </p>
        ) : null}
      </Panel>

      <Panel className="p-5">
        <form className="grid gap-4" onSubmit={save}>
          <Field
            label="이름"
            value={name}
            onChange={(event) => setName(event.target.value)}
            minLength={2}
            maxLength={60}
            required
            autoComplete="name"
            hint="투표를 만든 사람으로 표시되는 이름입니다."
          />
          {notice ? <Alert tone="success">{notice}</Alert> : null}
          {error ? <Alert>{error}</Alert> : null}
          <Button type="submit" disabled={saving || name.trim() === member.display_name}>
            <Save size={17} /> {saving ? "저장 중" : "저장"}
          </Button>
        </form>
      </Panel>

      {member.role === "admin" ? <SmsTemplateGuide /> : null}

      <Button variant="secondary" onClick={signOut}>
        <LogOut size={17} /> 로그아웃
      </Button>
    </div>
  );
}

// notifier 에 등록할 권장 템플릿. {app_name} 은 notifier 앱 이름, 나머지는 모아이투표가 수신자마다 채운다.
const RECOMMENDED_TEMPLATE = `[{app_name}] {title}
{name}님 투표 링크: {url}

또는 vote.bluerdot.net 에서 코드 {code} 입력 후 투표하실 수도 있습니다.`;

/**
 * 총괄관리자용 안내 문자 템플릿 안내. 템플릿 본문은 notifier 관리 화면에서만 고친다
 * (모아이투표가 notifier 관리자 키를 갖지 않게 하려고 — 키가 새면 모든 앱 템플릿·발송 설정이 바뀔 수 있다).
 */
function SmsTemplateGuide() {
  return (
    <Panel className="p-5">
      <h2 className="text-base font-semibold text-slate-950">안내 문자 템플릿 (총괄관리자)</h2>
      <p className="mt-2 break-keep text-sm leading-6 text-slate-600">
        문자 본문은 발송 서버(notifier)의 템플릿으로 정해집니다. 투표 생성자는 제목만 고칠 수 있고, 본문은 아래
        관리 화면에서 총괄관리자가 고칩니다.
      </p>
      <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-700">{RECOMMENDED_TEMPLATE}</pre>
      <ul className="mt-3 grid gap-1 text-xs leading-5 text-slate-500">
        <li><code>{"{title}"}</code> 문자 제목(생성자 편집, 기본 &ldquo;투표명 투표 안내&rdquo;)</li>
        <li><code>{"{name}"}</code> 유권자 이름 · <code>{"{url}"}</code> 개인 링크 · <code>{"{code}"}</code> 투표 코드(ABC-234)</li>
        <li>이모지는 쓸 수 없습니다. 한글 45자를 넘으면 장문(LMS)으로 나갑니다.</li>
      </ul>
      <a
        href="https://notifier.bluerdot.net/admin"
        target="_blank"
        rel="noreferrer"
        className="mt-4 inline-flex min-h-10 items-center rounded-lg border border-[var(--border)] px-3 text-sm font-semibold text-slate-800 hover:bg-slate-50"
      >
        notifier 관리 화면에서 템플릿 고치기
      </a>
    </Panel>
  );
}
