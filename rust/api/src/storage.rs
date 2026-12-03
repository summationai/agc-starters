//! STOR-1 to STOR-7. Optional S3-compatible storage; nothing reads its environment until a helper is called.
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, TimeDelta, Utc};
use hmac::{Hmac, Mac};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, time::Duration};
use uuid::Uuid;

pub type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;
const ALGORITHM: &str = "AWS4-HMAC-SHA256";

#[cfg(test)]
mod tests;

#[derive(Serialize)]
pub struct Upload {
    pub url: String,
    pub fields: BTreeMap<String, String>,
    pub key: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Download {
    Signed(String),
    Refused {
        status: u16,
        code: &'static str,
        message: &'static str,
    },
}

fn setting(name: &str) -> Option<String> {
    env::var(name).ok().filter(|s| !s.is_empty())
}

struct Store {
    bucket: String,
    endpoint: String,
    gateway: Option<String>,
    region: String,
    prefix: String,
    fallback: Option<(String, String)>,
    max_bytes: u64,
    mirror: bool,
    http: Client,
}

impl Store {
    fn from_env() -> Result<Self> {
        let bucket = setting("AGC_STORAGE_BUCKET")
            .ok_or("Declare [storage] in agentcloud.toml to set AGC_STORAGE_BUCKET.")?;
        let endpoint = setting("AGC_STORAGE_ENDPOINT").ok_or("Missing AGC_STORAGE_ENDPOINT")?;
        let gateway = setting("AGC_STORAGE_GATEWAY_URL")
            .map(|s| base(&s, true))
            .transpose()?;
        Ok(Self {
            bucket,
            endpoint: base(&endpoint, false)?,
            gateway,
            region: setting("AGC_STORAGE_REGION").unwrap_or_else(|| "auto".into()),
            prefix: setting("AGC_STORAGE_PREFIX").unwrap_or_default(),
            fallback: setting("AGC_STORAGE_FALLBACK_BUCKET").map(|b| {
                (
                    b,
                    setting("AGC_STORAGE_FALLBACK_PREFIX").unwrap_or_default(),
                )
            }),
            max_bytes: (setting("AGC_STORAGE_MAX_OBJECT_MB")
                .as_deref()
                .unwrap_or("25")
                .parse::<f64>()?
                * 1024.0
                * 1024.0) as u64,
            mirror: setting("AGENTCLOUD_MIRROR").is_some(),
            // STOR-5: reqwest uses HTTPS_PROXY and NO_PROXY by default; path style keeps the proxy host unchanged.
            http: client()?,
        })
    }

    fn browser(&self, url: String) -> String {
        match &self.gateway {
            Some(gateway) => format!(
                "{gateway}{}",
                url.strip_prefix(&self.endpoint)
                    .expect("signed from endpoint")
            ),
            None => url,
        }
    }

    fn object(&self, bucket: &str, key: &str) -> String {
        format!(
            "{}/{}/{}",
            self.endpoint,
            encode(bucket),
            key.split('/').map(encode).collect::<Vec<_>>().join("/")
        )
    }
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

fn base(s: &str, https_only: bool) -> Result<String> {
    let url = Url::parse(s)?;
    if !(url.scheme() == "https" || (!https_only && url.scheme() == "http"))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid storage base URL".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn checked(key: &str) -> Result<()> {
    if key.encode_utf16().count() > 512
        || key.contains("${")
        || key.contains('\\')
        || key.chars().any(char::is_control)
        || key.split('/').any(|s| matches!(s, "" | "." | ".."))
    {
        return Err("A storage key must be a relative name like receipts/scan.pdf.".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Credentials {
    access_key_id: String,
    secret_access_key: String,
    token: Option<String>,
    expiration: Option<DateTime<Utc>>,
}

// Fetch fresh task credentials for each signing operation, including the GET after a HEAD. Never send the task token
// through the storage proxy. The platform supplies the container URI; it is not request input.
async fn credentials(minimum: TimeDelta) -> Result<Credentials> {
    match (
        setting("AGC_STORAGE_ACCESS_KEY_ID"),
        setting("AGC_STORAGE_SECRET_ACCESS_KEY"),
    ) {
        (Some(access_key_id), Some(secret_access_key)) => {
            return Ok(Credentials {
                access_key_id,
                secret_access_key,
                token: None,
                expiration: None,
            });
        }
        (None, None) => {}
        _ => return Err("Set both AGC_STORAGE HMAC keys or neither.".into()),
    }
    let url = setting("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
        .map(|path| format!("http://169.254.170.2{path}"))
        .or_else(|| setting("AWS_CONTAINER_CREDENTIALS_FULL_URI"))
        .ok_or("No storage credentials configured")?;
    let mut req = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()?
        .get(url);
    let token = match setting("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE") {
        Some(file) => Some(std::fs::read_to_string(file)?),
        None => setting("AWS_CONTAINER_AUTHORIZATION_TOKEN"),
    };
    if let Some(token) = token {
        req = req.header("authorization", token.trim());
    }
    // Don't let reqwest errors reveal a credential endpoint's response or URL.
    let response = req
        .send()
        .await
        .map_err(|_| "Storage credential service unavailable")?;
    if !response.status().is_success() {
        return Err("Storage credential service refused the request".into());
    }
    let creds: Credentials = response
        .json()
        .await
        .map_err(|_| "Invalid container credentials")?;
    if creds
        .expiration
        .is_none_or(|expires| expires - Utc::now() < minimum)
    {
        return Err("Storage credentials expire too soon after refresh.".into());
    }
    Ok(creds)
}

pub async fn sign_upload(key: &str) -> Result<Upload> {
    // Validate the key callers will later pass back to download or delete, including the UUID.
    let key = format!("{}/{key}", Uuid::new_v4());
    checked(&key)?;
    let store = Store::from_env()?;
    let creds = credentials(TimeDelta::minutes(11)).await?;
    Ok(upload(&store, key, &creds, Utc::now()))
}

fn upload(store: &Store, key: String, creds: &Credentials, now: DateTime<Utc>) -> Upload {
    let scope = scope(now, &store.region);
    let mut fields: BTreeMap<String, String> = BTreeMap::from([
        ("key".into(), format!("{}{key}", store.prefix)),
        ("x-amz-algorithm".into(), ALGORITHM.into()),
        (
            "x-amz-credential".into(),
            format!("{}/{scope}", creds.access_key_id),
        ),
        ("x-amz-date".into(), stamp(now)),
    ]);
    if let Some(token) = &creds.token {
        fields.insert("x-amz-security-token".into(), token.clone());
    }
    let mut conditions = vec![
        json!({"bucket": store.bucket}),
        json!(["content-length-range", 0, store.max_bytes]),
    ];
    conditions.extend(fields.iter().map(|(k, v)| json!({k:v})));
    let policy = STANDARD.encode(json!({"expiration": (now + TimeDelta::minutes(10)).to_rfc3339(), "conditions": conditions}).to_string());
    fields.insert(
        "x-amz-signature".into(),
        signature(creds, now, &store.region, &policy),
    );
    fields.insert("policy".into(), policy);
    Upload {
        url: store.browser(format!("{}/{}", store.endpoint, encode(&store.bucket))),
        fields,
        key,
    }
}

pub async fn sign_download(key: &str, may_read: impl Future<Output = bool>) -> Result<Download> {
    checked(key)?;
    if !may_read.await {
        return Ok(Download::Refused {
            status: 403,
            code: "forbidden",
            message: "You can’t see this file.",
        });
    }
    let store = Store::from_env()?;
    let current = store.object(&store.bucket, &format!("{}{key}", store.prefix));
    let head = store
        .http
        .head(presign(
            &current,
            "HEAD",
            60,
            &store.region,
            &credentials(TimeDelta::minutes(1)).await?,
            Utc::now(),
        )?)
        .send()
        .await;
    let target = match status(head)? {
        s if s.is_success() => current,
        StatusCode::NOT_FOUND if store.mirror => {
            return Ok(Download::Refused {
                status: 404,
                code: "not_on_mirror",
                message: "This file isn't on this mirror",
            });
        }
        StatusCode::NOT_FOUND => match &store.fallback {
            Some((bucket, prefix)) => store.object(bucket, &format!("{prefix}{key}")),
            None => {
                return Ok(Download::Refused {
                    status: 404,
                    code: "not_found",
                    message: "There’s no such file.",
                });
            }
        },
        other => return Err(format!("Storage HEAD answered {other}").into()),
    };
    let creds = credentials(TimeDelta::minutes(11)).await?;
    Ok(Download::Signed(store.browser(presign(
        &target,
        "GET",
        300,
        &store.region,
        &creds,
        Utc::now(),
    )?)))
}

pub async fn delete(key: &str) -> Result<()> {
    checked(key)?;
    let store = Store::from_env()?;
    let target = store.object(&store.bucket, &format!("{}{key}", store.prefix));
    let url = presign(
        &target,
        "DELETE",
        60,
        &store.region,
        &credentials(TimeDelta::minutes(1)).await?,
        Utc::now(),
    )?;
    let status = status(store.http.request(Method::DELETE, url).send().await)?;
    if status.is_success() || status == StatusCode::NOT_FOUND {
        Ok(())
    } else {
        Err(format!("Storage DELETE answered {status}").into())
    }
}

fn status(r: reqwest::Result<reqwest::Response>) -> Result<StatusCode> {
    Ok(r.map_err(|_| "Storage endpoint unavailable")?.status())
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
fn date(t: DateTime<Utc>) -> String {
    t.format("%Y%m%d").to_string()
}
fn stamp(t: DateTime<Utc>) -> String {
    t.format("%Y%m%dT%H%M%SZ").to_string()
}
fn scope(t: DateTime<Utc>, region: &str) -> String {
    format!("{}/{region}/s3/aws4_request", date(t))
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn hmac(key: &[u8], value: &str) -> Vec<u8> {
    let mut h = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    h.update(value.as_bytes());
    h.finalize().into_bytes().to_vec()
}
fn signature(creds: &Credentials, t: DateTime<Utc>, region: &str, data: &str) -> String {
    let key = [date(t).as_str(), region, "s3", "aws4_request"]
        .into_iter()
        .fold(
            format!("AWS4{}", creds.secret_access_key).into_bytes(),
            |k, s| hmac(&k, s),
        );
    hex(&hmac(&key, data))
}
fn presign(
    target: &str,
    method: &str,
    expires: u32,
    region: &str,
    creds: &Credentials,
    now: DateTime<Utc>,
) -> Result<String> {
    let url = Url::parse(target)?;
    let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let scope = scope(now, region);
    let timestamp = stamp(now);
    let mut fields = BTreeMap::from([
        ("X-Amz-Algorithm", ALGORITHM.to_owned()),
        (
            "X-Amz-Credential",
            format!("{}/{scope}", creds.access_key_id),
        ),
        ("X-Amz-Date", timestamp.clone()),
        ("X-Amz-Expires", expires.to_string()),
        ("X-Amz-SignedHeaders", "host".into()),
    ]);
    if let Some(token) = &creds.token {
        fields.insert("X-Amz-Security-Token", token.clone());
    }
    let query = fields
        .iter()
        .map(|(k, v)| format!("{k}={}", encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    let canonical = format!(
        "{method}\n{}\n{query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD",
        url.path()
    );
    let sign = format!(
        "{ALGORITHM}\n{timestamp}\n{scope}\n{}",
        hex(&Sha256::digest(canonical))
    );
    Ok(format!(
        "{target}?{query}&X-Amz-Signature={}",
        signature(creds, now, region, &sign)
    ))
}
