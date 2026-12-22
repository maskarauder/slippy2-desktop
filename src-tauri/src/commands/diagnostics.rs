use crate::file;
use std::{
	fs::{self, File},
	io::{Read, Seek, SeekFrom},
	path::PathBuf,
};
use tauri::{AppHandle, Manager};
#[tauri::command]
pub async fn read_recent_log(app: AppHandle) -> Result<String, String> {
	let path = app
		.path()
		.app_log_dir()
		.map_err(|_| "Unable to locate logs.")?
		.join(format!("{}.log", crate::get_log_file_name()));
	tokio::task::spawn_blocking(move || {
		let mut file =
			File::open(path).map_err(|_| "Unable to open the current log.")?;
		let start = file
			.metadata()
			.map_err(|_| "Unable to read log metadata.")?
			.len()
			.saturating_sub(512 * 1024);
		file.seek(SeekFrom::Start(start))
			.map_err(|_| "Unable to read log tail.")?;
		let mut bytes = Vec::new();
		file.take(512 * 1024)
			.read_to_end(&mut bytes)
			.map_err(|_| "Unable to read log tail.")?;
		let text = String::from_utf8_lossy(&bytes).into_owned();
		Ok(if start > 0 {
			text.split_once('\n')
				.map(|(_, tail)| tail.to_owned())
				.unwrap_or_default()
		} else {
			text
		})
	})
	.await
	.map_err(|_| "Log reader stopped.".to_string())?
}

#[tauri::command]
pub async fn export_diagnostics_json(
	json_string: String,
	destination: String,
	app: AppHandle,
) -> Result<(), String> {
	if json_string.len() as u64 > file::MAX_JSON_BYTES {
		return Err("Diagnostics payload exceeds size limit.".into());
	}
	let mut target = PathBuf::from(&destination);
	if destination.is_empty()
		|| destination.len() > 4096
		|| destination.bytes().any(|b| b < 0x20 || b == 0x7f)
		|| !target.is_absolute()
	{
		return Err("Invalid diagnostics export path.".into());
	}
	target.set_extension("json");
	let config_root = file::config_path(&app);
	let tiles_root = file::tiles_path(&app);
	if target.starts_with(&config_root) || target.starts_with(&tiles_root) {
		return Err(
			"Choose a diagnostics destination outside Slippy2 Desktop's internal directories."
				.into(),
		);
	}
	tokio::task::spawn_blocking(move || {
		if file::is_symlink(&target) {
			return Err("Refusing to overwrite a symlink.".to_string());
		}
		if let Some(parent) = target.parent() {
			fs::create_dir_all(parent)
				.map_err(|_| "Unable to prepare export folder.".to_string())?;
		}
		fs::write(&target, json_string)
			.map_err(|_| "Unable to write diagnostics file.".to_string())
	})
	.await
	.map_err(|_| "Diagnostics export stopped.".to_string())?
}
