use std::sync::OnceLock;

use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderName, Method, StatusCode, header},
    middleware::Next,
    response::Response,
};
use sha2::{Digest, Sha256};
use url::form_urlencoded;

const LOGIN_PATH: &str = "/__vk_auth/login";
const LOGOUT_PATH: &str = "/__vk_auth/logout";
const AUTH_COOKIE_NAME: &str = "vk_web_gate";
const MAX_LOGIN_BODY_BYTES: usize = 16 * 1024;
const AUTH_COOKIE_MAX_AGE_SECONDS: u32 = 30 * 24 * 60 * 60;

#[derive(Clone, Debug)]
struct WebPasswordGateConfig {
    protected_host: String,
    password: String,
    token: String,
    secure_cookie: bool,
}

pub async fn require_web_password(request: Request, next: Next) -> Response {
    let Some(config) = gate_config() else {
        return next.run(request).await;
    };

    if !is_protected_request_host(request.headers(), config) {
        return next.run(request).await;
    }

    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let full_path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| path.clone());

    if method == Method::POST && path == LOGIN_PATH {
        return handle_login(request, config).await;
    }

    if path == LOGOUT_PATH {
        return handle_logout(config);
    }

    if is_authenticated(request.headers(), config) {
        return next.run(request).await;
    }

    if path.starts_with("/api/") {
        return unauthorized_text();
    }

    if method == Method::GET || method == Method::HEAD {
        return login_page_response(&full_path, None);
    }

    unauthorized_text()
}

async fn handle_login(request: Request, config: &WebPasswordGateConfig) -> Response {
    let body = match to_bytes(request.into_body(), MAX_LOGIN_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return login_page_response("/", Some("请求体过大")),
    };

    let mut password = String::new();
    let mut redirect = "/".to_string();

    for (key, value) in form_urlencoded::parse(&body) {
        match key.as_ref() {
            "password" => password = value.into_owned(),
            "redirect" => redirect = value.into_owned(),
            _ => {}
        }
    }

    if password != config.password {
        return login_page_response(&redirect, Some("密码错误"));
    }

    let target = sanitize_redirect(&redirect);
    let cookie = build_auth_cookie(config);

    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, target)
        .header(header::SET_COOKIE, cookie)
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn handle_logout(config: &WebPasswordGateConfig) -> Response {
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, "/")
        .header(header::SET_COOKIE, build_clear_cookie(config))
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn login_page_response(redirect: &str, error: Option<&str>) -> Response {
    let redirect = escape_html(&sanitize_redirect(redirect));
    let error_html = error
        .map(|msg| {
            format!(
                "<p style=\"color:#ef4444;font-size:14px;margin:0 0 12px 0;\">{}</p>",
                escape_html(msg)
            )
        })
        .unwrap_or_default();

    let html = format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>请输入访问密码</title>
</head>
<body style="margin:0;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;">
    <form method="post" action="{login_path}" style="width:100%;max-width:360px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 8px 24px rgba(15,23,42,0.08);padding:20px;">
      <h1 style="margin:0 0 8px 0;font-size:18px;">访问受限</h1>
      <p style="margin:0 0 16px 0;font-size:14px;color:#475569;">请输入访问密码继续</p>
      {error_html}
      <input type="hidden" name="redirect" value="{redirect}" />
      <input
        type="password"
        name="password"
        placeholder="Password"
        required
        autofocus
        style="width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:8px;padding:10px 12px;font-size:14px;"
      />
      <button
        type="submit"
        style="margin-top:12px;width:100%;border:0;border-radius:8px;padding:10px 12px;background:#2563eb;color:#fff;font-size:14px;cursor:pointer;"
      >进入</button>
    </form>
  </div>
</body>
</html>"#,
        login_path = LOGIN_PATH,
        error_html = error_html,
        redirect = redirect
    );

    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(html))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn unauthorized_text() -> Response {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from("Unauthorized"))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn is_authenticated(headers: &HeaderMap, config: &WebPasswordGateConfig) -> bool {
    cookie_value(headers, AUTH_COOKIE_NAME).is_some_and(|value| value == config.token)
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        if key.trim() == name {
            Some(value.trim().to_string())
        } else {
            None
        }
    })
}

fn is_protected_request_host(headers: &HeaderMap, config: &WebPasswordGateConfig) -> bool {
    const X_FORWARDED_HOST: HeaderName = HeaderName::from_static("x-forwarded-host");
    [header::HOST, X_FORWARDED_HOST]
        .iter()
        .filter_map(|name| headers.get(name))
        .filter_map(|value| value.to_str().ok())
        .filter_map(normalize_host_header)
        .any(|host| host == config.protected_host)
}

fn normalize_host_header(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }

    let first = value.split(',').next()?.trim();
    if first.is_empty() {
        return None;
    }

    if let Ok(authority) = first.parse::<axum::http::uri::Authority>() {
        return Some(authority.host().to_ascii_lowercase());
    }

    Some(
        first
            .split(':')
            .next()
            .unwrap_or(first)
            .trim()
            .to_ascii_lowercase(),
    )
}

fn sanitize_redirect(input: &str) -> String {
    if input.starts_with('/')
        && !input.starts_with("//")
        && !input.contains('\n')
        && !input.contains('\r')
    {
        input.to_string()
    } else {
        "/".to_string()
    }
}

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn build_auth_cookie(config: &WebPasswordGateConfig) -> String {
    let secure = if config.secure_cookie { "; Secure" } else { "" };
    format!(
        "{name}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}",
        name = AUTH_COOKIE_NAME,
        token = config.token,
        max_age = AUTH_COOKIE_MAX_AGE_SECONDS,
        secure = secure
    )
}

fn build_clear_cookie(config: &WebPasswordGateConfig) -> String {
    let secure = if config.secure_cookie { "; Secure" } else { "" };
    format!(
        "{name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure}",
        name = AUTH_COOKIE_NAME,
        secure = secure
    )
}

fn gate_config() -> Option<&'static WebPasswordGateConfig> {
    static CONFIG: OnceLock<Option<WebPasswordGateConfig>> = OnceLock::new();
    CONFIG.get_or_init(load_config).as_ref()
}

fn load_config() -> Option<WebPasswordGateConfig> {
    let password = std::env::var("VK_WEB_PASSWORD")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())?;

    let protected_host = std::env::var("VK_WEB_PASSWORD_HOST")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "kb.lklb.top".to_string());

    let secure_cookie = std::env::var("VK_WEB_PASSWORD_SECURE_COOKIE")
        .ok()
        .map(|value| {
            let normalized = value.trim().to_ascii_lowercase();
            normalized != "0" && normalized != "false" && normalized != "no"
        })
        .unwrap_or(true);

    let token = {
        let mut hasher = Sha256::new();
        hasher.update("vk-web-gate:");
        hasher.update(protected_host.as_bytes());
        hasher.update(":");
        hasher.update(password.as_bytes());
        format!("{:x}", hasher.finalize())
    };

    Some(WebPasswordGateConfig {
        protected_host,
        password,
        token,
        secure_cookie,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_redirect_only_allows_local_paths() {
        assert_eq!(sanitize_redirect("/"), "/");
        assert_eq!(sanitize_redirect("/abc?x=1"), "/abc?x=1");
        assert_eq!(sanitize_redirect("https://a.com"), "/");
        assert_eq!(sanitize_redirect("//evil.com"), "/");
        assert_eq!(sanitize_redirect("abc"), "/");
    }

    #[test]
    fn normalize_host_header_parses_authority() {
        assert_eq!(
            normalize_host_header("kb.lklb.top:443"),
            Some("kb.lklb.top".to_string())
        );
        assert_eq!(
            normalize_host_header("kb.lklb.top"),
            Some("kb.lklb.top".to_string())
        );
    }
}
