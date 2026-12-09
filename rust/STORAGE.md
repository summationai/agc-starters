# Files people upload

Declare `[storage]` in `agentcloud.toml` and run `agc up` again. The Rust helper reads `AGC_STORAGE_*` only when called. Store the relative key and its owner, never the object bytes or the signed URL.

An optional migration:

```sql
CREATE TABLE uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  key text NOT NULL UNIQUE
);
CREATE INDEX uploads_user_id ON uploads(user_id);
```

Register `POST /api/uploads` and `GET /api/uploads/download?key=...` in Hono and forward with `forwardApi` (AUTH-9). In the Axum handlers use the same `Identity` extractor as notes to authenticate the request and scope it to the caller. The examples below are the two handlers' core; the starter does not install either route or table.

```rust
use starter_api::storage::{sign_upload, sign_download, Download};

// POST /api/uploads: `name` comes from the validated JSON body.
let upload = sign_upload(&format!("{}/{name}", who.id)).await?;
sqlx::query("INSERT INTO uploads (user_id, key) VALUES ($1, $2)")
    .bind(who.id).bind(&upload.key).execute(&app.pool).await?;
// Reply with `upload` as JSON, Cache-Control: no-store. The browser sends the
// signed fields and its file to upload.url, never through Hono or Axum.

// GET /api/uploads/download?key=...: enforce row ownership before asking S3.
let owns: bool = sqlx::query_scalar(
    "SELECT EXISTS (SELECT 1 FROM uploads WHERE user_id = $1 AND key = $2)"
).bind(who.id).bind(&key).fetch_one(&app.pool).await?;
// Return 403 before calling the helper when the caller doesn't own this row.
if !owns { return Err(forbidden()); }
match sign_download(&key, async { true }).await? {
    Download::Signed(url) => { /* 200 JSON {url}, Cache-Control: no-store */ }
    Download::Refused { status, code, message } => {
        /* status and JSON {error: {code, message}}, Cache-Control: no-store */
    }
}
```

For a refused owner check, the helper returns 403 without contacting the bucket. A missing mirror object returns 404 `not_on_mirror` and never reads production's bucket. A rehearsal may use its read-only fallback on a miss. To delete, check ownership first and call `storage::delete(&key)`; it can remove an object only from the current bucket and prefix.
