# 모아이투표 AWS 전용 PostgreSQL 최종 스키마 기준선

작성 2026-11-10 · `feat/aws-independence-20261109` · 운영 **읽기 전용** 메타데이터 추출

## 용도와 절대 금지

이 디렉터리는 공유 Supabase의 현재 `app_open_vote` 스키마를 신규 **독립 `open_vote` 데이터베이스**에 옮기기 위한 **구조 전용** SQL이다. 회원·기표·연락처·포인트·개인키 등 실제 데이터는 포함하지 않는다.

- **공유 Supabase에 절대 적용하지 않는다.** `supabase db push`, `db pull`, `migration repair`, `drizzle-kit push` 모두 사용하지 않는다.
- 이번 단계는 **합성 데이터의 로컬 PostgreSQL 17**만 검증했다. 목표 AWS PostgreSQL 18.6에서 재검증한 뒤 이관한다.
- `open_vote_app`, `open_vote_migrate` 역할과 별도 DB는 공통 인프라가 별도 승인으로 생성. 실제 비밀은 DB 연결 환경변수에만 둔다.
- 이 DDL은 새 빈 DB에 **1회 적용할 초기 기준선**이다. 이미 데이터가 있는 DB에 반복 실행하지 않는다. 실제 데이터 마이그레이션, 백업·검증은 별도 절차로 수행한다.

## 추출 기준

운영 PostgreSQL 17.6의 `pg_catalog`에서 실제 최종 테이블/함수/트리거/인덱스/제약 정의를 읽기 전용으로 조사했다. 과거 Supabase migration 29개를 순서대로 실행하는 방식이 아니다.

| 객체 | 개수 |
|---|---:|
| 앱 테이블 | 29 |
| 앱 테이블 컬럼 | 213 |
| SQL 함수 | 68 |
| 사용자 트리거 | 15 |
| 인덱스 | 78 (제약에 포함된 인덱스 39, 독립 인덱스 39) |
| 제약 | 101 (PK 29, UNIQUE 10, CHECK 33, FK 29) |
| auth.users FK 교체 | 12개 → `vote_auth."user"(id)` |
| 명시 시퀀스 | 1개(`rate_limits_id_seq`), identity 시퀀스 자동 2개 |

## 새 DB 초기 적용 순서(공통 인프라가 승인한 후 수행)

1. **Better Auth 테이블 먼저:** `drizzle/aws/0000_jazzy_lorna_dane.sql` → `drizzle/aws/0001_condemned_doomsday.sql`(Google provider+sub 유일 인덱스) → `drizzle/aws/runtime-grants.sql` (vote_auth 스키마/4개 테이블)
2. `00_bootstrap.sql` — `app_open_vote`, `extensions`, pgcrypto + uuid-ossp, `rate_limits_id_seq`
3. `01_tables.sql` — 29개 테이블
4. `02_constraints.sql` — 모든 PK/UNIQUE/CHECK/FK, auth.users FK만 `vote_auth."user"(id)`로 전환
5. `03_indexes.sql` — 제약에서 자동 생성되지 않는 인덱스 39개
6. `04_functions_01.sql`부터 `04_functions_09.sql`까지 — 최종 운영 함수 66개(명령 이름·인자·반환·트랜잭션/락 로직 보존)
7. `04_functions_security.sql` — 독립 DB의 `permission_baseline_violations`·`assert_permission_baseline` 2개
8. `05_triggers.sql` — 운영 사용자 트리거 15개
9. `06_runtime_privileges.sql` — `open_vote_app`만 DML/RPC, PUBLIC 접근 차단, 독립 DB의 Data API 없는 구조에서 원본 RLS 비활성, 기준선 검사
10. `07_operational_defaults.sql` — 알림 설정·전송 잠금의 필수 기본 행 (원본 운영 데이터 이전 시 기존 설정을 우선 복원)

**중요:** 원본 함수 `find_user_id_by_email`만 `auth.users` 참조를 `vote_auth."user"` 참조로 변경했다. 두 권한 점검 함수는 Supabase `anon`/`authenticated`/Realtime 검사 대신 **독립 DB의 PUBLIC/앱 계정 권한** 검사로 대체했다. 나머지 65개 원본 기능 함수/트리거의 로직을 의도적으로 변경하지 않았다.

## 왜 RLS를 그대로 옮기지 않는가?

원래 RLS는 Supabase Data API/PostgREST를 통한 테이블 접근을 통제하기 위한 정책이다. AWS 전환 후 브라우저는 DB에 직접 연결하지 않고 서버 Next.js API만 호출한다. 새 `open_vote_app`은 **별도 DB 전용 연결 계정**으로 GRANT된 테이블의 DML만 수행하며 DDL 권한은 없다.

- `vote_auth`/앱 테이블의 PUBLIC 접근을 차단한다.
- `open_vote_app`에는 필요한 테이블·함수 실행 권한만 부여한다.
- 기존 RLS는 독립 DB에서 비활성화하고 **API별 인증·역할·소유권·선거 상태 검사**를 별도로 이관한다.
- 코드에서 Supabase 서비스 키를 제거하기 전에는 외부 공개 운영 금지. 기존 API 접근제어 시험까지 전환 게이트.

## 로컬 재현 시험

```bash
npm run test:aws-legacy-db
```

`scripts/test-aws-legacy-baseline.mjs`가 임시 PG 클러스터를 생성·종료하며 운영 DB 자격증명을 읽지 않는다. 필요하면 **오직 로컬 테스트용** `PG_TEST_BIN` 경로로 시험용 PG 버전을 선택할 수 있다.

실행 확인 항목: `manifest.json`의 SQL별 **줄끝(LF 통일) SHA-256** 대조, 전체 DDL 적용, 29/68/15/78/29/12개 객체 수, 기본 계정 권한·DDL 차단, 과거 UUID에 대한 회원/포인트 FK, 무료 선거 생성·문자링크 중복 기표 방지·종료 결과, 유료 감사 선거/포인트 차감/원자 감사 이벤트/종료 후 기록 불변.

기존 `npm run test:audit-db`는 별도의 합성 DB에서 전체 감사 서명·문자 예약/환불·동시성·오프라인 검증을 시험한다. 이 명령과 본 새 baseline 시험 **둘 다 통과해야 한다.**

## 실제 데이터 이전 시 금지사항

- 익명 투표지와 유권자 명부를 시각·순번·선택 내용으로 결합하는 검증 쿼리 또는 자료 생성 금지
- 기표 해시·토큰 해시·영수증·결과·포인트 원장·감사 서명·회원 UUID 변경 금지
- 신규 Google 사용자를 임의로 기존 계정의 이메일만으로 연결하지 않기
- 원본 DB 데이터를 임의 삭제하거나 다른 앱의 `auth.users`를 이동·수정하지 않기
- 새 DB에서 운영 쓰기가 시작된 후 DNS만 이전 Vercel로 되돌리지 않기
- **전환 직전 재실측 필수:** 원본에 신규 migration이 반영됐으면 현재 스냅샷과 diff 확인 후 보완

## 다음 단계

1. 실제 PG18.6의 **격리된 시험 데이터베이스**에서 DDL 생성·실행·권한·트리거 재시험.
2. 기존 2명 회원/구글 신원·UUID의 안전한 1:1 매핑 스크립트(합성 자료 먼저).
3. API 데이터 처리 `src/lib/supabase/*`와 각 route의 DB/RPC 호출을 Postgres로 교체. 응답 JSON/UI 그대로 유지.
4. SES 이메일 유권자 인증, worker(알림/휴지통), AWS 배포 파이프라인·비밀관리와 실제 이전 리허설.

관련 상세 계획: `aws_migration/projects/open_vote-aws-detail-2026-11-09.md`, `aws_migration/projects/open_vote-live-db-baseline-2026-11-09.md`.
