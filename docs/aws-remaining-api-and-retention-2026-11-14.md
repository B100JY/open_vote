# AWS 이전 B단계 — 잔여 투표 API/화면·발송기록 보존 후속 적용

- 기준일: 2026-11-14 (KST), 로컬 개발 브랜치 `feat/aws-independence-20261109`.
- 승인 없이 운영 PG18.6, AWS, Supabase, DNS, Vercel, 실 SMS/SES, 실 포인트에 접근/변경하지 않음. 데이터베이스 테스트는 독립 로컬 PG17.

## 독립형으로 연결한 경로

- `/vm/[id]` 조합원 세션 투표 화면: AWS 모드에서 Better Auth 쿠키 및 `/api/auth/status`로 명부를 검증하고 기존 Supabase bearer에 의존하지 않음. 레거시 UI는 변경 전 동작 유지.
- `PATCH /api/elections/[id]/sms-title`: AWS 모드에서 관리자/생성자 UUID 권한·출처 확인 후 독립 PostgreSQL에 문자 제목 저장. 이미 종료한 선거는 거부.
- `POST /api/elections/[id]/receipt-bundle`: 저장된 공개 감사 이벤트와 증인의 서명을 확인 후 **종료 선거** 검증 번들을 독립 DB에서 반환. 변조/가짜 증인 거부.
- `POST /api/vote/objection`: 기존 코드·링크 또는 독립 회원/이메일 세션 자격을 확인하고 휴지통 선거의 삭제 보류를 독립 DB의 `workspace_objection`로 접수.
- `POST /api/vote/resend`: 외부에 유권자 존재·잔액 상태를 노출하지 않고 셀프 재발송 1인 1회, 대기열·포인트 예약/실패 환불. SMS 원문은 AES-GCM 암호화. 미확정 전송은 재시도 차단.
- API 경계 `src/lib/aws/api-boundary.ts`에서 위 엔드포인트의 필요 메서드만 허용.

## 아웃박스·휴지통의 생존 규칙

`db/aws-incremental/20261113_outbox_retention_purge.sql`는 기존 `workspace_purge(integer)` 함수에 안전 조건을 추가한다. SMS/SES의 `pending`·`sending`·`unknown` 중 하나라도 남아 있으면 해당 선거를 **삭제하지 않는다**. 모든 작업이 확정된 뒤 보존기간이 지난 선거는 이메일 매직링크/세션/봉인 아웃박스/SMS 아웃박스를 FK 순으로 삭제한 뒤 기존 공개 감사·원장·명부를 제거한다. 함수 권한은 PUBLIC 회수/전용 앱 계정만 실행.

**중요:** 현재 생성된 두 아웃박스 마이그레이션 이후 운영을 이전하려면 위 후속 SQL도 함께 적용해야 한다. 운영 데이터·원장에 대한 보존/삭제 정책, 결제·분쟁 시 법정 보관 규정은 사용자 별도 승인이 필요하다.

## 검증 범위

- `npm run test:aws-election-api`: 임시 PG17 + 로컬 Next HTTP에서 등록된 유권자의 이의제기/휴지통 보류, 문자 제목 권한·저장, 공개 감사 증인 기반 번들 및 위조 거부, 셀프 SMS 재발송 1회·확정 실패 복원/환불, 전송 불명 시 선거 자동삭제 금지, 완료된 SES 기록의 보존 기간 후 정리 통과.
- `npm test` 173/173, `npx tsc --noEmit`, `npm run lint`, `npm run build`, `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db` 통과.
- PG18.6 호환성 **미확인**: 로컬에는 PG17만 설치되어 있고 Docker CLI는 있으나 데몬이 실행되지 않는다. 운영 AWS DB는 승인 없이 접속하지 않았다.

## 여전히 남은 미이전/운영 항목

- 현행 UI의 연락처·대시보드/관리·일부 선거 복제, API 클라이언트/외부 `/api/v1/*`·점수·통계·알림·cron 등 Supabase 종속 API. AWS API 경계에서 이를 차단하고 있지만 전체 기능 동등성을 확보한 것은 아님.
- 문자/이메일 운영자 대조·미확정 상태 수동 해소 UI, SES sandbox/실 DKIM·반송, 실기기 Google OAuth, PG18.6 실제 SQL 실행·성능·권한 검증, 기존 계정/선거/포인트/원장 전수 이관 비교, 백업/복원 및 전환/롤백 리허설.
- 운영 작업 또는 구독 해지 결정을 내리기 전에 위 검증과 사용자 별도 승인이 필요하다.
