-- 독립 DB 필수 시스템 설정(개인정보·기존 알림 기록은 복사하지 않음).
-- 운영 데이터 최종 이관 시 기존 notification_settings 값은 다시 대조·복원한다.
INSERT INTO app_open_vote.notification_settings
  (id, enabled, signup_enabled, election_enabled, vote_enabled)
VALUES (true,true,true,true,true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO app_open_vote.notification_dispatch_lock (id, owner, lease_until)
VALUES (true, NULL, now())
ON CONFLICT (id) DO NOTHING;
