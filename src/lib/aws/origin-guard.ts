/** HttpOnly 쿠키 인증을 사용하는 자체 PATCH/POST API의 CSRF 최소 방어. */
export function isSameOriginMutation(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  try {
    const caller = new URL(origin);
    const target = new URL(request.url);
    return (caller.protocol === "https:" || caller.protocol === "http:")
      && caller.origin === target.origin;
  } catch {
    return false;
  }
}
