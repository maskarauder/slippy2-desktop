use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use tokio::{
	io::{AsyncReadExt, AsyncWriteExt},
	net::{TcpListener, TcpStream},
	sync::oneshot,
	time::{Duration, timeout},
};
use url::Url;

const MAX_TOKEN_RESPONSE_BYTES: usize = 64 * 1024;
const CONNECTION_IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_BYTES: usize = 8192;

static ACTIVE_OAUTH_CANCEL: OnceLock<Mutex<Option<oneshot::Sender<()>>>> =
	OnceLock::new();
static GOOGLE_OAUTH_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn google_oauth_client() -> Result<&'static reqwest::Client, String> {
	if let Some(client) = GOOGLE_OAUTH_CLIENT.get() {
		return Ok(client);
	}
	let built = reqwest::Client::builder()
		.timeout(Duration::from_secs(30))
		.connect_timeout(Duration::from_secs(10))
		.redirect(Policy::none())
		.build()
		.map_err(|_| "Unable to initialize Google OAuth client.".to_string())?;
	Ok(GOOGLE_OAUTH_CLIENT.get_or_init(|| built))
}

fn constant_time_eq(left: &str, right: &str) -> bool {
	left.len() == right.len()
		&& left
			.bytes()
			.zip(right.bytes())
			.fold(0u8, |diff, (a, b)| diff | (a ^ b))
			== 0
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthCallback {
	code: String,
	redirect_uri: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct GoogleTokenResponse {
	access_token: String,
	expires_in: u64,
	#[serde(skip_serializing_if = "Option::is_none")]
	refresh_token: Option<String>,
	scope: String,
	token_type: String,
}

async fn read_request_line(stream: &mut TcpStream) -> Option<String> {
	let mut buffer = Vec::with_capacity(1024);
	let mut chunk = [0u8; 1024];
	while buffer.len() < MAX_REQUEST_BYTES {
		let read = timeout(CONNECTION_IO_TIMEOUT, stream.read(&mut chunk))
			.await
			.ok()?
			.ok()?;
		if read == 0 {
			break;
		}
		buffer.extend_from_slice(&chunk[..read]);
		if buffer.windows(2).any(|w| w == b"\r\n")
			|| buffer.contains(&b'\n')
		{
			break;
		}
	}
	let text = String::from_utf8_lossy(&buffer);
	text.lines().next().map(str::to_owned)
}

#[tauri::command]
pub async fn start_youtube_oauth(
	client_id: String,
	code_challenge: String,
	state: String,
	scope: String,
) -> Result<OAuthCallback, String> {
	if state.is_empty() || state.len() > 256 {
		return Err("Invalid OAuth state parameter.".into());
	}

	let (cancel_tx, mut cancel_rx) = oneshot::channel();
	{
		let slot = ACTIVE_OAUTH_CANCEL.get_or_init(|| Mutex::new(None));
		let mut guard = slot
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		if let Some(previous) = guard.replace(cancel_tx) {
			let _ = previous.send(());
		}
	}

	let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
		.await
		.map_err(|error| {
			format!(
				"Unable to start the Google OAuth callback listener: {error}"
			)
		})?;
	let port = listener
		.local_addr()
		.map_err(|error| {
			format!("Unable to read the Google OAuth callback address: {error}")
		})?
		.port();
	let redirect_uri = format!("http://127.0.0.1:{port}");

	let mut authorization_url = Url::parse(
		"https://accounts.google.com/o/oauth2/v2/auth",
	)
	.map_err(|error| {
		format!("Unable to create the Google authorization URL: {error}")
	})?;
	authorization_url
		.query_pairs_mut()
		.append_pair("client_id", &client_id)
		.append_pair("redirect_uri", &redirect_uri)
		.append_pair("response_type", "code")
		.append_pair("scope", &scope)
		.append_pair("code_challenge", &code_challenge)
		.append_pair("code_challenge_method", "S256")
		.append_pair("state", &state)
		.append_pair("access_type", "offline")
		.append_pair("prompt", "consent");

	webbrowser::open(authorization_url.as_str()).map_err(|error| {
		format!("Unable to open Google authorization: {error}")
	})?;

	timeout(Duration::from_secs(5 * 60), async {
		loop {
			let (mut stream, _) = tokio::select! {
				_ = &mut cancel_rx => {
					return Err("Google authorization was replaced by a newer attempt.".to_string());
				}
				accepted = listener.accept() => {
					match accepted {
						Ok(pair) => pair,
						Err(_) => continue,
					}
				}
			};

			let Some(first_line) = read_request_line(&mut stream).await else {
				continue;
			};
			let Some(request_target) = first_line.split_whitespace().nth(1)
			else {
				let _ = write_oauth_response(&mut stream, "400 Bad Request", false)
					.await;
				continue;
			};

			let callback_url =
				match Url::parse(&format!("{redirect_uri}{request_target}")) {
					Ok(url) => url,
					Err(_) => {
						let _ = write_oauth_response(
							&mut stream,
							"400 Bad Request",
							false,
						)
						.await;
						continue;
					}
				};
			let query: std::collections::HashMap<_, _> =
				callback_url.query_pairs().into_owned().collect();

			if !query
				.get("state")
				.is_some_and(|received| constant_time_eq(received, &state))
			{
				let _ = write_oauth_response(
					&mut stream,
					"400 Bad Request",
					false,
				)
				.await;
				continue;
			}

			if let Some(error) = query.get("error") {
				let _ =
					write_oauth_response(&mut stream, "200 OK", false).await;
				return Err(format!(
					"Google authorization was not completed: {error}"
				));
			}

			if let Some(code) = query.get("code") {
				let _ = write_oauth_response(&mut stream, "200 OK", true).await;
				return Ok(OAuthCallback {
					code: code.clone(),
					redirect_uri,
				});
			}

			let _ =
				write_oauth_response(&mut stream, "400 Bad Request", false)
					.await;
		}
	})
	.await
	.map_err(|_| {
		"Google authorization timed out after five minutes.".to_string()
	})?
}

#[tauri::command]
pub async fn exchange_youtube_oauth_code(
	client_id: String,
	client_secret: String,
	code: String,
	code_verifier: String,
	redirect_uri: String,
) -> Result<GoogleTokenResponse, String> {
	request_google_tokens(&[
		("client_id", client_id),
		("client_secret", client_secret),
		("code", code),
		("code_verifier", code_verifier),
		("grant_type", "authorization_code".to_string()),
		("redirect_uri", redirect_uri),
	])
	.await
}

#[tauri::command]
pub async fn refresh_youtube_oauth_token(
	client_id: String,
	client_secret: String,
	refresh_token: String,
) -> Result<GoogleTokenResponse, String> {
	request_google_tokens(&[
		("client_id", client_id),
		("client_secret", client_secret),
		("refresh_token", refresh_token),
		("grant_type", "refresh_token".to_string()),
	])
	.await
}

async fn request_google_tokens(
	params: &[(&str, String)],
) -> Result<GoogleTokenResponse, String> {
	// `Serializer` contains a non-Send encoding callback. Finish and drop it
	// before the request reaches an await point so Tauri can run this command
	// on its multithreaded async runtime.
	let request_body = {
		let mut serializer =
			url::form_urlencoded::Serializer::new(String::new());
		for (key, value) in params {
			serializer.append_pair(key, value);
		}
		serializer.finish()
	};
	let client = google_oauth_client()?;
	let mut response = client
		.post("https://oauth2.googleapis.com/token")
		.header("Content-Type", "application/x-www-form-urlencoded")
		.body(request_body)
		.send()
		.await
		.map_err(|_| "Unable to contact Google OAuth.".to_string())?;
	let status = response.status();
	let mut bytes = Vec::new();
	while let Some(chunk) = response
		.chunk()
		.await
		.map_err(|_| "Unable to read the Google OAuth response.".to_string())?
	{
		if bytes.len() + chunk.len() > MAX_TOKEN_RESPONSE_BYTES {
			return Err("Google OAuth response exceeded size limit.".into());
		}
		bytes.extend_from_slice(&chunk);
	}
	let response_body = String::from_utf8(bytes)
		.map_err(|_| "Google returned an invalid OAuth response.".to_string())?;

	if !status.is_success() {
		let code = serde_json::from_str::<serde_json::Value>(&response_body)
			.ok()
			.and_then(|body| {
				body.get("error")
					.and_then(|value| value.as_str())
					.filter(|value| {
						value.len() <= 64
							&& value
								.chars()
								.all(|c| c.is_ascii_lowercase() || c == '_')
					})
					.map(str::to_string)
			})
			.unwrap_or_else(|| "unknown_error".to_string());
		return Err(serde_json::json!({
			"source": "google-oauth",
			"status": status.as_u16(),
			"message": format!(
				"Google OAuth token request failed: {code} (HTTP {status})."
			),
			"code": code,
		})
		.to_string());
	}

	serde_json::from_str(&response_body)
		.map_err(|_| "Google returned an invalid OAuth response.".to_string())
}

async fn write_oauth_response(
	stream: &mut TcpStream,
	status: &str,
	success: bool,
) -> Result<(), String> {
	let body = if success {
		"<!doctype html><meta charset=\"utf-8\"><title>Slippy2 Desktop connected</title><p>YouTube is connected. You can close this tab and return to Slippy2 Desktop.</p>"
	} else {
		"<!doctype html><meta charset=\"utf-8\"><title>Slippy2 Desktop connection failed</title><p>YouTube could not be connected. Return to Slippy2 Desktop for details.</p>"
	};
	let response = format!(
		"HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
		body.len(),
	);
	timeout(CONNECTION_IO_TIMEOUT, stream.write_all(response.as_bytes()))
		.await
		.map_err(|_| "Timed out responding to OAuth callback.".to_string())?
		.map_err(|_| "Unable to respond to the Google OAuth callback.".to_string())
}
