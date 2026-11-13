"use client";

import Link from "next/link";
import { getClientAuthMode } from "@/lib/client-auth";
import { PendingAuditRecovery } from "@/components/pending-audit-recovery";
import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { BallotSheet } from "@/components/ballot-sheet";
import { Panel } from "@/components/ui";
import { fetchJson } from "@/lib/client-fetch";
import { getBrowserSupabase } from "@/lib/supabase/browser";
import type { Election } from "@/lib/types";

type VoterStatus = {
  election: { id: string; name: string; status: string; auth_mode: string };
  registered: boolean;
  hasVoted: boolean;
};

/**
 * member_session(조합원 세션) 투표 화면.
 * 노조링크 핸드오프로 로그인된 상태여야 하며, 미로그인 시 노조링크로 돌아가도록 안내한다.
 */
export function MemberBallotClient({ electionId }: { electionId: string }) {
  const [election, setElection] = useState<Election | null>(null);
  const [accessToken, setAccessToken] = useState("");
  const [authMode, setAuthMode] = useState<"legacy"|"aws"|null>(null);
  const [status, setStatus] = useState<VoterStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive=true;
    async function loadAuth(){
      const mode=await getClientAuthMode();
      if(!alive)return;
      setAuthMode(mode);
      if(mode==="aws"){
        try{
          const voterStatus=await fetchJson<VoterStatus>(`/api/auth/status?electionId=${electionId}`);
          if(!alive)return;
          setAccessToken("aws-cookie");
          setStatus(voterStatus);
          if(voterStatus.registered){
            const detail=await fetchJson<{election:Election}>(`/api/elections/${electionId}`);
            if(alive)setElection(detail.election);
          }
        }catch{
          if(alive){setAccessToken("");setStatus(null);}
        }
        return;
      }
      const supabase=getBrowserSupabase();
      if(!supabase)throw new Error("Supabase 공개 환경 변수가 설정되지 않았습니다.");
      const {data}=await supabase.auth.getSession();
      const token=data.session?.access_token??"";
      if(!alive)return;
      setAccessToken(token);
      if(!token){setStatus(null);return;}
      const voterStatus=await fetchJson<VoterStatus>(
        `/api/auth/status?electionId=${electionId}`,
        {headers:{Authorization:`Bearer ${token}`}},
      );
      if(!alive)return;
      setStatus(voterStatus);
      if(voterStatus.registered){
        const detail=await fetchJson<{election:Election}>(`/api/elections/${electionId}`,
          {headers:{Authorization:`Bearer ${token}`}});
        if(alive)setElection(detail.election);
      }
    }
    void loadAuth().catch(caught=>{
      if(alive)setError(caught instanceof Error?caught.message:"로그인 상태를 확인하지 못했습니다.");
    }).finally(()=>{if(alive)setChecking(false);});
    return ()=>{alive=false;};
  }, [electionId]);

  if (checking) {
    return (
      <div className="mx-auto max-w-xl">
        <Panel className="p-6 text-center">
          <h1 className="text-xl font-semibold">로그인 상태 확인 중</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">조합원 명부와 참여 상태를 확인하고 있습니다.</p>
        </Panel>
      </div>
    );
  }

  if (!accessToken) {
    return (
      <div className="mx-auto max-w-xl">
        <Panel className="p-6 text-center">
          <AlertTriangle className="mx-auto text-amber-600" size={42} aria-hidden="true" />
          <h1 className="mt-4 text-xl font-semibold">로그인이 필요합니다</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            {authMode==="aws"
              ? "모아이투표 전용 Google 계정으로 로그인하면 조합원 투표 명부를 확인합니다."
              : "노조링크 조합원 페이지에서 투표하기 링크를 통해 다시 접속해주세요."}
          </p>
          {authMode==="aws" ? <Link href={`/vote/${electionId}/auth`}
            className="mt-4 inline-flex rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">
            모아이투표에서 로그인
          </Link> : null}
        </Panel>
      </div>
    );
  }

  if (status && (!status.registered || status.hasVoted)) {
    return (
      <div className="mx-auto max-w-xl">
        <Panel className="p-6 text-center">
          <AlertTriangle className="mx-auto text-amber-600" size={42} aria-hidden="true" />
          <h1 className="mt-4 text-xl font-semibold">
            {status.hasVoted ? "이미 투표했습니다" : "투표 대상이 아닙니다"}
          </h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            {status.hasVoted
              ? "참여 상태는 투표 완료로 기록되어 있습니다."
              : "현재 계정은 이 선거의 조합원 명부에 없습니다."}
          </p>
        </Panel>
        {status.hasVoted ? <PendingAuditRecovery electionId={electionId} /> : null}
      </div>
    );
  }

  if (!status) {
    return (
      <div className="mx-auto max-w-xl">
        <Panel className="p-6 text-center">
          <AlertTriangle className="mx-auto text-amber-600" size={42} aria-hidden="true" />
          <h1 className="mt-4 text-xl font-semibold">유권자 상태를 확인하지 못했습니다</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">{error || "잠시 후 다시 시도해주세요."}</p>
        </Panel>
      </div>
    );
  }

  if (!election) {
    return (
      <div className="mx-auto max-w-xl">
        <Panel className="p-6 text-center">
          <h1 className="text-xl font-semibold">선거 정보를 불러오는 중입니다</h1>
        </Panel>
      </div>
    );
  }

  return (
    <BallotSheet
      election={election}
      credential={{ body: { electionId },
        headers: authMode==="aws" ? {} : { Authorization: `Bearer ${accessToken}` } }}
      notice={authMode==="aws" ? "모아이투표 회원 세션으로 본인 확인되었습니다." : "노조링크 조합원 인증으로 본인 확인되었습니다."}
      submit={(selection, receiptHash) =>
        fetchJson<{ success: true; receiptHash: string }>("/api/vote", {
          method: "POST",
          headers: authMode==="aws" ? {} : { Authorization: `Bearer ${accessToken}` },
          body: JSON.stringify({ electionId, selection, receiptHash }),
        })
      }
    />
  );
}
