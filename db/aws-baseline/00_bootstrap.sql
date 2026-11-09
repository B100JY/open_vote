-- 모아이투표 독립 PostgreSQL 이관 baseline - 00_bootstrap
-- 2026-11-10 운영 DB pg_catalog 읽기 전용 구조 추출. 운영 자료/비밀값 없음.
-- 반드시 신규 빈 독립 DB와 격리 시험에서만 적용. 기존 공유 Supabase에 실행 금지.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE SCHEMA IF NOT EXISTS app_open_vote;
SET search_path=app_open_vote, extensions, public;
CREATE SEQUENCE app_open_vote.rate_limits_id_seq AS integer START WITH 1 INCREMENT BY 1;
