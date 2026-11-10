# 모아이투표 AWS B단계 — 웹·모바일 로그인 클라이언트 어댑터

기록: 2026-11-10 · 코드 브랜치: `feat/aws-independence-20261109`

## 목표와 범위

기존 UI 구조를 최대한 유지하고 관리·설정 화면의 Supabase 클라이언트 세션 의존성을 **전환 모드에 따라 Better Auth HttpOnly 쿠키로 교체**한다. 아직 실제 AWS 로그인/Google OAuth/전체 API 이전이 완료된 것은 아니다.

### 구현

1. `GET /api/auth/provider`: 서버의 `getAwsBackendMode()`를 `legacy`/`aws`로 알려준다. 설정이 불일치하면 503, 비밀값·회원/세션 정보는 노출하지 않는다. `Cache-Control: private, no-store`.
2. `src/lib/client-auth.ts`:
   - 모드 조회 실패 시 **절대 Supabase로 자동 폴백하지 않음**(fail closed).
   - AWS 모드는 Better Auth의 `signIn.social({ provider: "google" })`으로 Google 로그인을 시작한다. 실제 리다이렉트 처리는 Better Auth 클라이언트.
   - AWS 모드의 `authHeaders()`는 Authorization 헤더를 붙이지 않고 같은 출처의 HttpOnly 쿠키로 인증한다.
   - 로그아웃은 AWS 모드에서 `better-auth` 자체 세션만 종료. 기존 모드는 Supabase `signOut({ scope: "local" })`를 유지해 타 앱 공유 세션을 보존.
   - 로그아웃 후 `moai-auth-changed` 이벤트로 상단 메뉴 상태를 갱신.
3. `src/components/admin-gate.tsx`: 관리자·생성자 확인 페이지를 새 쿠키 세션으로도 렌더링. AWS 모드만 Google 로그인 **버튼**을 사용, 레거시 원본은 기존 Google URL `<a>` 및 OTP 해시 교환을 그대로 유지. 화면의 색상·문구·배치는 대부분 변경하지 않음.
4. `src/components/site-nav.tsx`: AWS 모드는 `/api/auth/me`를 쿠키로 검사하며 로그아웃 이벤트 반영. 레거시는 종전 Supabase 세션 구독.
5. `src/app/settings/settings-client.tsx`: 개인 설정 조회·표시 이름 저장/로그아웃을 AWS 쿠키·기존 Bearer 양쪽 지원. AWS는 `google_sub`와 같은 이메일만으로 계정을 연결하지 않는다는 안내.
6. `src/lib/aws/origin-guard.ts` 및 `PATCH /api/auth/me`: AWS HttpOnly 쿠키 인증을 쓰는 **수정 요청**은 요청 URL과 `Origin`이 정확히 같은 경우에만 승인. 출처 누락·`null`·교차 도메인·프로토콜 불일치는 403. 이 규칙은 앞으로 쿠키 기반 추가 수정 API에도 확장할 것.
7. 공유 Auth 안전성 검사 `shared-auth-guard.test.ts`: 독립 Better Auth의 `client.signOut()`만 제한적으로 허용하고, 공유 Supabase의 전역 로그아웃 금지 및 `scope: "local"` 양성 검증은 유지. 유권자 이메일 투표 코드(`vote/[id]/auth`)에는 손대지 않음.

## 안전한 전환 조건

서버 설정의 `VOTE_AWS_AUTH_PREVIEW=true`와 `VOTE_AWS_DATA_PREVIEW=true`는 **둘 다 참인 독립 DB·Better Auth 리허설 환경에서만** 사용. 기존 서비스/새 운영 환경에서 지금 활성화하지 않는다.

- AWS 모드 관리자 Google OAuth에는 `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, 구글 클라이언트 ID/Secret과 Google Console의 **새 리다이렉트 URI `/api/aws-auth/callback/google` 등록**이 필요하다. 아직 실계정 인증·승인 작업하지 않음.
- 기존 `app_open_vote.members`의 UUID·역할 및 `google_sub`가 새 DB에 올바르게 이전되지 않으면 로그인 실패하도록 설계했다. 이메일만 같은 계정 자동 연결 금지.
- 여전히 일부 `/api/admin/*`, `/api/elections/*`, `/api/vote/*` 등이 Supabase에 묶여 있다. 현재 AWS 모드를 켜면 **해당 기능은 작동하지 않을 수 있다**. 단위/DB/빌드 검증 통과가 운영 가능한 상태를 뜻하지 않는다.
- SMS 링크 투표는 별도 인증이 없는 기능이며, 회원용 Google 로그인과 혼동하거나 임의로 연결하지 않는다. 이메일/회원 인증 투표는 SES·독립 유권자 자격 구현 전까지 구 코드 유지.
- **업데이트 전후 익명 표와 투표 명부를 접수 시각·순번으로 연결하지 않는다.** 새로운 클라이언트 인증은 비밀투표 원장의 필드에 영향을 주지 않는다.

## 확인 결과

- `npx tsc --noEmit` 통과.
- `npm test`: **161/161** 통과(신규 3개: same-origin 변경 보호, 서버 auth-provider/클라이언트 계약, 관리자/설정/상단 메뉴 분리 확인; 공유 auth 가드 포함).
- `npm run lint`: 오류·경고 없이 통과.
- `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db`: 로컬 PostgreSQL 17 격리 시험 통과.
- `npm run build`: Next.js 프로덕션 빌드 통과(`/api/auth/provider` 새 경로 확인).
- **미검증:** 실제 Google OAuth 콜백, 실계정/PG18.6, Android PWA 쿠키 동작, 브라우저 화면 E2E/모든 기존 API·JSON 골든 비교. 더 강한 통합시험은 전용 PG18.6 테스트 DB/실 OAuth 리허설이 필요.

## 다음 작업

1. 기존 선거 생성자/관리자 API를 **동일한 Better Auth 요청 회원·역할 검증**으로 전체 연결, SQL 드라이버로 대체. JSON/권한 골든 테스트.
2. 기존 선거 생성·명부 변경·포인트 차감·SMS 예약/발송은 원자 함수·중복 방지·실제 provider 전송 분리, 서버 side만 접근.
3. SES 유권자 이메일 매직링크 및 실제 쿠키·모바일 브라우저 리허설. 기타 Supabase 직접 호출 제거.
4. PG18.6/원본 데이터 이전 대조·운영 비용/인프라 승인 후 실제 도메인 전환.
