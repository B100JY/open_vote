"use client";

import { getBrowserSupabase } from "@/lib/supabase/browser";

export type ClientAuthMode = "legacy" | "aws";

let modePromise: Promise<ClientAuthMode> | undefined;

/**
 * 서버가 선택한 인증 제공자를 읽는다. 통신 실패 시 Supabase로 임의 폴백하지 않는다.
 * 서버 설정이 일관되지 않으면 명시적으로 실패한다.
 */
export async function getClientAuthMode(): Promise<ClientAuthMode> {
  modePromise ??= (async () => {
    const response = await fetch("/api/auth/provider", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) throw new Error("AUTH_PROVIDER_UNAVAILABLE");
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || !("mode" in data)) {
      throw new Error("AUTH_PROVIDER_INVALID");
    }
    if (data.mode !== "legacy" && data.mode !== "aws") {
      throw new Error("AUTH_PROVIDER_INVALID");
    }
    return data.mode;
  })().catch((error) => {
    modePromise = undefined;
    throw error;
  });
  return modePromise;
}

type AwsClient = ReturnType<typeof import("better-auth/react")["createAuthClient"]>;
let awsClientPromise: Promise<AwsClient> | undefined;

async function getAwsAuthClient(): Promise<AwsClient> {
  awsClientPromise ??= import("better-auth/react").then(({ createAuthClient }) =>
    createAuthClient({ basePath: "/api/aws-auth" }),
  );
  return awsClientPromise;
}

/** 이 메서드는 기존 유권자 이메일 인증용이 아닌 관리자·생성자 UI의 로그인만 다룬다. */
export async function signInMemberWithGoogle(callbackPath = "/admin"): Promise<void> {
  const mode = await getClientAuthMode();
  // 레거시 UI는 기존 <a href="/api/auth/google/start"> 링크를 그대로 사용한다.
  if (mode !== "aws") throw new Error("AWS_AUTH_NOT_SELECTED");
  const client = await getAwsAuthClient();
  const result = await client.signIn.social({
    provider: "google",
    callbackURL: window.location.origin +
      (callbackPath.startsWith("/") && !callbackPath.startsWith("//") ? callbackPath : "/admin"),
  });
  if (result.error) throw new Error("GOOGLE_LOGIN_FAILED");
}

/** 브라우저의 현재 모아이투표 세션만 로그아웃. 공유 Supabase는 local scope 유지. */
export async function signOutMember(): Promise<void> {
  const mode = await getClientAuthMode();
  if (mode === "aws") {
    const client = await getAwsAuthClient();
    const result = await client.signOut();
    if (result.error) throw new Error("SIGN_OUT_FAILED");
  } else {
    const supabase = getBrowserSupabase();
    if (!supabase) throw new Error("LEGACY_AUTH_UNAVAILABLE");
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) throw error;
  }
  window.dispatchEvent(new Event("moai-auth-changed"));
}

/** Supabase Bearer는 레거시 모드에서만 발행한다. AWS에서는 same-origin 쿠키를 사용한다. */
export async function getAccessToken(): Promise<string> {
  if (await getClientAuthMode() === "aws") return "";
  const supabase = getBrowserSupabase();
  if (!supabase) return "";
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? "";
}

/** 보호 API의 헤더. AWS는 HttpOnly 쿠키 자동 포함을 사용하므로 Authorization 없음. */
export async function authHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
