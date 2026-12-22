use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebouncedEvent, Debouncer, RecommendedCache};
use std::{
	collections::HashSet,
	ffi::OsStr,
	fs,
	path::PathBuf,
	time::Duration,
};
use tauri::{Emitter, EventTarget};
use tokio::sync::mpsc::{Receiver, channel};

use crate::get_app_handle;

const WATCH_CHANNEL_CAPACITY: usize = 64;

fn async_watcher() -> notify::Result<(
	Debouncer<RecommendedWatcher, RecommendedCache>,
	Receiver<Result<Vec<DebouncedEvent>, Vec<notify::Error>>>,
)> {
	let (sender, receiver) = channel(WATCH_CHANNEL_CAPACITY);

	// Automatically select the best implementation for your platform.
	// You can also access each implementation directly e.g. INotifyWatcher.
	let debounced_watcher = notify_debouncer_full::new_debouncer(
		Duration::from_secs(2),
		None,
		move |result| {
			let _ = sender.try_send(result);
		},
	)?;

	Ok((debounced_watcher, receiver))
}

pub async fn async_watch(watch_path: PathBuf) -> notify::Result<()> {
	let create_path = watch_path.clone();
	let _ = tauri::async_runtime::spawn_blocking(move || {
		fs::create_dir_all(&create_path)
	})
	.await;

	let (mut watcher, mut receiver) = async_watcher()?;
	let app_handle = get_app_handle();

	// Add a path to be watched. All files and directories at that path and
	// below will be monitored for changes.
	watcher.watch(watch_path.clone(), RecursiveMode::Recursive)?;

	while let Some(result) = receiver.recv().await {
		match result {
			Ok(events) => {
				let mut emitted: HashSet<String> = HashSet::new();
				for event in events.iter() {
					if event.kind.is_access() || event.kind.is_other() {
						// ignore these events
						continue;
					}

					for event_path in event.paths.iter() {
						let is_file = tokio::fs::metadata(event_path)
							.await
							.map(|meta| meta.is_file())
							.unwrap_or(false);
						if !is_file {
							continue;
						}

						let widget_path =
							match event_path.strip_prefix(&watch_path) {
								Ok(path) => path,
								Err(_) => continue,
							};
						let mut path_iterator = widget_path.iter();

						let tile_id = match path_iterator.next() {
							Some(os_name) => match os_name.to_str() {
								Some(name) => name,
								None => continue,
							},
							None => continue,
						};
						if !tile_id.starts_with("widget_") {
							continue;
						}

						let inner_folder = match path_iterator.next() {
							Some(name) => name,
							None => continue,
						};
						if inner_folder != OsStr::new("core") {
							continue;
						}

						if !emitted.insert(tile_id.to_string()) {
							break;
						}

						log::debug!(
							"Widget Core {:?}: {} {:?}",
							event.kind,
							tile_id,
							event
								.paths
								.iter()
								.map(|path| {
									let base_path = path
										.strip_prefix(&watch_path)
										.unwrap_or(path);
									base_path
										.strip_prefix(tile_id)
										.unwrap_or(base_path)
								})
								.collect::<Vec<_>>()
						);

						if let Err(error) = app_handle.emit_to(
							EventTarget::webview_window("main"),
							"widget-core-watch",
							tile_id,
						) {
							log::error!(
								"Error emitting widget-core-watch event: {}",
								error
							);
						}

						break;
					}
				}
			}
			Err(errors) => log::error!("Notify Watch Error! {:?}", errors),
		}
	}

	Ok(())
}
