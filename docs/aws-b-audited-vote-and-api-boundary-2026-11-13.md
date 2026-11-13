# 모아이투표 AWS B단계 — 감사 기표·회원 기표·독립 API 경계

- 작업일: 2026-11-13 KST
- 브랜치: `feat/aws-independence-20261109`
- 기준 커밋: `e8d7a4e`
- 범위: 로컬 코드 + 임시 PostgreSQL 17/Next.js 통합시험. 운영 데이터·Google OAuth·AWS 리소스·DNS·실발송 사용하지 않음.

## 구현

### 1. 감사 선거 기표·서명

- `src/lib/aws/audit-store.ts`는 기존 `app_open_vote.audit_cast` 함수를 그대로 사용한다. DB의 단일 트랜잭션이 선거·명부 잠금, 약정/시작규칙 해시/기간/중복투표/선택 규칙/OTP 승인, 투표지 기록 및 감사 공개 이벤트를 검증한다.
- `/api/vote/audit`는 AWS 모드에서 독립 DB 유권자 자격을 확인한다. SMS 링크 토큰의 SHA-256 해시, 6자리 코드의 서버 HMAC 해시, 검증된 Better Auth `member_session`의 사용자 UUID만 허용한다. 이메일만 같은 계정 연결과 전화번호를 통한 명부 검색은 하지 않는다.
- `publicAwsAudit`: 서명된 manifest(0번 확인증), 현재 기준점 및 특정 공개 commitment의 증명을 반환한다. 서명은 첫 저장값을 우선 사용하며, `audit_save_seal` 저장 결과를 공개키로 검증한다. `auditBundle`은 최종 봉인 이후에만 서명·원장·집계 결과를 내려주고 마감 해시를 대조한다.
- `/api/elections/[id]/audit` GET/POST: 기존 JSON 및 다운로드 형식을 유지하면서 AWS DB 분기. 비공개 설명/선거 열람 정책·소유자/관리자 권한·Origin 검증. 종료 전 묶음 데이터는 503 거부.
- 실제 감사 v1 선거에서 일반 `/api/vote/link` 기표는 `audit_ballot_guard`가 서명 없는 접수를 DB 레벨에서 거부한다. **트리거를 우회하거나 제거하지 않는다.**

### 2. 감사 OTP 처리

- `/api/vote/otp` AWS 분기: 이미 독립 DB에 안전하게 발급·정산되어 `ready=true`가 된 합성/향후 challenge에 한해 `audit_otp_confirm`으로 6자리 코드와 grant 해시를 검증한다. 동일 grant 재확인은 멱등.
- **실제 OTP 발송 `action=request`는 AWS 모드에서 항상 503으로 차단**한다. 새로운 문자 예약/outbox/worker, 발송 결과 멱등 정산과 실패/불확실한 발송의 환불 정책을 구현·검증하지 않았기 때문이다. 503은 실패를 가장하지 않고 명확히 사용자에게 알리며 **포인트를 차감하지 않는다**.
- 기존 레거시 Supabase 모드에서는 OTP 코드·발송 동작을 변경하지 않았다. 운영에서 AWS 플래그는 비활성화 유지.

### 3. 로그인 유권자 기표

- `src/lib/aws/session-vote.ts`: `/api/vote` AWS 모드의 회원 세션 기표를 PostgreSQL `cast_member_ballot`에 연결. `Origin`·Better Auth 서명 쿠키·검증된 모아이투표 회원 및 election ID/명부 `auth_user_id`를 검증한다.
- `sms_token` 선거는 문자 링크 전용, `audit_version=1`은 감사 전용 경로로 안내한다. `email_link` 선거는 독립 SES 이메일 신원 검증이 끝날 때까지 **503 차단**, 단순히 이메일이 같다는 이유로 투표 자격을 부여하지 않는다.
- 기존 레거시 분기는 그대로 보존. AWS에서의 옛 Supabase 알림 스케줄러 호출은 하지 않는다.

### 4. AWS 모드 API 혼용 차단

- Next.js 16 `src/proxy.ts` + `src/lib/aws/api-boundary.ts`: `/api/:path*`에 대해서만 동작한다. `legacy` 모드에서는 기존 API를 모두 통과시킨다.
- `aws` 모드에서는 이전 완료된 HTTP 메서드와 경로만 통과하고, 공유 Supabase에 직접 접근할 여지가 있는 **미이전 API는 503 `aws_route_not_migrated`**로 거부한다. 인증 설정이 엇갈리면 `/api/auth/provider`만 오류 정보를 반환할 수 있다.
- 승인 목록에는 독립 회원·선거 관리/집계·익명 문자 링크/코드·서명 감사·자체 member_session 기표 등이 포함. 반면 기존 `/api/auth/login`, `/api/admin/credits/grant`, `/api/vote/resend`, `/api/v1/*` 연동·cron 등의 경로는 AWS에서 거부한다.
- 이 Proxy는 **API 경계**이며 SSR 페이지·클라이언트의 Supabase 직접 호출까지 모두 옮겼다는 의미가 아니다. 전면 전환 전 나머지 경로 검사가 필요하다.

## 실제 실행·검증

- `npm run test:aws-election-api`: 임시 PG17 + 로컬 Next.js 16 서버 + Better Auth 합성 서명쿠키:
  - 비공개 선거의 무권한 감사 자료 거부/소유자 감사 초기화;
  - 임의 기표의 감사 트리거 거부, 올바른 `audit_cast` 성공, 재투표 차단, 공개 commitment 이벤트·서명 영수증 일치;
  - 감사 마감 전 묶음 거부, 종료 후 전체 감사 묶음 보고서 `FAIL` 없음;
  - 준비되지 않은 OTP 발송 503/잔액 불변, **합성 준비완료 OTP**의 승인/멱등성/다른 grant 거부;
  - `member_session`의 쿠키·명부 UUID 일치 기표, CSRF·익명·중복 기표 거부;
  - AWS 미이전 API 503, 기존 계정 경로 차단.
  - 통합시험 **PASS**, 운영 DB/실문자/Google OAuth 미사용.
- `npm test`: **168개 통과**(AWS API 경계 테스트 3개 추가).
- `npx tsc --noEmit`, `npm run lint`, `npm run build`: 통과.
- `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db`: PG17 격리 시험 통과.

## 남은 차단 항목

1. **실제 문자 OTP/SMS**: 발송 대기열·worker/웹훅, 발송 불확실성/실패의 멱등 정산·환불, 관리자 재발송/초대, 실발송 한도 및 템플릿·크레딧 정책.
2. **SES 이메일 신원**: `email_link` 투표 및 로그인 사용자의 독립 이메일 인증/매직 링크와 발신 도메인 구성.
3. **포인트/관리**: 관리자 포인트 지급·차감에 고유 요청 키를 이용한 중복 방지, 회원 역할 변경, 나머지 선거 상세/연동 API. 기존 레거시 경로는 AWS에서 503 차단 상태.
4. **원장/운영**: PG18.6 실환경 합성 시험, 회원 UUID·Google sub/투표 비밀/원장/크레딧/문자 잔액 이관 대조, 실제 Google OAuth·Android PWA 브라우저 테스트·독립 worker/cron·백업/롤백 및 운영 승인.
5. **클라이언트 E2E**: 아직 SSR·일부 유권자 클라이언트가 Supabase 인증을 직접 참조한다. AWS 모드 전체 UI 정상 동작은 미검증. 두 preview 플래그는 운영에서 켜지 않는다.

로컬 빌드/테스트 통과를 **서비스 이전 완료·실제 배포 가능**의 증거로 해석하지 않는다.
