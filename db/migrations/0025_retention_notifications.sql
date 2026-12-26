-- Reminders that bring members back: "your profile is still hidden" for paused
-- accounts (day 1 and day 3) and "you have unread messages / waiting matches"
-- for women who have been away (day 3 and day 7). One row per reminder: it
-- stops a second send and lets us measure who came back.
-- kind: pause_d1 | pause_d3 | winback_d3 | winback_d7
-- channel: pending (claimed, not sent yet) | push | bot | none | failed
CREATE TABLE retention_notifications (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  channel text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX retention_notifications_user_idx ON retention_notifications (user_id, kind, sent_at);
CREATE INDEX retention_notifications_sent_at_idx ON retention_notifications (sent_at);
