# 모아이투표 AWS 독립 인증 — 서버 쿠키·인가 브리지 (2026-11-10)

브랜치: `feat/aws-independence-20261109` · **UI 수정 없음, 실운영 전환 없음**

## 이번 단계

- `src/lib/aws/backend-mode.ts`: 두 개의 미리보기 설정을 **모두 활성화할 때만** 독립 AWS 모드 사용.
  - `VOTE_AWS_AUTH_PREVIEW=false` + `VOTE_AWS_DATA_PREVIEW=false` → 기존 Supabase 운영 경로.
  - 둘 다 `true` → AWS 독립 DB·Better Auth 세션.
  - 하나만 `true` → **misconfigured**, 지원되는 API는 503/404로 실패. 절대 구/신 인증을 섞지 않는다.
- `src/lib/aws/request-member.ts`: `getAwsAuth().api.getSession({headers})`으로 **Better Auth의 서명 쿠키**를 검증하고 매 요청 독립 DB의 회원 UUID, 역할, 검증 이메일, Google 연결 계정 존재 여부를 조회. Supabase Bearer 헤더가 섞이면 거부.
- `src/lib/aws/session-policy.ts`: 쿠키 사용자·서버 세션 UUID·회원 UUID 일치, 이메일 인증 및 일치, `creator/admin` 역할, Google 연결을 모두 요구. 정지·가입 대기·다른 앱/메일의 인증 우회를 허용하지 않음.
- `src/lib/supabase/auth.ts`: AWS 미리보기에서는 구 Supabase Bearer 사용자 인증을 차단함. 아직 전환하지 않은 기존 API가 실수로 구 로그인 자격을 받아들이지 않도록 **기본 거부**.
- `src/lib/aws/election-view.ts`: 비공개 선거의 통계 접근은 유효한 열람 쿠키, 독립 DB의 관리자, 선거 소유자만 가능. 이메일 유권자 인증은 별도 이관 전까지 허용하지 않음. `trashed_at` 또는 잘못된 ID는 404.
- 실제 API 교체:
  - `GET /api/auth/me`, `PATCH /api/auth/me`: Better Auth 로그인 회원 조회, 본인의 표시 이름만 변경. 기존 JSON 계약 유지.
  - `GET /api/credits`: 독립 DB 계정/원장 조회, 관리자 여부는 회원 역할로 산정. 기존 JSON 계약 유지.
  - `GET /api/elections/[id]/stats`: 독립 DB 접근 검사 후 `get_election_stats` RPC 직접 호출. 기존 JSON 계약 유지.
  - `GET /api/elections/public-summary`: 두 플래그가 일치할 때만 독립 조회. 기본 설정에선 기존 Supabase 경로 유지.
- `GET/POST /api/aws-auth/[...all]`: 독립 모드가 완전히 켜지지 않으면 기존대로 404. 신규 소셜 가입·임의 계정 연결은 금지.

## 실제 로컬 검증

- `npm test`: **158/158** 통과. 전환 설정 4조합, 타 UUID·메일·역할·검증 실패, 쿠키 전용/Bearer 분리 정적 검사.
- `npm run test:aws-legacy-db`: **합성 PostgreSQL 17** DB에서 Better Auth 패키지와 Drizzle를 사용해 DB 세션을 구성하고 **라이브러리가 서명한 쿠키로 `auth.api.getSession` 조회** 확인. 변조 쿠키, Bearer만 있는 요청, DB에서 세션 삭제 후 재사용 모두 거부. 기존 회원 UUID·Google sub·원장·무료/유료 감사 투표 시험도 통과.
- `npm run test:aws-auth-db`: 합성 인증 표·권한 확인 통과.
- `npm run test:audit-db`: 비밀투표·SMS 결제·환불·감사 서명 동시성 검사 통과.
- `npx tsc --noEmit`, `npm run lint`, `npm run build`: 통과.
- 운영 DB/실제 Google 인증·실제 쿠키 브라우저 E2E/실제 문자 발송은 **시험하지 않음**.

## 반드시 남겨야 할 안전 조건

1. 기존 브라우저는 아직 Supabase Bearer 헤더를 전송한다. 그러므로 AWS 두 플래그를 켜기 전에 **클라이언트 로그인/세션 획득을 Better Auth 쿠키로 전환하고 화면 E2E를 검증**해야 한다. 이 미리보기는 내부 시험용이며 운영 준비 완료를 뜻하지 않는다.
2. AWS 미전환 API는 아직 Supabase 호출을 포함한다. AWS 모드에서 일부 API는 로그인 실패/지원 누락이 정상이며, 운영 cutover 전 반드시 모두 이관해야 한다.
3. 공개 검증 원장·최종 결과는 **종료된 선거**의 정보만 반환해야 한다. 명부와 투표지를 시각/순서로 잇는 필드 추가 금지.
4. `auth.api.getSession`은 서명 쿠키 확인 후 DB에서 회원 상태를 다시 검사한다. Google `sub` 없는 기존 회원은 자동 신원 연결 금지.
5. `VOTE_AWS_AUTH_PREVIEW`와 `VOTE_AWS_DATA_PREVIEW`는 기존 Vercel/AWS 운영 환경에서 **미설정 또는 false** 유지. 프로덕션 DB, DNS, Vercel, Caddy, 실사용자 데이터는 이번 작업에서 변경하지 않는다.

## 다음 순서

- React/Next 클라이언트에서 Better Auth Google 로그인 후 쿠키 방식으로 기존 UI를 그대로 사용하도록 최소 어댑터 구현. 모바일 웹/PWA의 세션 갱신·로그아웃 검사.
- 나머지 보호 API(선거 생성·명부·기표·원장·감사/문자) 이관과 권한/JSON 회귀.
- SES 유권자 이메일 매직링크, pg-boss worker/예약 작업, PostgreSQL **18.6** 합성 DB 시험 및 실제 데이터 이관 리허설.
- npm 의존성 보안 점검, 인프라 승인 및 사용자 최종 전환 승인 후 운영 배포.
