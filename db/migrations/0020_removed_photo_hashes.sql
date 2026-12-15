-- SHA-256 of photos deleted by a photo-review pause, so the same files can't be
-- uploaded again to lift it. Cleared when an admin resumes the account.
CREATE TABLE removed_photo_hashes (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, hash)
);
