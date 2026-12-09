//! AUTH-8/9: app sessions are bearer cookies. Neither the route to this service nor an identity header signs anyone in.
use axum::http::{HeaderMap, header::COOKIE};
use chrono::{DateTime, Utc};
use reqwest::{Client, redirect::Policy};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::time::Duration;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

#[derive(Clone)]
pub struct Sessions {
    pool: PgPool,
    client: Client,
    users_url: String,
    auth_token: String,
    cookie_name: &'static str,
}

pub struct SessionUser {
    pub id: Uuid,
    pub role: Option<String>,
}

pub fn token_hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(key, value)| (key.trim() == name).then_some(value.trim()))
        // The sign-in callback mints 32 random bytes as unpadded base64url.
        .filter(|v| {
            v.len() == 43
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .map(token_hash)
}

impl Sessions {
    pub fn new(
        pool: PgPool,
        auth_url: &str,
        auth_token: String,
        on_mirror: bool,
    ) -> Result<Self, reqwest::Error> {
        Ok(Self {
            pool,
            client: Client::builder()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(5))
                .build()?,
            users_url: format!("{}/users", auth_url.trim_end_matches('/')),
            auth_token,
            cookie_name: if on_mirror {
                "session"
            } else {
                "__Host-session"
            },
        })
    }

    pub async fn authenticate(
        &self,
        headers: &HeaderMap,
    ) -> Result<Option<SessionUser>, sqlx::Error> {
        let Some(key) = cookie(headers, self.cookie_name) else {
            return Ok(None);
        };
        let until = Instant::now() + Duration::from_secs(6);
        loop {
            let row = sqlx::query_as::<_, (Uuid, Option<String>, DateTime<Utc>, bool, bool)>(
                "SELECT u.id, u.role, s.expires_at - interval '1 day',
                        s.checked_at IS NOT DISTINCT FROM 'infinity',
                        coalesce(s.checked_at, s.expires_at - interval '1 day') <= now() - interval '5 minutes'
                 FROM sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.token_hash = $1 AND s.expires_at > now() AND s.checked_at IS DISTINCT FROM '-infinity'",
            ).bind(&key).fetch_optional(&self.pool).await?;
            let Some((id, role, started, asking, due)) = row else {
                return Ok(None);
            };
            if !asking && !due {
                return Ok(Some(SessionUser { id, role }));
            }
            if Instant::now() >= until {
                return Ok(None);
            }
            if !asking && self.claim(&key).await? {
                self.recheck(&key, id, started).await?;
                // Look up again: the answer may have ended the session or changed its role.
                continue;
            }
            // Same row and claim convention as Hono. Never let someone in while either process is asking.
            sleep(Duration::from_millis(250)).await;
        }
    }

    async fn claim(&self, key: &str) -> Result<bool, sqlx::Error> {
        let result = sqlx::query(
            "UPDATE sessions SET checked_at = 'infinity' WHERE token_hash = $1 AND expires_at > now()
             AND checked_at IS DISTINCT FROM '-infinity'
             AND coalesce(checked_at, expires_at - interval '1 day') <= now() - interval '5 minutes'",
        ).bind(key).execute(&self.pool).await?;
        Ok(result.rows_affected() == 1)
    }

    async fn recheck(
        &self,
        key: &str,
        id: Uuid,
        started: DateTime<Utc>,
    ) -> Result<(), sqlx::Error> {
        match self
            .client
            .get(format!("{}/{id}", self.users_url))
            .bearer_auth(&self.auth_token)
            .header(
                "x-agc-session-start",
                started.timestamp_millis().to_string(),
            )
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => {
                if let Ok(body) = res.json::<Value>().await
                    && let Some(role) = body.get("user").and_then(|u| u.get("role"))
                {
                    let role = role.as_str().filter(|r| matches!(*r, "owner" | "member"));
                    // Publish freshness only after storing the role. A failed write leaves the claim refused.
                    sqlx::query("UPDATE users SET role = $2 WHERE id = $1")
                        .bind(id)
                        .bind(role)
                        .execute(&self.pool)
                        .await?;
                }
            }
            Ok(res) if !res.status().is_server_error() => {
                if sqlx::query("DELETE FROM sessions WHERE token_hash = $1")
                    .bind(key)
                    .execute(&self.pool)
                    .await
                    .is_err()
                {
                    // Even if this write fails, 'infinity' is not admitted and cannot be reclaimed.
                    sqlx::query(
                        "UPDATE sessions SET checked_at = '-infinity' WHERE token_hash = $1",
                    )
                    .bind(key)
                    .execute(&self.pool)
                    .await?;
                }
                return Ok(());
            }
            // AUTH-8: an unavailable platform doesn't sign everyone out. The attempt still counts.
            _ => crate::log(
                "warn",
                "session recheck unanswered, keeping the session",
                serde_json::json!({"user": id}),
            ),
        }
        sqlx::query("UPDATE sessions SET checked_at = now() WHERE token_hash = $1")
            .bind(key)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
