use serde_json::{Value, json};
use sqlx::{ConnectOptions, PgConnection, postgres::PgConnectOptions};
use std::{env, str::FromStr, time::Duration};

pub mod jobs;
pub mod session;
pub mod storage;

pub fn log(level: &str, msg: &str, attrs: Value) {
    println!("{}", json!({"level": level, "msg": msg, "attrs": attrs}));
}

pub fn event(name: &str, entity: String, related: Vec<String>, attrs: Value) {
    println!(
        "{}",
        json!({"agc":"event", "name":name, "entity":entity, "related":related, "status":"ok", "attrs":attrs})
    );
}

pub fn required(name: &str) -> String {
    env::var(name)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            eprintln!(
                "{}",
                json!({"level":"error", "msg":format!("Missing {name}")})
            );
            std::process::exit(1);
        })
}

// DATA-1: honor the supplied verify-full URL and native TLS roots, with no settings of our own.
pub fn database() -> PgConnectOptions {
    PgConnectOptions::from_str(&required("DATABASE_URL")).unwrap_or_else(|_| {
        eprintln!("{}", json!({"level":"error", "msg":"Invalid DATABASE_URL"}));
        std::process::exit(1);
    })
}

pub async fn connect(options: &PgConnectOptions) -> Result<PgConnection, sqlx::Error> {
    tokio::time::timeout(Duration::from_secs(10), options.connect())
        .await
        .unwrap_or(Err(sqlx::Error::PoolTimedOut))
}

pub async fn shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
}
