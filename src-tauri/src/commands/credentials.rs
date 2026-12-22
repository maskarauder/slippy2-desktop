use crate::{
	AppState,
	secret::{delete_secret, get_secret, set_secret},
};
use tauri::State;

#[tauri::command]
pub async fn get_secret_key(
	state: State<'_, AppState>,
	key: String,
) -> Result<String, String> {
	let entries = state.secret_entries.clone();
	let key_for_log = key.clone();
	match tauri::async_runtime::spawn_blocking(move || get_secret(&entries, &key))
		.await
		.map_err(|_| "Credential reader stopped.".to_string())?
	{
		Ok(entry) => Ok(entry),
		Err(reason) => {
			let error_message =
				format!("Error getting secret key ({key_for_log}): {reason}");
			log::error!("{}", error_message);
			Err(error_message)
		}
	}
}

#[tauri::command]
pub async fn set_secret_key(
	state: State<'_, AppState>,
	key: String,
	value: String,
) -> Result<(), String> {
	let entries = state.secret_entries.clone();
	let key_for_log = key.clone();
	match tauri::async_runtime::spawn_blocking(move || {
		set_secret(&entries, &key, &value)
	})
	.await
	.map_err(|_| "Credential writer stopped.".to_string())?
	{
		Ok(()) => Ok(()),
		Err(reason) => {
			let error_message =
				format!("Error setting secret key ({key_for_log}): {reason}");
			log::error!("{}", error_message);
			Err(error_message)
		}
	}
}

#[tauri::command]
pub async fn delete_secret_key(
	state: State<'_, AppState>,
	key: String,
) -> Result<(), String> {
	let entries = state.secret_entries.clone();
	let key_for_log = key.clone();
	match tauri::async_runtime::spawn_blocking(move || {
		delete_secret(&entries, &key)
	})
	.await
	.map_err(|_| "Credential deleter stopped.".to_string())?
	{
		Ok(()) => Ok(()),
		Err(reason) => {
			let error_message =
				format!("Error deleting secret key ({key_for_log}): {reason}");
			log::error!("{}", error_message);
			Err(error_message)
		}
	}
}
