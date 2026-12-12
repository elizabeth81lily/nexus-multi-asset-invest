CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY,
  email TEXT,
  full_name TEXT,
  country_code TEXT,
  phone TEXT,
  investment_goal TEXT,
  kyc_status TEXT NOT NULL DEFAULT 'not_submitted'
    CHECK (kyc_status IN ('not_submitted', 'pending_approval', 'approved', 'rejected')),
  kyc_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kyc_submissions (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user_profiles(user_id),
  document_type TEXT NOT NULL CHECK (document_type IN ('passport', 'drivers_license')),
  front_path TEXT NOT NULL,
  back_path TEXT,
  selfie_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval', 'approved', 'rejected')),
  rejection_reason TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT
);

CREATE INDEX IF NOT EXISTS kyc_submissions_status_submitted_idx
  ON kyc_submissions(status, submitted_at);
CREATE INDEX IF NOT EXISTS kyc_submissions_user_submitted_idx
  ON kyc_submissions(user_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS kyc_review_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id UUID NOT NULL REFERENCES kyc_submissions(id),
  user_id TEXT NOT NULL REFERENCES user_profiles(user_id),
  admin_user_id TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL CHECK (new_status IN ('approved', 'rejected')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
