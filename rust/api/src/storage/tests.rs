use super::*;
use axum::{Router, extract::Request};
use serde_json::Value;
use std::{
    process::Command,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const CHILD: &str = "STORAGE_TEST_SCENARIO";
const KEY: &str = "receipts/café +.pdf";

#[test]
fn stor_3_4_s3_signature_matches_botocore() {
    let creds = Credentials {
        access_key_id: "test-static".into(),
        secret_access_key: "test-hmac".into(),
        token: None,
        expiration: None,
    };
    let now = "2026-10-15T12:30:00Z".parse().unwrap();
    let object = "https://storage.example.test:8443/bucket/local/caf%C3%A9%20%2B.pdf";
    // botocore's S3SigV4QueryAuth on the same method, URL, clock and fake keys.
    for (method, expected) in [
        (
            "GET",
            "e5c14ef0b03a76b2beff061ad68a90fe93e57a3aeb1d1f2d448a5c0ceb8421e2",
        ),
        (
            "HEAD",
            "7bc4b1561b8e75898982f0f0f66212c291c3214f7487482f8e8ab4dd0f95a5de",
        ),
        (
            "DELETE",
            "6db323f545e9ef164c5b4c07b873ba28fd9a063070d8bc27c8762d112e77f8ca",
        ),
    ] {
        let url = presign(object, method, 300, "us-east-1", &creds, now).unwrap();
        assert_eq!(url.rsplit_once('=').unwrap().1, expected);
    }
}

#[tokio::test]
async fn stor_1_to_7_fake_s3() {
    if let Some(case) = setting(CHILD) {
        scenario(&case).await;
        return;
    }

    let seen = Arc::new(Mutex::new(Vec::new()));
    let writes = seen.clone();
    let server = Router::new().fallback(move |r: Request| {
        let writes = writes.clone();
        async move {
            let path = r.uri().path();
            if path.starts_with("/creds") {
                let minutes = if path == "/creds-short" { 2 } else { 60 };
                return axum::response::IntoResponse::into_response(axum::Json(json!({
                    "AccessKeyId":"test-task", "SecretAccessKey":"test-task-key", "Token":"test-session",
                    "Expiration": (Utc::now() + TimeDelta::minutes(minutes)).to_rfc3339()
                })));
            }
            assert!(r.uri().query().is_some_and(|q| q.contains("X-Amz-Signature=")));
            writes.lock().unwrap().push((r.method().to_string(), path.to_string()));
            let status = if path.ends_with("missing.pdf") { StatusCode::NOT_FOUND } else { StatusCode::OK };
            axum::response::IntoResponse::into_response(status)
        }
    });
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(socket, server).await.unwrap();
    });

    async fn child(case: &str, vars: &[(&str, &str)]) {
        let mut cmd = Command::new(env::current_exe().unwrap());
        cmd.env_clear()
            .env(CHILD, case)
            .envs(vars.iter().copied())
            .args([
                "--exact",
                "storage::tests::stor_1_to_7_fake_s3",
                "--nocapture",
            ]);
        let output = tokio::task::spawn_blocking(move || cmd.output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.status.success(),
            "{case}: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    child("disabled", &[]).await;
    let store = [
        ("AGC_STORAGE_BUCKET", "mirror-bucket"),
        ("AGC_STORAGE_PREFIX", "local/"),
        ("AGC_STORAGE_FALLBACK_BUCKET", "original"),
        ("AGC_STORAGE_FALLBACK_PREFIX", "previous/"),
        ("AGC_STORAGE_ENDPOINT", endpoint.as_str()),
        ("AGC_STORAGE_MAX_OBJECT_MB", "2"),
        (
            "AGC_STORAGE_GATEWAY_URL",
            "https://files.example.test/gateway",
        ),
    ];
    let hmac = [
        ("AGC_STORAGE_ACCESS_KEY_ID", "test-static"),
        ("AGC_STORAGE_SECRET_ACCESS_KEY", "test-hmac"),
    ];
    child("static", &[store.as_slice(), &hmac].concat()).await;
    child(
        "mirror",
        &[store.as_slice(), &hmac, &[("AGENTCLOUD_MIRROR", "test")]].concat(),
    )
    .await;
    let full = format!("{endpoint}/creds");
    child(
        "container",
        &[
            store.as_slice(),
            &[("AWS_CONTAINER_CREDENTIALS_FULL_URI", full.as_str())],
        ]
        .concat(),
    )
    .await;
    let short = format!("{endpoint}/creds-short");
    child(
        "short",
        &[
            store.as_slice(),
            &[("AWS_CONTAINER_CREDENTIALS_FULL_URI", short.as_str())],
        ]
        .concat(),
    )
    .await;
    assert_eq!(
        *seen.lock().unwrap(),
        [
            (
                "HEAD".into(),
                "/mirror-bucket/local/receipts/caf%C3%A9%20%2B.pdf".into()
            ),
            ("HEAD".into(), "/mirror-bucket/local/missing.pdf".into()),
            ("DELETE".into(), "/mirror-bucket/local/missing.pdf".into()),
            ("HEAD".into(), "/mirror-bucket/local/missing.pdf".into()),
            (
                "HEAD".into(),
                "/mirror-bucket/local/receipts/caf%C3%A9%20%2B.pdf".into()
            ),
            (
                "HEAD".into(),
                "/mirror-bucket/local/receipts/caf%C3%A9%20%2B.pdf".into()
            ),
        ]
    );

    child("boundary", &[store.as_slice(), &hmac].concat()).await;

    let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
    let connect = tokio::spawn(async move {
        let (mut socket, _) = proxy.accept().await.unwrap();
        let mut request = vec![0; 4096];
        let n = socket.read(&mut request).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
        String::from_utf8(request[..n].to_vec()).unwrap()
    });
    child(
        "proxy",
        &[
            &hmac[..],
            &[
                ("AGC_STORAGE_BUCKET", "bucket"),
                ("AGC_STORAGE_ENDPOINT", "https://storage.example.test"),
                ("HTTPS_PROXY", proxy_url.as_str()),
            ],
        ]
        .concat(),
    )
    .await;
    assert!(
        tokio::time::timeout(Duration::from_secs(2), connect)
            .await
            .unwrap()
            .unwrap()
            .starts_with("CONNECT storage.example.test:443 ")
    );
    // Explicit NO_PROXY bypasses a proxy that would refuse every request.
    child(
        "no-proxy",
        &[
            store.as_slice(),
            &hmac,
            &[
                ("HTTP_PROXY", proxy_url.as_str()),
                ("NO_PROXY", "127.0.0.1"),
            ],
        ]
        .concat(),
    )
    .await;
}

async fn scenario(case: &str) {
    if case == "disabled" {
        assert!(
            sign_upload(KEY)
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("Declare [storage]")
        );
        for bad in [
            "",
            "/abs",
            "a//b",
            "../a",
            "a/./b",
            "a/${filename}",
            "a\nb",
            "a\\b",
        ] {
            assert!(checked(bad).is_err(), "{bad:?}");
        }
        return;
    }
    if case == "proxy" {
        assert!(delete(KEY).await.is_err());
        return;
    }
    if case == "no-proxy" {
        delete(KEY).await.unwrap();
        return;
    }
    if case == "mirror" {
        assert!(matches!(
            sign_download("missing.pdf", async { true }).await.unwrap(),
            Download::Refused {
                status: 404,
                code: "not_on_mirror",
                ..
            }
        ));
        return;
    }
    if case == "boundary" {
        let key = format!("{}x", "🦀".repeat(237));
        let upload = sign_upload(&key).await.unwrap();
        assert_eq!(upload.key.encode_utf16().count(), 512);
        assert!(matches!(
            sign_download(&upload.key, async { true }).await.unwrap(),
            Download::Signed(_)
        ));
        delete(&upload.key).await.unwrap();
        assert!(sign_upload(&format!("{key}x")).await.is_err());
        return;
    }
    if case == "short" {
        assert!(sign_upload(KEY).await.is_err());
        assert!(sign_download(KEY, async { true }).await.is_err()); // HEAD can use short credentials, but the link cannot
        return;
    }
    let upload = sign_upload(KEY).await.unwrap();
    let again = sign_upload(KEY).await.unwrap();
    assert_ne!(upload.key, again.key);
    assert_eq!(
        upload.url,
        "https://files.example.test/gateway/mirror-bucket"
    );
    let policy: Value =
        serde_json::from_slice(&STANDARD.decode(&upload.fields["policy"]).unwrap()).unwrap();
    let expires = policy["expiration"]
        .as_str()
        .unwrap()
        .parse::<DateTime<Utc>>()
        .unwrap()
        - Utc::now();
    assert!((599..=600).contains(&expires.num_seconds()));
    let conditions = policy["conditions"].as_array().unwrap();
    assert!(conditions.contains(&json!({"key":format!("local/{}", upload.key)})));
    assert!(conditions.contains(&json!(["content-length-range", 0, 2097152])));
    assert!(upload.key.ends_with(KEY));
    assert_eq!(upload.fields["x-amz-signature"].len(), 64);
    if case == "container" {
        assert_eq!(upload.fields["x-amz-security-token"], "test-session");
    }
    assert!(matches!(
        sign_download(KEY, async { false }).await.unwrap(),
        Download::Refused { status: 403, .. }
    ));
    let Download::Signed(url) = sign_download(KEY, async { true }).await.unwrap() else {
        panic!("known file refused")
    };
    assert!(url.starts_with(
        "https://files.example.test/gateway/mirror-bucket/local/receipts/caf%C3%A9%20%2B.pdf?"
    ));
    let query = Url::parse(&url)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    assert_eq!(query["X-Amz-Expires"], "300");
    if case == "container" {
        assert_eq!(query["X-Amz-Security-Token"], "test-session");
        return;
    }
    let Download::Signed(url) = sign_download("missing.pdf", async { true }).await.unwrap() else {
        panic!("fallback refused")
    };
    assert!(url.starts_with("https://files.example.test/gateway/original/previous/missing.pdf?"));
    delete("missing.pdf").await.unwrap(); // missing is success, and only the current bucket was asked
}
