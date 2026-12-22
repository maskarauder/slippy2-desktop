use crate::{AppState, altstream, altstream_api, secret::get_secret};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredTokens {
	access_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedAltStreamChannel {
	pub service_id: String,
	pub username: String,
	pub display_name: String,
	pub image: Option<String>,
	pub is_adult: bool,
	pub authenticated: bool,
}

async fn read_optional_bot_token(
	state: State<'_, AppState>,
	account_id: &str,
) -> Option<String> {
	let entries = state.secret_entries.clone();
	let key = account_id.to_string();
	let stored = tauri::async_runtime::spawn_blocking(move || {
		get_secret(&entries, &key)
	})
	.await
	.ok()?
	.ok()?;
	let tokens: StoredTokens = serde_json::from_str(&stored).ok()?;
	let trimmed = tokens.access_token.trim();
	(!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[tauri::command]
pub async fn start_altstream_chat(
	account_id: String,
	session_id: String,
	channel: String,
	app_handle: AppHandle,
	state: State<'_, AppState>,
	connections: State<'_, altstream::AltStreamConnections>,
) -> Result<(), String> {
	let bot_token = read_optional_bot_token(state, &account_id).await;
	connections
		.start(account_id, session_id, channel, bot_token, app_handle)
		.await;
	Ok(())
}

#[tauri::command]
pub async fn stop_altstream_chat(
	account_id: String,
	session_id: String,
	connections: State<'_, altstream::AltStreamConnections>,
) -> Result<(), String> {
	connections.stop(&account_id, &session_id).await;
	Ok(())
}

#[tauri::command]
pub async fn verify_altstream_channel(
	username: String,
	bot_token: Option<String>,
) -> Result<VerifiedAltStreamChannel, String> {
	let verified =
		altstream_api::verify_channel(&username, bot_token.as_deref()).await?;
	Ok(VerifiedAltStreamChannel {
		service_id: verified.service_id,
		username: verified.username,
		display_name: verified.display_name,
		image: verified.image,
		is_adult: verified.is_adult,
		authenticated: verified.authenticated,
	})
}

#[tauri::command]
pub async fn lookup_altstream_user_id(
	account_id: String,
	username: String,
	state: State<'_, AppState>,
) -> Result<String, String> {
	let bot_token = read_optional_bot_token(state, &account_id).await;
	altstream_api::lookup_user_id(&username, bot_token.as_deref()).await
}
