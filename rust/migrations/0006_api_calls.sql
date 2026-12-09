-- AUTH-9: one authorized MCP or edge-sign-in request, not a browser session.
CREATE TABLE api_calls (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  method text NOT NULL,
  path text NOT NULL,
  via text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX api_calls_user ON api_calls (user_id);
CREATE INDEX api_calls_expiry ON api_calls (expires_at);
