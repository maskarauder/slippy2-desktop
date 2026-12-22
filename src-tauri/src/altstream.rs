use crate::{
	altstream_api::{
		DEFAULT_BASE_URL, KEEPALIVE_TIMEOUT, MAX_RETRY_DELAY,
		SseConnectOutcome, backoff_delay, stream_chat_once,
	},
	session_tasks::{SessionTasks, guard_reader},
};
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::time::sleep;

#[derive(Default)]
pub struct AltStreamConnections {
	tasks: Arc<SessionTasks>,
}

impl AltStreamConnections {
	pub async fn start(
		&self,
		account_id: String,
		session_id: String,
		channel: String,
		bot_token: Option<String>,
		app_handle: AppHandle,
	) {
		let task_account_id = account_id.clone();
		let task_session_id = session_id.clone();
		let tasks_cleanup = self.tasks.clone();
		self.tasks
			.replace(account_id, session_id, || {
				tokio::spawn(async move {
					loop {
						if guard_reader(consume_chat_stream(
							task_account_id.clone(),
							task_session_id.clone(),
							channel.clone(),
							bot_token.clone(),
							app_handle.clone(),
						))
						.await
						.is_ok()
						{
							break;
						}
						log::error!(
							"AltStream chat reader stopped unexpectedly; retrying in five minutes."
						);
						emit_status(
							&app_handle,
							&task_account_id,
							&task_session_id,
							"reconnecting",
							None,
							Some(
								"The native AltStream reader stopped unexpectedly; retrying in five minutes."
									.into(),
							),
							Some(MAX_RETRY_DELAY.as_millis() as u64),
						);
						sleep(MAX_RETRY_DELAY).await;
					}
					tasks_cleanup
						.finish(&task_account_id, &task_session_id)
						.await;
				})
			})
			.await;
	}

	pub async fn stop(&self, account_id: &str, session_id: &str) {
		self.tasks.stop(account_id, session_id).await;
	}
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AltStreamMessagePayload {
	account_id: String,
	session_id: String,
	message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AltStreamStatusPayload {
	account_id: String,
	session_id: String,
	state: String,
	code: Option<u16>,
	message: Option<String>,
	retry_after_ms: Option<u64>,
}

async fn consume_chat_stream(
	account_id: String,
	session_id: String,
	channel: String,
	bot_token: Option<String>,
	app_handle: AppHandle,
) {
	let mut attempt: u32 = 0;

	loop {
		log::info!("AltStream SSE connection attempt starting.");
		emit_status(
			&app_handle,
			&account_id,
			&session_id,
			"connecting",
			None,
			None,
			None,
		);

		let outcome = stream_chat_once(
			DEFAULT_BASE_URL,
			&channel,
			bot_token.as_deref(),
			KEEPALIVE_TIMEOUT,
			|| {
				emit_status(
					&app_handle,
					&account_id,
					&session_id,
					"connected",
					None,
					None,
					None,
				);
			},
			|message| {
				emit_message(&app_handle, &account_id, &session_id, message);
			},
		)
		.await;

		match outcome {
			SseConnectOutcome::Reauthorize { code, had_token } => {
				let message = if had_token {
					"AltStream rejected the bot token or channel permissions."
				} else {
					"This AltStream channel requires a channel bot token (for example, 18+ or login-gated chat)."
				};
				emit_status(
					&app_handle,
					&account_id,
					&session_id,
					"reauthorize",
					Some(code),
					Some(message.to_string()),
					None,
				);
				return;
			}
			SseConnectOutcome::NotFound => {
				emit_status(
					&app_handle,
					&account_id,
					&session_id,
					"error",
					Some(404),
					Some("AltStream channel was not found.".to_string()),
					None,
				);
				return;
			}
			SseConnectOutcome::Retry {
				code,
				message,
				retry_after,
				saw_activity,
			} => {
				if saw_activity {
					attempt = 0;
				}
				let delay = retry_after.unwrap_or_else(|| backoff_delay(attempt));
				attempt = attempt.saturating_add(1);
				emit_status(
					&app_handle,
					&account_id,
					&session_id,
					"reconnecting",
					code,
					Some(message.to_string()),
					Some(delay.as_millis() as u64),
				);
				sleep(delay).await;
			}
		}
	}
}

fn emit_message(
	app_handle: &AppHandle,
	account_id: &str,
	session_id: &str,
	message: String,
) {
	if let Err(error) = app_handle.emit(
		"altstream-chat-message",
		AltStreamMessagePayload {
			account_id: account_id.to_string(),
			session_id: session_id.to_string(),
			message,
		},
	) {
		log::error!("Unable to emit an AltStream chat message: {error}");
	}
}

fn emit_status(
	app_handle: &AppHandle,
	account_id: &str,
	session_id: &str,
	state: &str,
	code: Option<u16>,
	message: Option<String>,
	retry_after_ms: Option<u64>,
) {
	if let Err(error) = app_handle.emit(
		"altstream-chat-status",
		AltStreamStatusPayload {
			account_id: account_id.to_string(),
			session_id: session_id.to_string(),
			state: state.to_string(),
			code,
			message,
			retry_after_ms,
		},
	) {
		log::error!("Unable to emit AltStream connection status: {error}");
	}
}
