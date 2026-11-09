# 모아이투표 AWS B단계 — 로컬 인증·DB 기반 착수

작성일: 2026-11-09 · 브랜치 `feat/aws-independence-20261109`

## 목적과 현재 범위

- 기존 모아이투표 UI·API·도메인은 그대로 유지한다.
- PostgreSQL 독립 DB를 위한 서버 전용 Pool(최대 10 연결, 15초 statement timeout, 운영 SSL 검증 필수)을 준비한다.
- 기존 `app_open_vote.members.auth_user_id`의 UUID를 보존할 수 있도록 별도 `vote_auth` 스키마의 Better Auth 기본 user/session/account/verification 테이블을 정의한다.
- Google 로그인만 시험하며 비밀번호 가입은 제공하지 않는다. 미확인 신규 Google 가입은 차단한 상태에서 기존 계정 매핑을 먼저 완성한다.
- `/api/aws-auth/[...all]` 경로는 `VOTE_AWS_AUTH_PREVIEW=true` 일 때만 활성. 기본적으로 404. 기존 구글 로그인과 투표 화면은 **전혀 전환하지 않음**.
- `/api/v1/health`는 AWS DB에 `SELECT 1`로 연결을 확인하며 DB 미설정 시 503(기존 Vercel 서비스를 건강하다고 오인하지 않음).
- Next.js standalone 빌드 계약을 준비한다.

## 보안 경계

- 운영 Supabase에는 쓰지 않는다. AWS DB/리허설 환경도 이번 작업에서 생성·접속하지 않는다.
- `DATABASE_URL`=전용 앱 실행 계정만; `DATABASE_URL_MIGRATE`는 migration 실행 전용. 마스터 계정 사용 금지.
- 운영시 `VOTE_DB_SSL_VERIFY=true`와 신뢰할 수 있는 서버 인증서 검증 필요.
- 기존 공유 Supabase `auth.users`의 비밀번호·토큰을 가져오거나 삭제하지 않는다.
- **현재 상태는 인증 전환 완료가 아니다.** 회원 2명 실데이터 매핑·이메일 유권자 매직링크·기존 API 권한·과금·감사 SQL 전수 포팅은 후속 작업.

## 향후 작업 순서

1. 운영 DB의 최종 스키마 정의(29표·68함수·15트리거·78인덱스·29FK)를 읽기 전용 분석 → 독립 DB baseline SQL 작성.
2. Better Auth와 기존 UUID에 대한 합성 데이터 복원 및 Google 계정 연결 시험. 타인의 이메일 자동 연결 금지.
3. 기존 `src/lib/supabase/*` 호출을 서버 SQL/Drizzle로 교체하되 API JSON 및 UI 변경 최소화.
4. 유권자 이메일 OTP를 SES로 별도 구현(문자 링크·코드와 혼동 금지).
5. 포인트·명부·기표·감사 원자 함수/트리거와 기존 서명·영수증 회귀 시험.
6. `pg-boss` 작업자·휴지통 Cron·알림 재시도 구성 후 데이터 리허설.

## 구성 변수 이름만(비밀값 기록 금지)

`DATABASE_URL`, `DATABASE_URL_MIGRATE`, `VOTE_DB_SSL_VERIFY`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `VOTE_AWS_AUTH_PREVIEW`, `RELEASE`.

## 중요

Drizzle migration은 사용자 승인 전까지 **로컬 합성 DB에서만** 검증한다.
`drizzle-kit push`를 원본 공유 Supabase에 실행하지 않는다.

## 실제 로컬 검증 결과(2026-11-09)

- `npm run aws:generate`: Drizzle로 Better Auth 기본 4개 테이블 migration 생성 완료(`drizzle/aws/0000_jazzy_lorna_dane.sql`). `vote_auth` 스키마 생성문을 추가하고 별도 `runtime-grants.sql`로 실행 계정 권한을 제한했다.
- `npm run test:aws-auth-db`: 기존 회원 UUID 형태 보존, user/account/session FK, 앱 계정의 SELECT 권한과 CREATE 금지, PUBLIC 조회 권한 없음 검증 **통과**. 운영 DB/문자는 사용하지 않은 **로컬 PostgreSQL 17 합성 시험**이다.
- `npm test`: **150/150 통과**. 노조링크 외부 연동 API의 7개 경로 검사는 새 비연동 `/api/v1/health`를 제외하도록 수정했다. 신규 `aws-foundation.test.ts`는 인증 시험 경로 기본 차단·헬스·권한 경계를 정적 검사한다.
- `npm run test:audit-db`: 기존 감사/동시 기표/문자 예약/환불/명부·휴지통을 격리된 PostgreSQL 17에서 **모두 통과**. AWS DB(18.6) 실운영 검증은 아님.
- `npx tsc --noEmit`, `npm run lint`, `npm run build`: 통과. standalone 빌드가 정상 생성되었고 기존 UI 경로의 렌더링 구조는 유지.
- `npm install` 후 보안 감사 경고: **12 moderate**(개발 의존성 포함). 자동 수정하지 않았으며 운영 전 영향 분석 및 대응 필요.
- 커밋 전후 `participants.csv`(휴대전화번호 포함)는 **추적하지 않음**. 기존 검색 파일 커밋은 `586d1cf`, 이번 AWS 변경은 별도 브랜치.

**미완료:** 전체 `app_open_vote` DB 스키마/SQL 이관, 실회원 UUID 매핑·Better Auth 실제 로그인, 이메일 유권자 링크, 46개 기존 API Supabase 제거, AWS DB18 연결, worker, 배포. 지금의 staging auth는 기존 UI 로그인과 연결하지 않았다.
