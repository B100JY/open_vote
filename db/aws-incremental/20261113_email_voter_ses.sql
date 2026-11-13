-- AWS 독립 open_vote 이메일 유권자 전용. 공유 Supabase 적용 금지.
-- 가입 계정(user)이 아닌 선거별 이메일 자격 증명. 개인정보·투표지 연결 금지.
CREATE TABLE IF NOT EXISTS app_open_vote.aws_email_magic_links (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 election_id uuid NOT NULL REFERENCES app_open_vote.elections(id) ON DELETE RESTRICT,
 registry_id uuid NOT NULL REFERENCES app_open_vote.voter_registry(id) ON DELETE RESTRICT,
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS aws_email_magic_links_recent
 ON app_open_vote.aws_email_magic_links(registry_id,created_at DESC);

CREATE TABLE IF NOT EXISTS app_open_vote.aws_email_voter_sessions (
 token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
 election_id uuid NOT NULL REFERENCES app_open_vote.elections(id) ON DELETE RESTRICT,
 registry_id uuid NOT NULL REFERENCES app_open_vote.voter_registry(id) ON DELETE RESTRICT,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS aws_email_sessions_registry
 ON app_open_vote.aws_email_voter_sessions(registry_id,expires_at DESC);

CREATE TABLE IF NOT EXISTS app_open_vote.aws_email_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 link_id uuid NOT NULL UNIQUE REFERENCES app_open_vote.aws_email_magic_links(id) ON DELETE RESTRICT,
 sealed_payload text,
 state text NOT NULL DEFAULT 'pending'
   CHECK (state IN ('pending','sending','accepted','failed','unknown')),
 created_at timestamptz NOT NULL DEFAULT now(),
 claimed_at timestamptz,
 settled_at timestamptz,
 provider_id text,
 error_code text
);
CREATE INDEX IF NOT EXISTS aws_email_outbox_pending
 ON app_open_vote.aws_email_outbox(created_at,id) WHERE state='pending';

REVOKE ALL ON app_open_vote.aws_email_magic_links,app_open_vote.aws_email_voter_sessions,
 app_open_vote.aws_email_outbox FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON app_open_vote.aws_email_magic_links,
 app_open_vote.aws_email_voter_sessions,app_open_vote.aws_email_outbox TO open_vote_app;
SELECT app_open_vote.assert_permission_baseline();
