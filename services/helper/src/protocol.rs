use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PROTOCOL_VERSION: u32 = 1;
pub const PROTOCOL_HEADER: &str = "X-Clash-Party-Helper-Protocol";
pub const MAX_JSON_BODY_SIZE: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControllerEndpoint {
    #[serde(rename = "type")]
    pub endpoint_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socket_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PingResponse {
    pub protocol_version: u32,
    pub helper_version: String,
    pub executable_path: String,
    pub executable_deleted: bool,
    pub unit_up_to_date: bool,
    pub platform: String,
    pub owner_uid: u32,
    pub owner_gid: u32,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub core_name: String,
    pub pid: i32,
    pub started_at: String,
    pub controller: ControllerEndpoint,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatusResponse {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartRequest {
    pub session_id: String,
    pub core_name: String,
    pub work_dir: String,
    #[serde(default)]
    pub safe_path: String,
    #[serde(default)]
    pub age_secret_key: String,
    #[serde(default)]
    pub client_pid: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartResponse {
    pub session_id: String,
    pub pid: i32,
    pub controller: ControllerEndpoint,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopRequest {
    pub session_id: String,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StopResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachRequest {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetachResponse {
    pub session_id: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachRequest {
    pub session_id: String,
    #[serde(default)]
    pub client_pid: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttachResponse {
    pub session_id: String,
    pub pid: i32,
    pub controller: ControllerEndpoint,
    pub state: String,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreEvent {
    pub seq: u64,
    pub ts: i64,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HttpError {
    #[serde(skip)]
    pub status: u16,
    #[serde(rename = "error")]
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<BTreeMap<String, String>>,
}

impl HttpError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_detail(
        status: u16,
        code: &'static str,
        message: impl Into<String>,
        key: impl Into<String>,
        val: impl Into<String>,
    ) -> Self {
        let mut details = BTreeMap::new();
        details.insert(key.into(), val.into());
        Self {
            status,
            code,
            message: message.into(),
            details: Some(details),
        }
    }
}

pub fn is_valid_session_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub const ALLOWED_HELPER_CORES: [&str; 4] =
    ["mihomo", "mihomo-alpha", "mihomo-smart", "mihomo-specific"];

pub fn is_allowed_helper_core(name: &str) -> bool {
    ALLOWED_HELPER_CORES.contains(&name)
}

pub fn decode_json_body<T: DeserializeOwned>(
    content_type: Option<&str>,
    body: &[u8],
) -> Result<T, HttpError> {
    let media_type = content_type
        .and_then(|ct| ct.split(';').next())
        .map(str::trim)
        .unwrap_or("");
    if !media_type.eq_ignore_ascii_case("application/json") {
        return Err(HttpError::new(
            415,
            "invalid_content_type",
            "Content-Type must be application/json",
        ));
    }
    if body.len() > MAX_JSON_BODY_SIZE {
        return Err(HttpError::new(
            413,
            "request_too_large",
            "request body exceeds 16 KiB limit",
        ));
    }
    serde_json::from_slice(body)
        .map_err(|err| HttpError::new(400, "invalid_request", err.to_string()))
}

pub fn now_unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_rfc3339_utc(secs)
}

/// Formats a Unix epoch timestamp (seconds) as UTC RFC3339 (`YYYY-MM-DDTHH:MM:SSZ`)
/// using Howard Hinnant's civil-from-days algorithm without external time crates.
pub fn format_rfc3339_utc(epoch_secs: u64) -> String {
    let days = (epoch_secs / 86_400) as i64;
    let rem = epoch_secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }

    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn parse_duration_str(raw: &str) -> Result<Duration, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("empty duration".into());
    }
    if s == "0" {
        return Ok(Duration::ZERO);
    }
    if let Some(ms) = s.strip_suffix("ms") {
        let val: u64 = ms.trim().parse().map_err(|e| format!("invalid ms: {e}"))?;
        return Ok(Duration::from_millis(val));
    }
    if let Some(sec) = s.strip_suffix('s') {
        let val: u64 = sec.trim().parse().map_err(|e| format!("invalid s: {e}"))?;
        return Ok(Duration::from_secs(val));
    }
    if let Some(min) = s.strip_suffix('m') {
        let val: u64 = min.trim().parse().map_err(|e| format!("invalid m: {e}"))?;
        return Ok(Duration::from_secs(val.saturating_mul(60)));
    }
    Err(format!("unsupported duration {raw:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_core_allowlist_and_json_decoding() {
        let valid = "0123456789abcdef0123456789abcdef";
        assert!(is_valid_session_id(valid));
        for bad in [
            "",
            "short",
            "0123456789ABCDEF0123456789ABCDEF",
            "0123456789abcdef0123456789abcdeg",
        ] {
            assert!(
                !is_valid_session_id(bad),
                "expected invalid session id {bad}"
            );
        }

        for ok in ["mihomo", "mihomo-alpha", "mihomo-smart", "mihomo-specific"] {
            assert!(is_allowed_helper_core(ok));
        }
        for bad in ["mihomo-custom", "../mihomo", ""] {
            assert!(!is_allowed_helper_core(bad));
        }

        let err = decode_json_body::<DetachRequest>(Some("text/plain"), br#"{"sessionId":"x"}"#)
            .unwrap_err();
        assert_eq!(err.status, 415);
        assert_eq!(err.code, "invalid_content_type");

        let err = decode_json_body::<DetachRequest>(
            Some("application/json; charset=utf-8"),
            br#"{"sessionId":"0123456789abcdef0123456789abcdef","extra":1}"#,
        )
        .unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.code, "invalid_request");

        let oversized = vec![b' '; MAX_JSON_BODY_SIZE + 1];
        let err =
            decode_json_body::<DetachRequest>(Some("application/json"), &oversized).unwrap_err();
        assert_eq!(err.status, 413);
        assert_eq!(err.code, "request_too_large");

        let parsed: StartRequest = decode_json_body(
            Some("application/json; charset=utf-8"),
            br#"{"sessionId":"0123456789abcdef0123456789abcdef","coreName":"mihomo","workDir":"/tmp/w","clientPid":42}"#,
        )
        .unwrap();
        assert_eq!(parsed.client_pid, 42);
        assert_eq!(parsed.safe_path, "");
    }

    #[test]
    fn rfc3339_and_duration_formatting() {
        assert_eq!(format_rfc3339_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_rfc3339_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_rfc3339_utc(1_797_033_600), "2026-12-12T00:00:00Z");

        assert_eq!(parse_duration_str("0").unwrap(), Duration::ZERO);
        assert_eq!(
            parse_duration_str("250ms").unwrap(),
            Duration::from_millis(250)
        );
        assert_eq!(parse_duration_str("20s").unwrap(), Duration::from_secs(20));
        assert_eq!(parse_duration_str("2m").unwrap(), Duration::from_secs(120));
    }
}
