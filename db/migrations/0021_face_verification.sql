-- Face verification (KYC-style selfie check). An admin can require a user to
-- verify their face; until they pass (or an admin approves) every API call
-- except the verification endpoints answers 403 face_verification_required.
-- Selfies live in the private 'face-verification' bucket for 7 days
-- (FACE_SELFIE_RETENTION_DAYS); a daily job deletes them and sets photos_deleted_at.
-- Also a signup step (moderation_config.face_verify_signup), right before the
-- profile-photo step: the selfie is the reference the photos are compared to.
ALTER TABLE users
  ADD COLUMN face_verification_required_at timestamptz,
  ADD COLUMN face_verified_at timestamptz;

CREATE TABLE face_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- pending_photos: signup selfie captured before any profile photo exists;
  -- compared with the profile photos once they're uploaded.
  status text NOT NULL CHECK (status IN ('passed', 'review', 'approved', 'rejected', 'pending_photos')),
  source text NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'signup')),
  profile_match real,
  self_consistency real,
  yaw_front real,
  yaw_left real,
  yaw_right real,
  error text,
  front_path text,          -- private bucket 'face-verification'
  left_path text,
  right_path text,
  photos_deleted_at timestamptz,
  ref_embedding real[],     -- front selfie embedding (signup); cleared with the selfie files
  decided_by uuid,          -- admin, for approved / rejected
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX face_verifications_status_created_idx ON face_verifications (status, created_at DESC);
CREATE INDEX face_verifications_user_created_idx ON face_verifications (user_id, created_at DESC);

ALTER TABLE moderation_config
  ADD COLUMN face_verify_signup boolean NOT NULL DEFAULT true;
