/** HttpOnly 쿠키 인증을 사용하는 자체 PATCH/POST API의 CSRF 최소 방어. */
export function isSameOriginMutation(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  try {
    const caller = new URL(origin);
    // Next.js가 리버스프록시/로컬에서 request.url을 내부 호스트로 정규화할 수 있다.
    // 인증 기본 URL은 운영자가 지정한 고정 출처이며, 입력 헤더(Host/X-Forwarded-Host)보다 우선한다.
    const configured = process.env.BETTER_AUTH_URL;
    const trusted = configured ? new URL(configured) : new URL(request.url);
    return (caller.protocol === "https:" || caller.protocol === "http:")
      && caller.origin === trusted.origin;
  } catch {
    return false;
  }
}
