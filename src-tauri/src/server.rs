use std::{path::PathBuf, sync::Arc};
use tokio::sync::Semaphore;
use warp::{Filter, Reply};
pub mod access;
pub mod static_files;
pub mod websocket;

use static_files::{
	Forbidden, MAX_CONCURRENT_HTTP, media_route, overlay_route, preview_route,
	reject_errors, tiles_route,
};

pub fn setup(
	connections: websocket::WebsocketConnections,
	(overlay_server_path, tiles_path, temp_files_path, media_files_path): (
		PathBuf,
		PathBuf,
		PathBuf,
		PathBuf,
	),
) -> Result<(), Box<dyn std::error::Error + 'static>> {
	let port: u16 = if cfg!(dev) { 57140 } else { 57143 };
	let std_listener =
		std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))?;
	std_listener.set_nonblocking(true)?;
	let http_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_HTTP));

	// home route that just returns the word "squish" for fun
	let home_route = warp::path::end().map(|| "squish".into_response());

	let overlay_server_route =
		overlay_route(overlay_server_path, http_slots.clone());

	// allows overlay server to access public tile core and icon files
	let tiles_route = tiles_route(tiles_path, http_slots.clone());

	// used to preview media files in the temp folder for file input
	let preview_route = preview_route(temp_files_path, http_slots.clone());

	// for all media files saved by widgets using media inputs
	let media_route = media_route(media_files_path, http_slots);

	let websocket_route = warp::path("websocket")
		.and(warp::path::end())
		.and(warp::header::optional::<String>("origin"))
		.and_then(|origin: Option<String>| async move {
			if access::allowed_origin(origin.as_deref()) {
				Ok(())
			} else {
				Err(warp::reject::custom(Forbidden))
			}
		})
		.untuple_one()
		.and(warp::ws())
		.and(warp::any().map(move || connections.clone()))
		.map(
			|ws: warp::ws::Ws, connections: websocket::WebsocketConnections| {
				ws.max_message_size(1024 * 1024)
					.max_frame_size(1024 * 1024)
					.on_upgrade(|websocket| {
						websocket::connect(websocket, connections)
					})
			},
		);

	if cfg!(dev) {
		// no need to run overlay server in dev here
		// that's run from src-overlay directly on port 57141
		let routes = home_route
			.or(tiles_route)
			.or(websocket_route)
			.or(preview_route)
			.or(media_route)
			// Allow the separate development overlay and Tauri preview origins.
			.with(warp::cors().allow_origins([
				"http://localhost:57141",
				"http://127.0.0.1:57141",
				"http://tauri.localhost",
				"tauri://localhost",
			]));

		let routes = warp::header::<String>("host")
			.and_then(|host: String| async move {
				if access::allowed_host(&host) {
					Ok(())
				} else {
					Err(warp::reject::custom(Forbidden))
				}
			})
			.untuple_one()
			.and(routes)
			.recover(reject_errors)
			.boxed();

		// port 57140 in dev
		// widget server running on port 57141
		tauri::async_runtime::spawn(async move {
			match tokio::net::TcpListener::from_std(std_listener) {
				Ok(listener) => warp::serve(routes).incoming(listener).run().await,
				Err(error) => log::error!("Overlay server failed to start: {error}"),
			}
		});
	} else {
		let routes = home_route
			.or(overlay_server_route)
			.or(tiles_route)
			.or(preview_route)
			.or(media_route)
			// Browser WebSockets use the explicit Origin check above.
			.or(websocket_route);

		let routes = warp::header::<String>("host")
			.and_then(|host: String| async move {
				if access::allowed_host(&host) {
					Ok(())
				} else {
					Err(warp::reject::custom(Forbidden))
				}
			})
			.untuple_one()
			.and(routes)
			.recover(reject_errors)
			.boxed();

		// port 57143 in production, widget server running on the same port
		// 57143 kind of looks like slime :3c
		tauri::async_runtime::spawn(async move {
			match tokio::net::TcpListener::from_std(std_listener) {
				Ok(listener) => warp::serve(routes).incoming(listener).run().await,
				Err(error) => log::error!("Overlay server failed to start: {error}"),
			}
		});
	}

	Ok(())
}
