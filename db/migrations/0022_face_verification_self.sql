-- Voluntary face verification: a finished user who isn't verified can take the
-- face check on their own to get the "verified" badge (source 'self'). Same
-- comparison as the admin-required flow, but it never blocks the user.
ALTER TABLE face_verifications DROP CONSTRAINT IF EXISTS face_verifications_source_check;
ALTER TABLE face_verifications
  ADD CONSTRAINT face_verifications_source_check CHECK (source IN ('admin', 'signup', 'self'));
