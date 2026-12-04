//! JOB-1 to JOB-6: transactional queue, leased claims, prompt delivery and an idle poll backstop.
use crate::{connect, event, log};
use reqwest::Client;
use serde_json::json;
use sqlx::{Postgres, Transaction, postgres::PgConnectOptions};
use std::{env, time::Duration};
use uuid::Uuid;

pub async fn enqueue(tx: &mut Transaction<'_, Postgres>, note: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar!(
        "INSERT INTO jobs (kind, payload) VALUES ('note_email', $1) RETURNING id",
        json!({"note_id": note})
    )
    .fetch_one(&mut **tx)
    .await
}

#[derive(Clone)]
pub struct Jobs {
    db: PgConnectOptions,
    mail: Option<(String, String)>,
    http: Client,
}

#[derive(sqlx::FromRow)]
struct Job {
    id: i64,
    attempts: i32,
    payload: sqlx::types::Json<Payload>,
}

#[derive(serde::Deserialize)]
struct Payload {
    note_id: Uuid,
}

impl Jobs {
    pub fn new(db: PgConnectOptions) -> Self {
        Self {
            db,
            mail: env::var("AGC_EMAIL_URL")
                .ok()
                .filter(|s| !s.is_empty())
                .zip(env::var("AGC_EMAIL_TOKEN").ok().filter(|s| !s.is_empty())),
            http: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()
                .expect("email HTTP client"),
        }
    }

    async fn claim(&self, id: Option<i64>) -> Result<Option<Job>, sqlx::Error> {
        let mut db = connect(&self.db).await?;
        sqlx::query_as!(Job, r#"UPDATE jobs SET locked_until = now() + interval '60 seconds', attempts = attempts + 1
             WHERE id = (SELECT id FROM jobs WHERE ($1::bigint IS NULL OR id = $1) AND kind = 'note_email'
               AND done_at IS NULL AND run_at <= now() AND (locked_until IS NULL OR locked_until < now())
               ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
             RETURNING id, attempts, payload AS "payload: sqlx::types::Json<Payload>""#, id)
            .fetch_optional(&mut db).await
    }

    pub async fn run(&self, id: Option<i64>) -> bool {
        if self.mail.is_none() {
            return false;
        }
        let job = match self.claim(id).await {
            Ok(Some(job)) => job,
            Ok(None) => return false,
            Err(_) => {
                log("warn", "could not claim a job", json!({}));
                return false;
            }
        };
        if self.deliver(&job).await.is_err() {
            let delay = (2_i32.pow(job.attempts.clamp(0, 12) as u32)).min(3600) as f64;
            let result = async {
                let mut db = connect(&self.db).await?;
                sqlx::query!("UPDATE jobs SET locked_until = NULL, run_at = now() + make_interval(secs => $3), last_error = 'note email failed' WHERE id = $1 AND attempts = $2", job.id, job.attempts, delay).execute(&mut db).await
            }.await;
            log(
                "warn",
                "note email failed",
                json!({"job":job.id, "retry_recorded":result.is_ok()}),
            );
        }
        true
    }

    async fn deliver(&self, job: &Job) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut db = connect(&self.db).await?;
        let note = sqlx::query!("SELECT n.id, n.title, u.email FROM notes n JOIN users u ON u.id = n.user_id WHERE n.id = $1", job.payload.note_id)
            .fetch_optional(&mut db).await?;
        if let Some(note) = note {
            let sent = note.email.is_some();
            if let Some(email) = note.email {
                let (url, token) = self.mail.as_ref().expect("mail configured");
                // MAIL-2: the platform deduplicates this stable key even after a crash after sending.
                let response = self.http.post(url).bearer_auth(token).json(&json!({
                    "to":email, "subject":format!("New note: {}", note.title),
                    "text":format!("You added a note: {}", note.title), "key":format!("note-{}/created", note.id)
                })).send().await?;
                if !response.status().is_success() {
                    return Err("email service refused delivery".into());
                }
            }
            event(
                "note.emailed",
                format!("note:{}", note.id),
                vec![],
                json!({"sent":sent}),
            );
        }
        sqlx::query!("UPDATE jobs SET done_at = now(), locked_until = NULL, last_error = NULL WHERE id = $1 AND attempts = $2", job.id, job.attempts)
            .execute(&mut db).await?;
        Ok(())
    }

    pub async fn prune(&self) {
        if env::var("AGC_RUN").as_deref() == Ok("rehearsal") {
            return;
        }
        let deleted = async {
            let mut db = connect(&self.db).await?;
            sqlx::query!("DELETE FROM jobs WHERE done_at < now() - interval '30 days'")
                .execute(&mut db)
                .await
        }
        .await;
        match deleted {
            Ok(result) => log(
                "info",
                "deleted jobs done over 30 days ago",
                json!({"count": result.rows_affected()}),
            ),
            Err(_) => log("warn", "could not delete old jobs", json!({})),
        }
    }
}
