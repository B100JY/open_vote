"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Panel } from "@/components/ui";
import { fetchJson } from "@/lib/client-fetch";

/** 이메일 스캐너의 URL 미리보기는 부작용 없음. 링크 소유자가 버튼을 눌러야 세션을 발급한다. */
export function EmailVerifyClient({electionId}:{electionId:string}){
  const router=useRouter();
  const [token,setToken]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    const raw=new URLSearchParams(window.location.hash.slice(1)).get("token")??"";
    // 개발 StrictMode 효과 재실행에서 최초 토큰을 덮어쓰지 않는다.
    if(raw){
      setToken(previous=>previous||raw);
      // 브라우저 주소·히스토리에서 토큰을 즉시 지운다.
      window.history.replaceState(null,"",window.location.pathname);
    }
  },[]);
  async function verify(){
    if(!token || busy)return;
    setBusy(true);setError("");
    try{
      await fetchJson("/api/vote/email/verify",{
        method:"POST",body:JSON.stringify({electionId,token}),
      });
      setToken("");
      router.replace(`/vote/${electionId}/auth`);
    }catch(e){
      setError(e instanceof Error?e.message:"인증 링크를 확인하지 못했습니다.");
      setBusy(false);
    }
  }
  return <div className="mx-auto max-w-xl">
    <meta name="referrer" content="no-referrer"/>
    <Panel className="grid gap-4 p-6">
      <h1 className="text-xl font-semibold">이메일 투표 인증</h1>
      <p className="text-sm text-slate-600">본인이 요청한 인증 링크라면 아래 버튼을 눌러 투표 자격을 확인해주세요.</p>
      {error?<Alert>{error}</Alert>:null}
      <Button disabled={!token||busy} onClick={verify}>
        {busy?"인증 중":"이메일 본인 확인"}
      </Button>
      <Link href={`/vote/${electionId}/auth`} className="text-sm text-blue-700 underline">
        인증 링크 다시 요청
      </Link>
    </Panel>
  </div>;
}
