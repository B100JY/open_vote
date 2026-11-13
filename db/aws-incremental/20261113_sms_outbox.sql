-- AWS 독립 open_vote 전용. 공유 Supabase 적용 금지. 관리형 DB에는 별도 승인 후 적용.
-- 전송비 원장과 OTP/초대 예약은 하나의 앱 트랜잭션에서 기록한다.
CREATE TABLE IF NOT EXISTS app_open_vote.aws_sms_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('otp','invite')),
  entity_id uuid NOT NULL,
  election_id uuid NOT NULL REFERENCES app_open_vote.elections(id) ON DELETE RESTRICT,
  registry_id uuid NOT NULL REFERENCES app_open_vote.voter_registry(id) ON DELETE RESTRICT,
  payload_sealed text,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','sending','sent','failed','unknown')),
  provider_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  settled_at timestamptz,
  error_code text,
  UNIQUE (kind, entity_id)
);
CREATE INDEX IF NOT EXISTS aws_sms_outbox_pending
  ON app_open_vote.aws_sms_outbox (created_at, id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS aws_sms_outbox_voter
  ON app_open_vote.aws_sms_outbox (registry_id, created_at DESC);
REVOKE ALL ON TABLE app_open_vote.aws_sms_outbox FROM PUBLIC;
REVOKE UPDATE, DELETE ON TABLE app_open_vote.aws_sms_outbox FROM open_vote_app;
GRANT SELECT, INSERT, UPDATE ON TABLE app_open_vote.aws_sms_outbox TO open_vote_app;
SELECT app_open_vote.assert_permission_baseline();
