use serde_json::json;
use starter_api::{database, jobs::Jobs, log, required, shutdown};
use std::{env, time::Duration};
use tokio::time::{Instant, sleep};

fn seconds(name: &str, default: f64) -> Duration {
    let value = env::var(name).ok().and_then(|s| s.parse::<f64>().ok());
    Duration::from_secs_f64(
        value
            .filter(|v| v.is_finite() && *v > 0.0 && *v <= 86_400.0)
            .unwrap_or(default),
    )
}

#[tokio::main]
async fn main() {
    let db = database();
    required("AGC_EMAIL_URL");
    required("AGC_EMAIL_TOKEN");
    let jobs = Jobs::new(db);
    let poll = seconds("WORKER_POLL_SECONDS", 10.0);
    let ceiling = seconds("WORKER_IDLE_MAX_SECONDS", 3600.0); // JOB-4: let the database sleep between idle polls.
    let mut wait = poll;
    let mut prune_at = Instant::now();
    // Record a stop even during a delivery. The loop finishes that delivery before it exits.
    let (stop, mut stopping) = tokio::sync::watch::channel(false);
    let signal = tokio::spawn(async move {
        shutdown().await;
        let _ = stop.send(true);
    });
    log("info", "worker ready", json!({}));
    while !*stopping.borrow() {
        if Instant::now() >= prune_at {
            jobs.prune().await;
            prune_at = Instant::now() + Duration::from_secs(86_400);
        }
        if *stopping.borrow() {
            break;
        }
        if jobs.run(None).await {
            wait = poll;
            continue;
        }
        tokio::select! { _ = sleep(wait) => {}, _ = stopping.changed() => break }
        wait = (wait * 2).min(ceiling);
    }
    signal.abort();
    log("info", "worker stopped", json!({}));
}
