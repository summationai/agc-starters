use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, State, rejection::JsonRejection},
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{delete, get},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::PgPoolOptions};
use starter_api::{
    database, event,
    jobs::{self, Jobs},
    log, required, shutdown,
};
use std::{
    env,
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::net::TcpListener;
use uuid::Uuid;

#[derive(Clone)]
struct App {
    pool: PgPool,
    jobs: Jobs,
}

struct Identity {
    id: Uuid,
    via: Option<String>,
}

impl<S: Sync> FromRequestParts<S> for Identity {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        // AUTH-9: PSVC-3 and PSVC-5 make this a trusted hop. Never route ingress to this service.
        let id = parts
            .headers
            .get("x-starter-user-id")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "unauthorized", "Sign in first."))?;
        let via = parts
            .headers
            .get("x-starter-via")
            .and_then(|h| URL_SAFE_NO_PAD.decode(h.as_bytes()).ok())
            .and_then(|b| String::from_utf8(b).ok());
        Ok(Self { id, via })
    }
}

#[derive(Serialize)]
struct Note {
    id: Uuid,
    title: String,
    created_at: DateTime<Utc>,
    via: Option<String>,
}

#[derive(Deserialize)]
struct NoteIn {
    title: String,
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"error":{"code":code,"message":message}})),
    )
        .into_response()
}
fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "not_found", "No such note.")
}

fn database_error(e: sqlx::Error) -> Response {
    if e.as_database_error()
        .is_some_and(|e| e.is_unique_violation())
    {
        return error(
            StatusCode::CONFLICT,
            "duplicate",
            "You already have a note with that title.",
        );
    }
    // No SQL arguments, user data or connection details in logs.
    log(
        "error",
        "notes database request failed",
        json!({"sqlstate": e.as_database_error().and_then(|e| e.code())}),
    );
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "database_unavailable",
        "The notes database is temporarily unavailable.",
    )
}

async fn list(State(app): State<App>, who: Identity) -> Result<Json<Vec<Note>>, Response> {
    let notes = sqlx::query_as!(Note, "SELECT id, title, created_at, via FROM notes WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100", who.id)
        .fetch_all(&app.pool).await.map_err(database_error)?;
    Ok(Json(notes))
}

async fn create(
    State(app): State<App>,
    who: Identity,
    body: Result<Json<NoteIn>, JsonRejection>,
) -> Result<impl IntoResponse, Response> {
    let Json(input) = body.map_err(|e| {
        if e.status() == StatusCode::UNSUPPORTED_MEDIA_TYPE {
            error(
                e.status(),
                "json_required",
                "Send a JSON body (Content-Type: application/json).",
            )
        } else {
            error(StatusCode::BAD_REQUEST, "invalid", "Send a note title.")
        }
    })?;
    let title = input.title.trim();
    if title.is_empty() || title.contains('\0') || title.encode_utf16().count() > 200 {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "invalid",
            "A note title must be 1 to 200 characters.",
        ));
    }
    let mut tx = app.pool.begin().await.map_err(database_error)?;
    let note = sqlx::query_as!(Note, "INSERT INTO notes (user_id, title, via) VALUES ($1, $2, $3) RETURNING id, title, created_at, via", who.id, title, who.via)
        .fetch_one(&mut *tx).await.map_err(database_error)?;
    let job = jobs::enqueue(&mut tx, note.id)
        .await
        .map_err(database_error)?;
    tx.commit().await.map_err(database_error)?;
    event(
        "note.created",
        format!("note:{}", note.id),
        vec![format!("user:{}", who.id)],
        json!({}),
    );
    // JOB-5: never wait for the email in the response. The private jobs process recovers an unfinished lease.
    tokio::spawn(async move {
        app.jobs.run(Some(job)).await;
    });
    Ok((StatusCode::CREATED, Json(note)))
}

async fn remove(
    State(app): State<App>,
    who: Identity,
    Path(id): Path<String>,
) -> Result<Json<Value>, Response> {
    let id = Uuid::parse_str(&id).map_err(|_| not_found())?;
    let result = sqlx::query!(
        "DELETE FROM notes WHERE id = $1 AND user_id = $2",
        id,
        who.id
    )
    .execute(&app.pool)
    .await
    .map_err(database_error)?;
    if result.rows_affected() == 0 {
        return Err(not_found());
    }
    event(
        "note.deleted",
        format!("note:{id}"),
        vec![format!("user:{}", who.id)],
        json!({}),
    );
    Ok(Json(json!({"deleted": id})))
}

async fn health() -> Json<Value> {
    Json(json!({"status": "ok"}))
}

fn router(app: App) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/notes", get(list).post(create))
        .route("/api/notes/{id}", delete(remove))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found", "No such API route.") })
        .with_state(app)
}

#[tokio::main]
async fn main() {
    let port = required("PORT").parse::<u16>().unwrap_or_else(|_| {
        log("error", "Invalid PORT", json!({}));
        std::process::exit(1);
    });
    let db = database();
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .min_connections(0)
        .idle_timeout(Duration::from_secs(60))
        .acquire_timeout(Duration::from_secs(10))
        .connect_lazy_with(db.clone());
    let app = router(App {
        pool,
        jobs: Jobs::new(db),
    });
    // A native mirror shares the host network; only there use loopback. In a release the platform isolates the pod.
    let host = if env::var("AGENTCLOUD_MIRROR").is_ok() {
        Ipv4Addr::LOCALHOST
    } else {
        Ipv4Addr::UNSPECIFIED
    };
    let listener = TcpListener::bind(SocketAddrV4::new(host, port))
        .await
        .unwrap_or_else(|_| {
            log("error", "Could not bind PORT", json!({}));
            std::process::exit(1);
        });
    log(
        "info",
        "api ready",
        json!({"port": listener.local_addr().expect("bound listener").port()}),
    );
    if axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await
        .is_err()
    {
        log("error", "API server stopped unexpectedly", json!({}));
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn auth_9_notes_refuse_missing_or_malformed_identity_before_database_access() {
        let db = "postgresql://localhost/unreachable"
            .parse::<sqlx::postgres::PgConnectOptions>()
            .unwrap();
        let app = router(App {
            pool: PgPoolOptions::new().connect_lazy_with(db.clone()),
            jobs: Jobs::new(db),
        });
        for (method, path) in [
            ("GET", "/api/notes"),
            ("POST", "/api/notes"),
            ("DELETE", "/api/notes/1"),
        ] {
            for identity in [None, Some("not-a-uuid")] {
                let mut req = Request::builder().method(method).uri(path);
                if let Some(value) = identity {
                    req = req.header("x-starter-user-id", value);
                }
                assert_eq!(
                    app.clone()
                        .oneshot(req.body(Body::empty()).unwrap())
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
            }
        }
        assert_eq!(
            app.oneshot(Request::get("/api/health").body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
}
