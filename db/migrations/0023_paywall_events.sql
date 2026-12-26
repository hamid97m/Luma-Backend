-- Paywall telemetry: who saw a limit or the plans sheet, and how far they went
-- towards buying. Only allowlisted codes go in; never user-typed content.

CREATE TABLE paywall_events (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  source text,
  detail text,
  platform text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX paywall_events_created_at_idx ON paywall_events (created_at);
CREATE INDEX paywall_events_user_idx ON paywall_events (user_id, created_at);
