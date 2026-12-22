use reqwest::{
	header::{CONTENT_TYPE, HeaderValue, RETRY_AFTER},
	redirect::Policy,
};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;
use url::Url;

pub const DEFAULT_BASE_URL: &str = "https://altstream.online";
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
// AltStream sends SSE `: ping` keepalive comments every 15 seconds.
// Allowing 60 seconds keeps quiet chat open while catching half-open sockets.
pub const KEEPALIVE_TIMEOUT: Duration = Duration::from_secs(60);
pub const INITIAL_RETRY_DELAY: Duration = Duration::from_secs(5);
pub const MAX_RETRY_DELAY: Duration = Duration::from_secs(300);
pub const DEFAULT_RATE_LIMIT_DELAY: Duration = Duration::from_secs(60);
pub const MAX_RATE_LIMIT_DELAY: Duration = Duration::from_secs(600);
pub const MAX_SSE_EVENT_BYTES: usize = 256 * 1024;
pub const MAX_API_RESPONSE_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedChannel {
	pub service_id: String,
	pub username: String,
	pub display_name: String,
	pub image: Option<String>,
	pub is_adult: bool,
	pub authenticated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseConnectOutcome {
	Reauthorize {
		code: u16,
		had_token: bool,
	},
	NotFound,
	Retry {
		code: Option<u16>,
		message: &'static str,
		retry_after: Option<Duration>,
		saw_activity: bool,
	},
}

pub fn normalize_channel(input: &str) -> Result<String, &'static str> {
	let mut candidate = input.trim();
	for prefix in [
		"https://altstream.online/",
		"http://altstream.online/",
		"https://www.altstream.online/",
		"http://www.altstream.online/",
	] {
		if candidate.len() >= prefix.len()
			&& candidate[..prefix.len()].eq_ignore_ascii_case(prefix)
		{
			candidate = &candidate[prefix.len()..];
			break;
		}
	}
	candidate = candidate.trim_start_matches('@');
	if let Some((segment, _)) = candidate.split_once(['/', '?', '#']) {
		candidate = segment;
	}
	let normalized = candidate.trim().to_ascii_lowercase();
	if !is_valid_username(&normalized) {
		return Err("ALTSTREAM_INVALID_CHANNEL");
	}
	Ok(normalized)
}

pub fn is_valid_username(username: &str) -> bool {
	!username.is_empty()
		&& username.len() <= 32
		&& username
			.bytes()
			.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_user_id(id: &str) -> bool {
	!id.is_empty()
		&& id.len() <= 128
		&& id
			.bytes()
			.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn resolve_media_url(raw: Option<&str>, base_url: &str) -> Option<String> {
	let trimmed = raw?.trim();
	if trimmed.is_empty() || trimmed.len() > 2048 {
		return None;
	}
	let parsed = if trimmed.starts_with('/') && !trimmed.starts_with("//") {
		let base = Url::parse(base_url).ok()?;
		base.join(trimmed).ok()?
	} else {
		Url::parse(trimmed).ok()?
	};
	let allow_http_local = base_url.starts_with("http://127.0.0.1");
	let valid_scheme = parsed.scheme() == "https"
		|| (allow_http_local
			&& parsed.scheme() == "http"
			&& parsed.host_str() == Some("127.0.0.1"));
	if !valid_scheme
		|| !parsed.username().is_empty()
		|| parsed.password().is_some()
	{
		return None;
	}
	let result = parsed.to_string();
	(result.len() <= 2048).then_some(result)
}

pub fn build_auth_header(bot_token: &str) -> Result<HeaderValue, &'static str> {
	let trimmed = bot_token.trim();
	if trimmed.is_empty()
		|| trimmed.len() > 2048
		|| trimmed.bytes().any(|b| b.is_ascii_control() || b == b' ')
	{
		return Err("ALTSTREAM_INVALID_TOKEN");
	}
	let mut value = HeaderValue::from_str(&format!("Bearer {trimmed}"))
		.map_err(|_| "ALTSTREAM_INVALID_TOKEN")?;
	value.set_sensitive(true);
	Ok(value)
}

pub fn parse_retry_after(
	header: Option<&HeaderValue>,
	fallback: Duration,
) -> Duration {
	let seconds = header
		.and_then(|value| value.to_str().ok())
		.and_then(|text| text.trim().parse::<u64>().ok());
	match seconds {
		Some(secs) => {
			Duration::from_secs(secs.clamp(
				INITIAL_RETRY_DELAY.as_secs(),
				MAX_RATE_LIMIT_DELAY.as_secs(),
			))
		}
		None => fallback,
	}
}

pub fn backoff_delay(attempt: u32) -> Duration {
	let multiplier = 1u64.checked_shl(attempt.min(10)).unwrap_or(u64::MAX);
	let secs = INITIAL_RETRY_DELAY
		.as_secs()
		.saturating_mul(multiplier)
		.min(MAX_RETRY_DELAY.as_secs());
	Duration::from_secs(secs)
}

#[derive(Default)]
pub struct SseParser {
	line_buf: Vec<u8>,
	data_lines: Vec<String>,
	event_bytes: usize,
	oversized_line: bool,
	oversized_event: bool,
	pending_cr: bool,
	saw_activity: bool,
}

impl SseParser {
	pub fn saw_activity(&self) -> bool {
		self.saw_activity
	}

	pub fn push_chunk(&mut self, chunk: &[u8]) -> Vec<String> {
		let mut events = Vec::new();
		for &byte in chunk {
			if self.pending_cr {
				self.pending_cr = false;
				if byte == b'\n' {
					continue;
				}
			}
			if byte == b'\r' {
				self.pending_cr = true;
				self.finish_line(&mut events);
			} else if byte == b'\n' {
				self.finish_line(&mut events);
			} else if !self.oversized_line {
				if self.line_buf.len() < MAX_SSE_EVENT_BYTES {
					self.line_buf.push(byte);
				} else {
					self.oversized_line = true;
					self.oversized_event = true;
					self.line_buf.clear();
				}
			}
		}
		events
	}

	fn finish_line(&mut self, events: &mut Vec<String>) {
		if self.oversized_line {
			self.oversized_line = false;
			self.line_buf.clear();
			return;
		}
		if self.line_buf.is_empty() {
			if !self.oversized_event && !self.data_lines.is_empty() {
				events.push(self.data_lines.join("\n"));
			}
			self.data_lines.clear();
			self.event_bytes = 0;
			self.oversized_event = false;
			return;
		}

		let line_bytes = std::mem::take(&mut self.line_buf);
		let Ok(mut line) = String::from_utf8(line_bytes) else {
			self.oversized_event = true;
			return;
		};
		// Strip optional UTF-8 BOM on the very first line if present.
		if !self.saw_activity && line.starts_with('\u{FEFF}') {
			line.remove(0);
		}
		self.saw_activity = true;

		if line.starts_with(':') {
			// SSE comment / keepalive ping (e.g. ": ping").
			return;
		}
		if self.oversized_event {
			return;
		}

		let (field, value) = match line.split_once(':') {
			Some((field, rest)) => {
				(field, rest.strip_prefix(' ').unwrap_or(rest))
			}
			None => (line.as_str(), ""),
		};
		if field == "data" {
			let added = value.len().saturating_add(1);
			if self.event_bytes.saturating_add(added) > MAX_SSE_EVENT_BYTES {
				self.oversized_event = true;
				self.data_lines.clear();
				return;
			}
			self.event_bytes += added;
			self.data_lines.push(value.to_string());
		}
	}
}

fn build_api_client() -> Result<reqwest::Client, String> {
	reqwest::Client::builder()
		.timeout(REQUEST_TIMEOUT)
		.connect_timeout(Duration::from_secs(5))
		.redirect(Policy::none())
		.user_agent("Slippy2Desktop")
		.build()
		.map_err(|_| "ALTSTREAM_NETWORK".to_string())
}

fn build_stream_client() -> Result<reqwest::Client, &'static str> {
	reqwest::Client::builder()
		.connect_timeout(CONNECT_TIMEOUT)
		.redirect(Policy::none())
		.user_agent("Slippy2Desktop")
		.build()
		.map_err(|_| "Unable to initialize AltStream HTTP client.")
}

async fn read_bounded_body(
	mut response: reqwest::Response,
	max_bytes: usize,
	network_err: &str,
	size_err: &str,
) -> Result<Vec<u8>, String> {
	let mut body = Vec::new();
	while let Some(chunk) = response
		.chunk()
		.await
		.map_err(|_| network_err.to_string())?
	{
		if body.len().saturating_add(chunk.len()) > max_bytes {
			return Err(size_err.to_string());
		}
		body.extend_from_slice(&chunk);
	}
	Ok(body)
}

pub async fn verify_channel(
	username: &str,
	bot_token: Option<&str>,
) -> Result<VerifiedChannel, String> {
	verify_channel_with_base(DEFAULT_BASE_URL, username, bot_token).await
}

pub async fn verify_channel_with_base(
	base_url: &str,
	username: &str,
	bot_token: Option<&str>,
) -> Result<VerifiedChannel, String> {
	let channel = normalize_channel(username).map_err(|code| code.to_string())?;
	let trimmed_token = bot_token.map(str::trim).filter(|t| !t.is_empty());
	let auth_header = match trimmed_token {
		Some(token) => Some(build_auth_header(token).map_err(|c| c.to_string())?),
		None => None,
	};
	let client = build_api_client()?;
	let base = base_url.trim_end_matches('/');

	let channel_response = client
		.get(format!("{base}/api/v1/channels/{channel}"))
		.header("Accept", "application/json")
		.send()
		.await
		.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
	let status = channel_response.status().as_u16();
	if status == 404 {
		return Err("ALTSTREAM_CHANNEL_NOT_FOUND".to_string());
	}
	if !channel_response.status().is_success() {
		return Err(format!("ALTSTREAM_HTTP_{status}"));
	}
	let channel_body = read_bounded_body(
		channel_response,
		MAX_API_RESPONSE_BYTES,
		"ALTSTREAM_NETWORK",
		"ALTSTREAM_RESPONSE",
	)
	.await?;
	let channel_json: Value = serde_json::from_slice(&channel_body)
		.map_err(|_| "ALTSTREAM_RESPONSE".to_string())?;
	let data = channel_json
		.get("data")
		.filter(|value| value.is_object())
		.unwrap_or(&channel_json);

	let canonical_username = data
		.get("username")
		.and_then(Value::as_str)
		.and_then(|name| normalize_channel(name).ok())
		.unwrap_or_else(|| channel.clone());
	let display_name = data
		.get("displayName")
		.and_then(Value::as_str)
		.map(str::trim)
		.filter(|value| !value.is_empty())
		.map(str::to_string)
		.unwrap_or_else(|| canonical_username.clone());
	let image = resolve_media_url(
		data.get("avatarUrl").and_then(Value::as_str),
		base_url,
	);
	let is_adult = data
		.get("isAdult")
		.and_then(Value::as_bool)
		.unwrap_or(false)
		|| data
			.get("allStreamsAdult")
			.and_then(Value::as_bool)
			.unwrap_or(false)
		|| data
			.get("stream")
			.and_then(|s| s.get("isAdult"))
			.and_then(Value::as_bool)
			.unwrap_or(false);

	let mut resolved_user_id: Option<String> = None;

	if let Some(auth) = auth_header {
		let user_response = client
			.get(format!("{base}/api/v2/users/{canonical_username}"))
			.header("Authorization", auth.clone())
			.header("Accept", "application/json")
			.send()
			.await
			.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
		let user_status = user_response.status().as_u16();
		if matches!(user_status, 401 | 403) {
			return Err("ALTSTREAM_INVALID_TOKEN".to_string());
		}
		if user_status == 429 {
			return Err("ALTSTREAM_HTTP_429".to_string());
		}
		if user_response.status().is_success() {
			if let Ok(user_body) = read_bounded_body(
				user_response,
				MAX_API_RESPONSE_BYTES,
				"ALTSTREAM_NETWORK",
				"ALTSTREAM_RESPONSE",
			)
			.await
			{
				if let Ok(id) = parse_v2_user_id(&user_body, &canonical_username)
				{
					resolved_user_id = Some(id);
				}
			}
		}

		// Confirm read access to this specific channel's chat stream/history.
		let mut chat_url = Url::parse(&format!("{base}/api/v2/chat"))
			.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
		chat_url
			.query_pairs_mut()
			.append_pair("channel", &canonical_username)
			.append_pair("limit", "1");
		let chat_response = client
			.get(chat_url)
			.header("Authorization", auth)
			.header("Accept", "application/json")
			.send()
			.await
			.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
		let chat_status = chat_response.status().as_u16();
		if matches!(chat_status, 401 | 403) {
			return Err("ALTSTREAM_INVALID_TOKEN".to_string());
		}
		if chat_status == 429 {
			return Err("ALTSTREAM_HTTP_429".to_string());
		}
	} else {
		if is_adult {
			return Err("ALTSTREAM_AUTH_REQUIRED".to_string());
		}
		let mut chat_url = Url::parse(&format!("{base}/api/v2/chat"))
			.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
		chat_url
			.query_pairs_mut()
			.append_pair("channel", &canonical_username)
			.append_pair("limit", "1");
		let chat_response = client
			.get(chat_url)
			.header("Accept", "application/json")
			.send()
			.await
			.map_err(|_| "ALTSTREAM_NETWORK".to_string())?;
		let chat_status = chat_response.status().as_u16();
		if matches!(chat_status, 401 | 403) {
			return Err("ALTSTREAM_AUTH_REQUIRED".to_string());
		}
		if chat_status == 429 {
			return Err("ALTSTREAM_HTTP_429".to_string());
		}

		// Resolve stable user ID via public achievements endpoint (best effort).
		if let Ok(ach_response) = client
			.get(format!("{base}/api/v1/achievements/{canonical_username}"))
			.header("Accept", "application/json")
			.send()
			.await
		{
			if ach_response.status().is_success() {
				if let Ok(ach_body) = read_bounded_body(
					ach_response,
					MAX_API_RESPONSE_BYTES,
					"ALTSTREAM_NETWORK",
					"ALTSTREAM_RESPONSE",
				)
				.await
				{
					if let Ok(id) = parse_achievements_user_id(
						&ach_body,
						&canonical_username,
					) {
						resolved_user_id = Some(id);
					}
				}
			}
		}
	}

	let service_id = resolved_user_id.unwrap_or_else(|| canonical_username.clone());

	Ok(VerifiedChannel {
		service_id,
		username: canonical_username,
		display_name,
		image,
		is_adult,
		authenticated: trimmed_token.is_some(),
	})
}

pub async fn lookup_user_id(
	username: &str,
	bot_token: Option<&str>,
) -> Result<String, String> {
	lookup_user_id_with_base(DEFAULT_BASE_URL, username, bot_token).await
}

pub async fn lookup_user_id_with_base(
	base_url: &str,
	username: &str,
	bot_token: Option<&str>,
) -> Result<String, String> {
	let normalized = username.trim().to_ascii_lowercase();
	if !is_valid_username(&normalized) {
		return Err("ALTSTREAM_LOOKUP_USERNAME".to_string());
	}
	let client = build_api_client().map_err(|_| "ALTSTREAM_LOOKUP_NETWORK".to_string())?;
	let base = base_url.trim_end_matches('/');

	if let Some(token) = bot_token.map(str::trim).filter(|t| !t.is_empty()) {
		let auth = build_auth_header(token)
			.map_err(|_| "ALTSTREAM_LOOKUP_CREDENTIALS".to_string())?;
		let response = client
			.get(format!("{base}/api/v2/users/{normalized}"))
			.header("Authorization", auth)
			.header("Accept", "application/json")
			.send()
			.await
			.map_err(|_| "ALTSTREAM_LOOKUP_NETWORK".to_string())?;
		let status = response.status().as_u16();
		if matches!(status, 401 | 403) {
			return Err("ALTSTREAM_LOOKUP_CREDENTIALS".to_string());
		}
		if status == 404 {
			return Err("ALTSTREAM_LOOKUP_NOT_FOUND".to_string());
		}
		if !response.status().is_success() {
			return Err(format!("ALTSTREAM_LOOKUP_HTTP_{status}"));
		}
		let body = read_bounded_body(
			response,
			64 * 1024,
			"ALTSTREAM_LOOKUP_NETWORK",
			"ALTSTREAM_LOOKUP_RESPONSE",
		)
		.await?;
		return parse_v2_user_id(&body, &normalized);
	}

	let response = client
		.get(format!("{base}/api/v1/achievements/{normalized}"))
		.header("Accept", "application/json")
		.send()
		.await
		.map_err(|_| "ALTSTREAM_LOOKUP_NETWORK".to_string())?;
	let status = response.status().as_u16();
	if status == 404 {
		return Err("ALTSTREAM_LOOKUP_NOT_FOUND".to_string());
	}
	if !response.status().is_success() {
		return Err(format!("ALTSTREAM_LOOKUP_HTTP_{status}"));
	}
	let body = read_bounded_body(
		response,
		MAX_API_RESPONSE_BYTES,
		"ALTSTREAM_LOOKUP_NETWORK",
		"ALTSTREAM_LOOKUP_RESPONSE",
	)
	.await?;
	parse_achievements_user_id(&body, &normalized)
}

fn parse_v2_user_id(body: &[u8], expected_username: &str) -> Result<String, String> {
	let value: Value = serde_json::from_slice(body)
		.map_err(|_| "ALTSTREAM_LOOKUP_RESPONSE".to_string())?;
	let channel_name = value
		.get("channelName")
		.or_else(|| value.get("username"))
		.and_then(Value::as_str)
		.ok_or_else(|| "ALTSTREAM_LOOKUP_NOT_FOUND".to_string())?;
	if !channel_name.eq_ignore_ascii_case(expected_username) {
		return Err("ALTSTREAM_LOOKUP_NOT_FOUND".to_string());
	}
	let id = value
		.get("id")
		.and_then(Value::as_str)
		.filter(|id| is_valid_user_id(id))
		.ok_or_else(|| "ALTSTREAM_LOOKUP_NOT_FOUND".to_string())?;
	Ok(id.to_string())
}

fn parse_achievements_user_id(
	body: &[u8],
	expected_username: &str,
) -> Result<String, String> {
	let value: Value = serde_json::from_slice(body)
		.map_err(|_| "ALTSTREAM_LOOKUP_RESPONSE".to_string())?;
	let Some(user) = value.get("user").filter(|u| u.is_object()) else {
		return Err("ALTSTREAM_LOOKUP_NOT_FOUND".to_string());
	};
	let username = user
		.get("username")
		.and_then(Value::as_str)
		.ok_or_else(|| "ALTSTREAM_LOOKUP_NOT_FOUND".to_string())?;
	if !username.eq_ignore_ascii_case(expected_username) {
		return Err("ALTSTREAM_LOOKUP_NOT_FOUND".to_string());
	}
	let id = user
		.get("id")
		.and_then(Value::as_str)
		.filter(|id| is_valid_user_id(id))
		.ok_or_else(|| "ALTSTREAM_LOOKUP_NOT_FOUND".to_string())?;
	Ok(id.to_string())
}

pub async fn stream_chat_once<FConnected, FMessage>(
	base_url: &str,
	channel: &str,
	bot_token: Option<&str>,
	keepalive_timeout: Duration,
	mut on_connected: FConnected,
	mut on_message: FMessage,
) -> SseConnectOutcome
where
	FConnected: FnMut(),
	FMessage: FnMut(String),
{
	let normalized = match normalize_channel(channel) {
		Ok(value) => value,
		Err(_) => return SseConnectOutcome::NotFound,
	};
	let trimmed_token = bot_token.map(str::trim).filter(|t| !t.is_empty());
	let had_token = trimmed_token.is_some();
	let auth_header = match trimmed_token {
		Some(token) => match build_auth_header(token) {
			Ok(header) => Some(header),
			Err(_) => {
				return SseConnectOutcome::Reauthorize {
					code: 401,
					had_token: true,
				};
			}
		},
		None => None,
	};

	let client = match build_stream_client() {
		Ok(client) => client,
		Err(message) => {
			return SseConnectOutcome::Retry {
				code: None,
				message,
				retry_after: None,
				saw_activity: false,
			};
		}
	};

	let mut url = match Url::parse(&format!(
		"{}/api/v2/chat/stream",
		base_url.trim_end_matches('/')
	)) {
		Ok(url) => url,
		Err(_) => {
			return SseConnectOutcome::Retry {
				code: None,
				message: "Invalid AltStream stream URL.",
				retry_after: None,
				saw_activity: false,
			};
		}
	};
	url.query_pairs_mut().append_pair("channel", &normalized);

	let mut request = client
		.get(url)
		.header("Accept", "text/event-stream")
		.header("Cache-Control", "no-cache");
	if let Some(auth) = auth_header {
		request = request.header("Authorization", auth);
	}

	let response = match timeout(CONNECT_TIMEOUT, request.send()).await {
		Ok(Ok(response)) => response,
		Ok(Err(error)) => {
			let message = if error.is_timeout() {
				"AltStream connection timed out."
			} else if error.is_connect() {
				"AltStream network connection failed."
			} else {
				"Unable to connect to AltStream."
			};
			return SseConnectOutcome::Retry {
				code: None,
				message,
				retry_after: None,
				saw_activity: false,
			};
		}
		Err(_) => {
			return SseConnectOutcome::Retry {
				code: None,
				message: "AltStream connection timed out after 15 seconds.",
				retry_after: None,
				saw_activity: false,
			};
		}
	};

	let status = response.status().as_u16();
	if matches!(status, 401 | 403) {
		return SseConnectOutcome::Reauthorize {
			code: status,
			had_token,
		};
	}
	if status == 404 {
		return SseConnectOutcome::NotFound;
	}
	if status == 429 {
		let retry_after = parse_retry_after(
			response.headers().get(RETRY_AFTER),
			DEFAULT_RATE_LIMIT_DELAY,
		);
		return SseConnectOutcome::Retry {
			code: Some(status),
			message: "AltStream rate limited the connection; retrying later.",
			retry_after: Some(retry_after),
			saw_activity: false,
		};
	}
	if !response.status().is_success() {
		return SseConnectOutcome::Retry {
			code: Some(status),
			message: "AltStream rejected the chat stream request; reconnecting.",
			retry_after: None,
			saw_activity: false,
		};
	}

	let is_sse = response
		.headers()
		.get(CONTENT_TYPE)
		.and_then(|value| value.to_str().ok())
		.is_some_and(|ct| {
			ct.trim()
				.to_ascii_lowercase()
				.starts_with("text/event-stream")
		});
	if !is_sse {
		return SseConnectOutcome::Retry {
			code: Some(status),
			message: "AltStream returned a non-SSE response; reconnecting.",
			retry_after: None,
			saw_activity: false,
		};
	}

	on_connected();

	let mut response = response;
	let mut parser = SseParser::default();
	loop {
		match timeout(keepalive_timeout, response.chunk()).await {
			Ok(Ok(Some(chunk))) => {
				for event in parser.push_chunk(&chunk) {
					on_message(event);
				}
			}
			Ok(Ok(None)) => {
				return SseConnectOutcome::Retry {
					code: None,
					message: "AltStream chat stream closed; reconnecting.",
					retry_after: None,
					saw_activity: parser.saw_activity(),
				};
			}
			Ok(Err(_)) => {
				return SseConnectOutcome::Retry {
					code: None,
					message: "AltStream stream transport failed; reconnecting.",
					retry_after: None,
					saw_activity: parser.saw_activity(),
				};
			}
			Err(_) => {
				return SseConnectOutcome::Retry {
					code: None,
					message: "AltStream stream heartbeat timed out; reconnecting.",
					retry_after: None,
					saw_activity: parser.saw_activity(),
				};
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use tokio::{
		io::{AsyncReadExt, AsyncWriteExt},
		net::TcpListener,
	};
	use warp::Filter;

	#[test]
	fn normalizes_altstream_handles_and_rejects_traversal() {
		assert_eq!(normalize_channel("@LetsGoAshe").unwrap(), "letsgoashe");
		assert_eq!(
			normalize_channel("https://altstream.online/Necrotext/chat").unwrap(),
			"necrotext"
		);
		assert_eq!(
			normalize_channel("https://www.altstream.online/user_01?tab=1")
				.unwrap(),
			"user_01"
		);
		for bad in [
			"",
			"   ",
			"../admin",
			"user name",
			"https://evil.invalid/user",
			"a".repeat(33).as_str(),
		] {
			assert!(normalize_channel(bad).is_err(), "{bad}");
		}
	}

	#[test]
	fn resolves_relative_media_urls_and_rejects_unsafe_schemes() {
		assert_eq!(
			resolve_media_url(Some("/api/media/avatars/a.webp"), DEFAULT_BASE_URL)
				.as_deref(),
			Some("https://altstream.online/api/media/avatars/a.webp")
		);
		assert_eq!(
			resolve_media_url(
				Some("https://cdn.example.invalid/avatar.png"),
				DEFAULT_BASE_URL
			)
			.as_deref(),
			Some("https://cdn.example.invalid/avatar.png")
		);
		for bad in [
			"",
			"//evil.invalid/x.png",
			"http://altstream.online/x.png",
			"javascript:alert(1)",
			"https://user:pass@altstream.online/x.png",
		] {
			assert_eq!(resolve_media_url(Some(bad), DEFAULT_BASE_URL), None, "{bad}");
		}
	}

	#[test]
	fn sse_parser_handles_pings_split_utf8_and_multiline_events() {
		let mut parser = SseParser::default();
		assert!(parser.push_chunk(b": ping\r\n\r\n").is_empty());
		assert!(parser.saw_activity());

		let emoji = "data: {\"text\":\"Hi 😀\"}\n\n".as_bytes();
		let mid = emoji.len() - 6; // Splits inside the 4-byte UTF-8 emoji.
		assert!(parser.push_chunk(&emoji[..mid]).is_empty());
		assert_eq!(
			parser.push_chunk(&emoji[mid..]),
			vec![r#"{"text":"Hi 😀"}"#.to_string()]
		);

		let multi = b"id: 1\nevent: message\ndata: line1\ndata:line2\n\n";
		assert_eq!(parser.push_chunk(multi), vec!["line1\nline2".to_string()]);
	}

	#[test]
	fn sse_parser_drops_oversized_events_and_recovers_for_next_event() {
		let mut parser = SseParser::default();
		let mut huge = b"data: ".to_vec();
		huge.extend(vec![b'a'; MAX_SSE_EVENT_BYTES + 128]);
		huge.extend_from_slice(b"\n\ndata: {\"ok\":true}\n\n");
		assert_eq!(parser.push_chunk(&huge), vec![r#"{"ok":true}"#.to_string()]);
	}

	#[test]
	fn retry_after_and_backoff_stay_within_bounds() {
		let low = HeaderValue::from_static("1");
		assert_eq!(
			parse_retry_after(Some(&low), Duration::from_secs(60)),
			Duration::from_secs(5)
		);
		let high = HeaderValue::from_static("99999");
		assert_eq!(
			parse_retry_after(Some(&high), Duration::from_secs(60)),
			Duration::from_secs(600)
		);
		let ok = HeaderValue::from_static("45");
		assert_eq!(
			parse_retry_after(Some(&ok), Duration::from_secs(60)),
			Duration::from_secs(45)
		);
		assert_eq!(backoff_delay(0), Duration::from_secs(5));
		assert_eq!(backoff_delay(1), Duration::from_secs(10));
		assert_eq!(backoff_delay(20), Duration::from_secs(300));
	}

	#[test]
	fn lookup_parsers_preserve_uuid_and_snowflake_ids_and_reject_mismatches() {
		assert_eq!(
			parse_v2_user_id(
				br#"{"id":"360143a9-2db5-433b-a196-89eb0288a3ca","channelName":"ViewerOne"}"#,
				"viewerone"
			)
			.unwrap(),
			"360143a9-2db5-433b-a196-89eb0288a3ca"
		);
		assert_eq!(
			parse_achievements_user_id(
				br#"{"user":{"id":"147997363779141632","username":"ViewerTwo"}}"#,
				"viewertwo"
			)
			.unwrap(),
			"147997363779141632"
		);
		assert_eq!(
			parse_achievements_user_id(br#"{"user":null}"#, "nobody").unwrap_err(),
			"ALTSTREAM_LOOKUP_NOT_FOUND"
		);
		assert_eq!(
			parse_v2_user_id(
				br#"{"id":"123","channelName":"someone_else"}"#,
				"viewerone"
			)
			.unwrap_err(),
			"ALTSTREAM_LOOKUP_NOT_FOUND"
		);
	}

	async fn start_mock_server<F>(filter: F) -> (String, tokio::task::JoinHandle<()>)
	where
		F: Filter<Error = warp::Rejection> + Clone + Send + Sync + 'static,
		F::Extract: warp::Reply,
	{
		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let addr = listener.local_addr().unwrap();
		let handle = tokio::spawn(async move {
			warp::serve(filter).incoming(listener).run().await;
		});
		(format!("http://127.0.0.1:{}", addr.port()), handle)
	}

	#[tokio::test]
	async fn local_sse_stream_delivers_events_keeps_quiet_pings_and_maps_auth_and_rate_limits() {
		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let addr = listener.local_addr().unwrap();
		let base = format!("http://127.0.0.1:{}", addr.port());
		let server = tokio::spawn(async move {
			loop {
				let Ok((mut socket, _)) = listener.accept().await else {
					break;
				};
				tokio::spawn(async move {
					let mut buf = [0u8; 4096];
					let Ok(n) = socket.read(&mut buf).await else {
						return;
					};
					let req = String::from_utf8_lossy(&buf[..n]);
					let first_line = req.lines().next().unwrap_or("");
					let path = first_line.split_whitespace().nth(1).unwrap_or("");
					let has_valid_auth = req.lines().any(|line| {
						line.eq_ignore_ascii_case(
							"authorization: Bearer as_bot_fixture_secret",
						)
					});

					if path.contains("channel=mature") && !has_valid_auth {
						let _ = socket
							.write_all(
								b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 25\r\nConnection: close\r\n\r\n{\"error\":\"auth required\"}",
							)
							.await;
					} else if path.contains("channel=throttled") {
						let _ = socket
							.write_all(
								b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 30\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
							)
							.await;
					} else if path.contains("channel=badgateway") {
						let _ = socket
							.write_all(
								b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 16\r\nConnection: close\r\n\r\n<html>502</html>",
							)
							.await;
					} else if path.contains("channel=stalled") {
						let _ = socket
							.write_all(
								b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n",
							)
							.await;
						tokio::time::sleep(Duration::from_secs(5)).await;
					} else {
						let _ = socket
							.write_all(
								b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n: ping\n\ndata: {\"id\":\"101\",\"type\":\"message\",\"message\":{\"text\":\"hi\"}}\n\n",
							)
							.await;
					}
					let _ = socket.shutdown().await;
				});
			}
		});

		let mut connected = false;
		let mut received = Vec::new();
		let outcome = stream_chat_once(
			&base,
			"publicchan",
			None,
			Duration::from_secs(5),
			|| connected = true,
			|msg| received.push(msg),
		)
		.await;
		assert!(connected);
		assert_eq!(
			received,
			vec![r#"{"id":"101","type":"message","message":{"text":"hi"}}"#]
		);
		assert!(matches!(
			outcome,
			SseConnectOutcome::Retry {
				saw_activity: true,
				..
			}
		));

		let unauth = stream_chat_once(
			&base,
			"mature",
			None,
			Duration::from_secs(5),
			|| {},
			|_| {},
		)
		.await;
		assert_eq!(
			unauth,
			SseConnectOutcome::Reauthorize {
				code: 401,
				had_token: false
			}
		);

		let mut mature_connected = false;
		let mut mature_received = Vec::new();
		let _ = stream_chat_once(
			&base,
			"mature",
			Some("as_bot_fixture_secret"),
			Duration::from_secs(5),
			|| mature_connected = true,
			|msg| mature_received.push(msg),
		)
		.await;
		assert!(mature_connected);
		assert_eq!(mature_received.len(), 1);

		let limited = stream_chat_once(
			&base,
			"throttled",
			None,
			Duration::from_secs(5),
			|| {},
			|_| {},
		)
		.await;
		assert_eq!(
			limited,
			SseConnectOutcome::Retry {
				code: Some(429),
				message: "AltStream rate limited the connection; retrying later.",
				retry_after: Some(Duration::from_secs(30)),
				saw_activity: false,
			}
		);

		let non_sse = stream_chat_once(
			&base,
			"badgateway",
			None,
			Duration::from_secs(5),
			|| {},
			|_| {},
		)
		.await;
		assert!(matches!(
			non_sse,
			SseConnectOutcome::Retry {
				code: Some(200),
				saw_activity: false,
				..
			}
		));

		let timed_out = stream_chat_once(
			&base,
			"stalled",
			None,
			Duration::from_millis(50),
			|| {},
			|_| {},
		)
		.await;
		assert!(matches!(
			timed_out,
			SseConnectOutcome::Retry {
				code: None,
				saw_activity: false,
				..
			}
		));

		server.abort();
	}

	#[tokio::test]
	async fn verify_channel_and_lookup_enforce_mature_auth_and_preserve_string_ids() {
		let channel_route = warp::path!("api" / "v1" / "channels" / String).map(
			|name: String| match name.as_str() {
				"publicchan" => warp::reply::with_status(
					r#"{"data":{"username":"publicchan","displayName":"PublicChan","avatarUrl":"/api/media/avatars/pub.webp","isAdult":false}}"#,
					warp::http::StatusCode::OK,
				),
				"maturechan" => warp::reply::with_status(
					r#"{"data":{"username":"maturechan","displayName":"MatureChan","avatarUrl":null,"isAdult":true}}"#,
					warp::http::StatusCode::OK,
				),
				_ => warp::reply::with_status(
					r#"{"error":"not found"}"#,
					warp::http::StatusCode::NOT_FOUND,
				),
			},
		);
		let achievements_route = warp::path!("api" / "v1" / "achievements" / String)
			.map(|name: String| match name.as_str() {
				"publicchan" => warp::reply::with_status(
					r#"{"user":{"id":"360143a9-2db5-433b-a196-89eb0288a3ca","username":"publicchan"}}"#,
					warp::http::StatusCode::OK,
				),
				_ => warp::reply::with_status(
					r#"{"user":null}"#,
					warp::http::StatusCode::OK,
				),
			});
		let users_route = warp::path!("api" / "v2" / "users" / String)
			.and(warp::header::optional::<String>("authorization"))
			.map(|name: String, auth: Option<String>| {
				if auth.as_deref() != Some("Bearer as_bot_valid") {
					return warp::reply::with_status(
						r#"{"error":"invalid token"}"#,
						warp::http::StatusCode::UNAUTHORIZED,
					);
				}
				if name == "maturechan" {
					warp::reply::with_status(
						r#"{"id":"147997363779141632","channelName":"maturechan"}"#,
						warp::http::StatusCode::OK,
					)
				} else {
					warp::reply::with_status(
						r#"{"error":"not found"}"#,
						warp::http::StatusCode::NOT_FOUND,
					)
				}
			});
		let chat_route = warp::path!("api" / "v2" / "chat")
			.and(warp::query::<std::collections::HashMap<String, String>>())
			.and(warp::header::optional::<String>("authorization"))
			.map(|query: std::collections::HashMap<String, String>, auth: Option<String>| {
				let channel = query.get("channel").cloned().unwrap_or_default();
				if channel == "maturechan" && auth.as_deref() != Some("Bearer as_bot_valid") {
					return warp::reply::with_status(
						r#"{"error":"auth required"}"#,
						warp::http::StatusCode::UNAUTHORIZED,
					);
				}
				warp::reply::with_status("[]", warp::http::StatusCode::OK)
			});

		let routes = channel_route
			.or(achievements_route)
			.or(users_route)
			.or(chat_route);
		let (base, server) = start_mock_server(routes).await;

		let public = verify_channel_with_base(&base, "@PublicChan", None)
			.await
			.unwrap();
		assert_eq!(public.service_id, "360143a9-2db5-433b-a196-89eb0288a3ca");
		assert_eq!(public.username, "publicchan");
		assert_eq!(public.display_name, "PublicChan");
		assert_eq!(
			public.image.as_deref(),
			Some(format!("{base}/api/media/avatars/pub.webp").as_str())
		);
		assert!(!public.authenticated);

		assert_eq!(
			verify_channel_with_base(&base, "maturechan", None)
				.await
				.unwrap_err(),
			"ALTSTREAM_AUTH_REQUIRED"
		);
		assert_eq!(
			verify_channel_with_base(&base, "maturechan", Some("as_bot_wrong"))
				.await
				.unwrap_err(),
			"ALTSTREAM_INVALID_TOKEN"
		);
		let mature = verify_channel_with_base(&base, "maturechan", Some("as_bot_valid"))
			.await
			.unwrap();
		assert_eq!(mature.service_id, "147997363779141632");
		assert!(mature.authenticated);
		assert!(mature.is_adult);

		assert_eq!(
			verify_channel_with_base(&base, "missingchan", None)
				.await
				.unwrap_err(),
			"ALTSTREAM_CHANNEL_NOT_FOUND"
		);

		assert_eq!(
			lookup_user_id_with_base(&base, "publicchan", None)
				.await
				.unwrap(),
			"360143a9-2db5-433b-a196-89eb0288a3ca"
		);
		assert_eq!(
			lookup_user_id_with_base(&base, "maturechan", Some("as_bot_valid"))
				.await
				.unwrap(),
			"147997363779141632"
		);
		assert_eq!(
			lookup_user_id_with_base(&base, "maturechan", Some("as_bot_wrong"))
				.await
				.unwrap_err(),
			"ALTSTREAM_LOOKUP_CREDENTIALS"
		);
		assert_eq!(
			lookup_user_id_with_base(&base, "nobody", None)
				.await
				.unwrap_err(),
			"ALTSTREAM_LOOKUP_NOT_FOUND"
		);

		server.abort();
	}
}
