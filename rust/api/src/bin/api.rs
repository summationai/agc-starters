use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, State, rejection::JsonRejection},
    http::{Method, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
    routing::{delete, get},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::PgPoolOptions};
use starter_api::{
    database, event,
    jobs::{self, Jobs},
    log, required,
    session::{Sessions, token_hash},
    shutdown,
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
    sessions: Option<Sessions>,
}

struct Identity {
    id: Uuid,
    via: Option<String>,
}

impl FromRequestParts<App> for Identity {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, Self::Rejection> {
        // SEC-6: direct browser writes don't pass through Hono's origin check.
        if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS)
            && !own_origin(parts)
        {
            return Err(error(
                StatusCode::FORBIDDEN,
                "cross_origin",
                "Changes come from this app’s own pages.",
            ));
        }
        if let Some(sessions) = &app.sessions
            && let Some(user) = sessions
                .authenticate(&parts.headers)
                .await
                .map_err(database_error)?
        {
            return Ok(Self {
                id: user.id,
                via: None,
            });
        }
        // AUTH-9: only an opaque, single-use database credential can carry a request with no app session.
        if let Some(token) = parts.headers.get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok()).and_then(|h| h.strip_prefix("Bearer "))
            .filter(|t| t.len() == 43 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)))
            && let Some((id, via)) = sqlx::query_as::<_, (Uuid, Option<String>)>(
                "DELETE FROM api_calls WHERE token_hash = $1 AND method = $2 AND path = $3 AND expires_at > now()
                 RETURNING user_id, via",
            ).bind(token_hash(token)).bind(parts.method.as_str())
                .bind(parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or(""))
                .fetch_optional(&app.pool).await.map_err(database_error)?
        {
            return Ok(Self { id, via });
        }
        Err(error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Sign in first.",
        ))
    }
}

fn own_origin(parts: &Parts) -> bool {
    if let Some(origin) = parts.headers.get(header::ORIGIN) {
        let host = parts
            .headers
            .get(header::HOST)
            .and_then(|h| h.to_str().ok())
            .or_else(|| parts.uri.authority().map(|a| a.as_str()));
        return origin
            .to_str()
            .ok()
            .and_then(|s| url::Url::parse(s).ok())
            .is_some_and(|url| {
                matches!(url.scheme(), "http" | "https")
                    && host.is_some_and(|h| {
                        h.eq_ignore_ascii_case(
                            &url[url::Position::BeforeHost..url::Position::AfterPort],
                        )
                    })
            });
    }
    parts
        .headers
        .get("sec-fetch-site")
        .is_none_or(|site| site == "same-origin" || site == "none")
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
    let on_mirror = env::var("AGENTCLOUD_MIRROR").is_ok_and(|value| !value.is_empty());
    let sessions = if env::var("AGC_AUTH_PROVIDER").as_deref() == Ok("edge") {
        None // AUTH-7: a target's own sign-in has no app session.
    } else {
        Some(
            Sessions::new(
                pool.clone(),
                &required("AGC_AUTH_URL"),
                required("AGC_AUTH_TOKEN"),
                on_mirror,
            )
            .unwrap_or_else(|_| {
                log(
                    "error",
                    "Could not start the session recheck client",
                    json!({}),
                );
                std::process::exit(1);
            }),
        )
    };
    let app = router(App {
        pool,
        jobs: Jobs::new(db),
        sessions,
    });
    // A native mirror shares the host network; only there use loopback. In a release the platform isolates the pod.
    let host = if on_mirror {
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
    async fn auth_9_notes_refuse_missing_or_forged_identity_before_database_access() {
        let db = "postgresql://localhost/unreachable"
            .parse::<sqlx::postgres::PgConnectOptions>()
            .unwrap();
        let pool = PgPoolOptions::new().connect_lazy_with(db.clone());
        let sessions =
            Sessions::new(pool.clone(), "http://127.0.0.1:9", "fake".into(), false).unwrap();
        let app = router(App {
            pool,
            jobs: Jobs::new(db),
            sessions: Some(sessions),
        });
        for (method, path) in [
            ("GET", "/api/notes"),
            ("POST", "/api/notes"),
            ("DELETE", "/api/notes/1"),
        ] {
            for identity in [None, Some("00000000-0000-4000-8000-0000000000a1")] {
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
