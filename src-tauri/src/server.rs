use crate::file;
use std::{
	path::{Component, Path, PathBuf},
	sync::Arc,
};
use tokio::sync::Semaphore;
use warp::{Filter, Reply};
pub mod access;
pub mod websocket;

const MAX_CONCURRENT_HTTP: usize = 128;

#[derive(Debug)]
struct Forbidden;
impl warp::reject::Reject for Forbidden {}

#[derive(Debug)]
struct TooManyRequests;
impl warp::reject::Reject for TooManyRequests {}

fn decode_tail_components(tail: &str) -> Result<Vec<String>, ()> {
	if tail.contains('\\') || tail.contains('\0') {
		return Err(());
	}
	let mut segments = Vec::new();
	for raw in tail.split('/') {
		if raw.is_empty() {
			continue;
		}
		let decoded = percent_decode(raw).ok_or(())?;
		if decoded.is_empty()
			|| decoded == "."
			|| decoded == ".."
			|| decoded.contains('/')
			|| decoded.contains('\\')
			|| decoded.contains('\0')
		{
			return Err(());
		}
		segments.push(decoded);
	}
	Ok(segments)
}

fn percent_decode(input: &str) -> Option<String> {
	let bytes = input.as_bytes();
	let mut out = Vec::with_capacity(bytes.len());
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'%' {
			if i + 2 >= bytes.len() {
				return None;
			}
			let hi = (bytes[i + 1] as char).to_digit(16)?;
			let lo = (bytes[i + 2] as char).to_digit(16)?;
			out.push(((hi << 4) | lo) as u8);
			i += 3;
		} else {
			out.push(bytes[i]);
			i += 1;
		}
	}
	String::from_utf8(out).ok()
}

fn verify_no_symlinks_in_dir(root: &Path, segments: &[String]) -> bool {
	let mut relative = PathBuf::new();
	for seg in segments {
		let comp_path = Path::new(seg);
		let mut comps = comp_path.components();
		if !matches!(comps.next(), Some(Component::Normal(_)))
			|| comps.next().is_some()
		{
			return false;
		}
		relative.push(seg);
	}
	matches!(file::has_symlink_under(root, &relative), Ok(false))
}

fn is_allowed_tile_http_path(segments: &[String]) -> bool {
	if segments.len() < 2 {
		return false;
	}
	if !access::valid_widget_id(&segments[0]) {
		return false;
	}
	// Expose only widget core assets and tile icons over HTTP. Never expose
	// per-widget config/values.json or config/meta.json across localhost.
	if segments[1] == "core" {
		return true;
	}
	if segments[1] == "config"
		&& segments.get(2).map(String::as_str) == Some("icon")
	{
		return true;
	}
	false
}

fn static_guard(
	root: PathBuf,
	tile_scoped: bool,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (tokio::sync::OwnedSemaphorePermit,), Error = warp::Rejection>
+ Clone {
	warp::path::tail().and_then(move |tail: warp::path::Tail| {
		let root = root.clone();
		let http_slots = http_slots.clone();
		async move {
			let permit = http_slots
				.try_acquire_owned()
				.map_err(|_| warp::reject::custom(TooManyRequests))?;
			let segments = decode_tail_components(tail.as_str())
				.map_err(|_| warp::reject::custom(Forbidden))?;
			if tile_scoped && !is_allowed_tile_http_path(&segments) {
				return Err(warp::reject::custom(Forbidden));
			}
			let ok = tokio::task::spawn_blocking(move || {
				verify_no_symlinks_in_dir(&root, &segments)
			})
			.await
			.unwrap_or(false);
			if !ok {
				return Err(warp::reject::custom(Forbidden));
			}
			Ok(permit)
		}
	})
}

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

	let overlay_server_route = warp::path("overlay")
		.and(static_guard(overlay_server_path.clone(), false, http_slots.clone()))
		.and(warp::fs::dir(overlay_server_path))
		.map(|_permit, reply: warp::fs::File| {
			let mut response = reply.into_response();
			let headers = response.headers_mut();
			headers.insert(
				warp::http::header::X_FRAME_OPTIONS,
				warp::http::HeaderValue::from_static("DENY"),
			);
			headers.insert(
				warp::http::header::CONTENT_SECURITY_POLICY,
				warp::http::HeaderValue::from_static("frame-ancestors 'none'"),
			);
			response
		});

	// allows overlay server to access public tile core and icon files
	let tiles_route = warp::path("tile")
		.and(static_guard(tiles_path.clone(), true, http_slots.clone()))
		.and(warp::fs::dir(tiles_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response());

	// used to preview media files in the temp folder for file input
	let preview_route = warp::path("preview")
		.and(static_guard(temp_files_path.clone(), false, http_slots.clone()))
		.and(warp::fs::dir(temp_files_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response());

	// for all media files saved by widgets using media inputs
	let media_route = warp::path("media")
		.and(static_guard(media_files_path.clone(), false, http_slots.clone()))
		.and(warp::fs::dir(media_files_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response());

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

async fn reject_errors(
	rejection: warp::Rejection,
) -> Result<warp::reply::Response, warp::Rejection> {
	if rejection.find::<Forbidden>().is_some() {
		Ok(warp::reply::with_status(
			"Forbidden",
			warp::http::StatusCode::FORBIDDEN,
		)
		.into_response())
	} else if rejection.find::<TooManyRequests>().is_some() {
		Ok(warp::reply::with_status(
			"Too Many Requests",
			warp::http::StatusCode::TOO_MANY_REQUESTS,
		)
		.into_response())
	} else {
		Err(rejection)
	}
}

#[cfg(test)]
mod tests {
	use super::{decode_tail_components, is_allowed_tile_http_path};

	#[test]
	fn tile_http_filter_blocks_widget_values_and_traversal() {
		assert!(decode_tail_components("../secret").is_err());
		assert!(decode_tail_components("%2e%2e/secret").is_err());
		assert!(decode_tail_components("a\\b").is_err());
		assert!(is_allowed_tile_http_path(&[
			"widget_abc".into(),
			"core".into(),
			"index.html".into()
		]));
		assert!(is_allowed_tile_http_path(&[
			"widget_abc".into(),
			"config".into(),
			"icon".into(),
			"icon.png".into()
		]));
		assert!(!is_allowed_tile_http_path(&[
			"widget_abc".into(),
			"config".into(),
			"values.json".into()
		]));
		assert!(!is_allowed_tile_http_path(&[
			"widget_abc".into(),
			"config".into(),
			"meta.json".into()
		]));
		assert!(!is_allowed_tile_http_path(&[
			"../config".into(),
			"core".into(),
			"index.html".into()
		]));
	}
}
