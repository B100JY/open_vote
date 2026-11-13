-- AWS 독립 PostgreSQL 전용 후속 마이그레이션. 공유 Supabase에 적용하지 않는다.
-- 앱 사용자에게는 DML만 부여하고, 클라이언트/공개 role에는 어떤 접근도 허용하지 않는다.
-- 운영 DB 적용은 사용자 승인 이후 별도 이관 절차에서 수행한다.
CREATE TABLE IF NOT EXISTS app_open_vote.admin_credit_requests (
  request_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES vote_auth."user"(id) ON DELETE RESTRICT,
  target_user_id uuid NOT NULL REFERENCES vote_auth."user"(id) ON DELETE RESTRICT,
  request_hash char(64) NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  transaction_id uuid NOT NULL UNIQUE
    REFERENCES app_open_vote.credit_transactions(id) ON DELETE RESTRICT,
  balance_after bigint NOT NULL CHECK (balance_after >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_credit_requests_target
  ON app_open_vote.admin_credit_requests (target_user_id, created_at DESC);

REVOKE ALL ON TABLE app_open_vote.admin_credit_requests FROM PUBLIC;
-- 요청 기록은 기록 후 불변: 앱 실행 계정은 기존 요청 변경/삭제가 불가능하다.
REVOKE UPDATE, DELETE ON TABLE app_open_vote.admin_credit_requests FROM open_vote_app;
GRANT SELECT, INSERT ON TABLE app_open_vote.admin_credit_requests TO open_vote_app;
-- app_open_vote의 공개 클라이언트 역할에는 어떠한 권한도 주지 않는다.
SELECT app_open_vote.assert_permission_baseline();
