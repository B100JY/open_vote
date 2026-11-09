-- 모아이투표 독립 PostgreSQL 이관 baseline - 01_tables
-- 2026-11-10 운영 DB pg_catalog 읽기 전용 구조 추출. 운영 자료/비밀값 없음.
-- 반드시 신규 빈 독립 DB와 격리 시험에서만 적용. 기존 공유 Supabase에 실행 금지.
SET search_path=app_open_vote, extensions, public;
CREATE TABLE app_open_vote."admin_notifications" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "kind" text NOT NULL,
  "election_id" uuid,
  "title" text NOT NULL,
  "state" text DEFAULT 'pending'::text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "sent_at" timestamp with time zone,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_until" timestamp with time zone,
  "last_error" text,
  "lease_token" uuid
);

CREATE TABLE app_open_vote."api_clients" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "name" text NOT NULL,
  "owner_user_id" uuid NOT NULL,
  "key_hash" text NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_used_at" timestamp with time zone,
  "key_prefix" text
);

CREATE TABLE app_open_vote."audit_elections" (
  "election_id" uuid NOT NULL,
  "manifest" jsonb NOT NULL,
  "manifest_hash" text NOT NULL,
  "head" text NOT NULL,
  "height" integer DEFAULT 0 NOT NULL,
  "final_event" jsonb,
  "sms_sends" integer DEFAULT 0 NOT NULL
);

CREATE TABLE app_open_vote."audit_events" (
  "election_id" uuid NOT NULL,
  "index" integer NOT NULL,
  "commitment" text,
  "event" jsonb NOT NULL
);

CREATE TABLE app_open_vote."audit_logs" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "event_type" text NOT NULL,
  "election_id" uuid,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "ip_address" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."audit_otp" (
  "registry_id" uuid NOT NULL,
  "challenge" uuid NOT NULL,
  "code_hash" text NOT NULL,
  "grant_hash" text,
  "expires_at" timestamp with time zone NOT NULL,
  "sent_at" timestamp with time zone NOT NULL,
  "failures" integer DEFAULT 0 NOT NULL,
  "sends" integer DEFAULT 0 NOT NULL,
  "ready" boolean DEFAULT false NOT NULL,
  "consumed" boolean DEFAULT false NOT NULL
);

CREATE TABLE app_open_vote."audit_otp_charges" (
  "challenge" uuid NOT NULL,
  "registry_id" uuid NOT NULL,
  "owner_id" uuid NOT NULL,
  "election_id" uuid NOT NULL,
  "price" integer NOT NULL,
  "state" text DEFAULT 'sending'::text NOT NULL
);

CREATE TABLE app_open_vote."audit_seals" (
  "election_id" uuid NOT NULL,
  "index" integer NOT NULL,
  "envelope" jsonb NOT NULL
);

CREATE TABLE app_open_vote."ballots" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "election_id" uuid NOT NULL,
  "selected_candidate" text NOT NULL,
  "receipt_hash" text,
  "selections" jsonb
);

CREATE TABLE app_open_vote."contact_groups" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  "name" text NOT NULL
);

CREATE TABLE app_open_vote."contact_memberships" (
  "owner_id" uuid NOT NULL,
  "contact_id" uuid NOT NULL,
  "group_id" uuid NOT NULL
);

CREATE TABLE app_open_vote."contacts" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  "name" text NOT NULL,
  "phone" text NOT NULL
);

CREATE TABLE app_open_vote."credit_accounts" (
  "user_id" uuid NOT NULL,
  "balance" bigint DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."credit_transactions" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "user_id" uuid NOT NULL,
  "amount" bigint NOT NULL,
  "balance_after" bigint NOT NULL,
  "tx_type" text NOT NULL,
  "election_id" uuid,
  "memo" text,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."election_objections" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "election_id" uuid NOT NULL,
  "registry_id" uuid NOT NULL,
  "reason" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."elections" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "total_voter_codes" integer DEFAULT 0 NOT NULL,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "created_by" uuid,
  "starts_at" timestamp with time zone,
  "ends_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "auth_mode" text DEFAULT 'email_link'::text NOT NULL,
  "nozolink_union_id" uuid,
  "credit_per_voter" integer,
  "billed_owner_user_id" uuid,
  "billed_points" integer DEFAULT 0 NOT NULL,
  "ballot_type" text DEFAULT 'single'::text NOT NULL,
  "min_choices" integer DEFAULT 1 NOT NULL,
  "max_choices" integer DEFAULT 1 NOT NULL,
  "allow_blank" boolean DEFAULT false NOT NULL,
  "sms_title" text,
  "audit_version" integer DEFAULT 0 NOT NULL,
  "trashed_at" timestamp with time zone,
  "purge_after" timestamp with time zone,
  "trash_previous_status" text,
  "home_closed_days" integer DEFAULT 7 NOT NULL,
  "closed_at" timestamp with time zone,
  "content_restricted" boolean DEFAULT true NOT NULL,
  "organization_name" text DEFAULT ''::text NOT NULL,
  "description_public" boolean DEFAULT false NOT NULL
);

CREATE TABLE app_open_vote."login_attempts" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "email_hash" text NOT NULL,
  "ip_hash" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."members" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "auth_user_id" uuid NOT NULL,
  "email" text NOT NULL,
  "display_name" text NOT NULL,
  "role" text DEFAULT 'creator'::text NOT NULL,
  "email_verified" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."notification_dispatch_lock" (
  "id" boolean DEFAULT true NOT NULL,
  "owner" uuid,
  "lease_until" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."notification_settings" (
  "id" boolean DEFAULT true NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "signup_enabled" boolean DEFAULT true NOT NULL,
  "election_enabled" boolean DEFAULT true NOT NULL,
  "vote_enabled" boolean DEFAULT true NOT NULL
);

CREATE TABLE app_open_vote."point_ledger" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "owner_user_id" uuid NOT NULL,
  "delta" integer NOT NULL,
  "balance_after" integer NOT NULL,
  "reason" text NOT NULL,
  "election_id" uuid,
  "created_by" uuid,
  "memo" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."point_wallets" (
  "owner_user_id" uuid NOT NULL,
  "balance" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."rate_limits" (
  "id" integer DEFAULT nextval('app_open_vote.rate_limits_id_seq'::regclass) NOT NULL,
  "ip_address" text NOT NULL,
  "endpoint" text NOT NULL,
  "attempt_count" integer DEFAULT 1 NOT NULL,
  "last_attempt_at" timestamp with time zone DEFAULT now(),
  "blocked_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE app_open_vote."signup_attempts" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "email_hash" text NOT NULL,
  "ip_hash" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."sms_dispatches" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "election_id" uuid NOT NULL,
  "registry_id" uuid NOT NULL,
  "owner_id" uuid NOT NULL,
  "actor_id" uuid,
  "format" text NOT NULL,
  "kind" text NOT NULL,
  "price" integer NOT NULL,
  "charged" integer NOT NULL,
  "rebate" integer NOT NULL,
  "state" text DEFAULT 'pending'::text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."union_point_ledger" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "union_id" uuid NOT NULL,
  "delta" integer NOT NULL,
  "balance_after" integer NOT NULL,
  "reason" text NOT NULL,
  "election_id" uuid,
  "created_by" uuid,
  "memo" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."union_point_wallets" (
  "union_id" uuid NOT NULL,
  "balance" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE app_open_vote."voter_codes" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "election_id" uuid NOT NULL,
  "code" text NOT NULL,
  "phone_suffix" text NOT NULL,
  "is_used" boolean DEFAULT false NOT NULL,
  "used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE app_open_vote."voter_registry" (
  "id" uuid DEFAULT uuid_generate_v4() NOT NULL,
  "election_id" uuid NOT NULL,
  "user_id" uuid,
  "email" text,
  "has_voted" boolean DEFAULT false NOT NULL,
  "invited_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "phone" text,
  "voter_name" text,
  "auth_user_id" uuid,
  "display_name" text,
  "phone_suffix" text,
  "token_hash" text,
  "token_expires_at" timestamp with time zone,
  "token_sent_at" timestamp with time zone,
  "external_member_id" uuid,
  "code_hash" text,
  "self_resend_used" boolean DEFAULT false NOT NULL,
  "admin_resend_count" integer DEFAULT 0 NOT NULL
);
ALTER SEQUENCE app_open_vote.rate_limits_id_seq OWNED BY app_open_vote.rate_limits.id;
