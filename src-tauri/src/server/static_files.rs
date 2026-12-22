use std::{
	fs, io,
	path::{Component, Path, PathBuf},
	sync::Arc,
};
use tokio::sync::Semaphore;
use warp::{Filter, Reply};

pub const MAX_CONCURRENT_HTTP: usize = 128;

#[derive(Debug)]
pub struct Forbidden;
impl warp::reject::Reject for Forbidden {}

#[derive(Debug)]
pub struct TooManyRequests;
impl warp::reject::Reject for TooManyRequests {}

fn valid_tile_segment(id: &str) -> bool {
	!id.is_empty()
		&& id.len() <= 120
		&& id
			.bytes()
			.all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub fn has_symlink_under(root: &Path, relative: &Path) -> io::Result<bool> {
	let mut current = root.to_path_buf();
	for comp in relative.components() {
		match comp {
			Component::Normal(part) => {
				current.push(part);
				match fs::symlink_metadata(&current) {
					Ok(meta) if meta.file_type().is_symlink() => return Ok(true),
					Ok(_) => {}
					Err(error) if error.kind() == io::ErrorKind::NotFound => {
						return Ok(false);
					}
					Err(error) => return Err(error),
				}
			}
			_ => {
				return Err(io::Error::new(
					io::ErrorKind::InvalidInput,
					"Invalid relative path.",
				));
			}
		}
	}
	Ok(false)
}

pub fn decode_tail_components(tail: &str) -> Result<Vec<String>, ()> {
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
	matches!(has_symlink_under(root, &relative), Ok(false))
}

pub fn is_allowed_tile_http_path(segments: &[String]) -> bool {
	if segments.len() < 2 {
		return false;
	}
	if !valid_tile_segment(&segments[0]) {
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

pub fn static_guard(
	root: PathBuf,
	tile_scoped: bool,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (tokio::sync::OwnedSemaphorePermit,), Error = warp::Rejection>
+ Clone {
	// Use path::peek() instead of path::tail() so warp::fs::dir still receives
	// the unmatched relative path after validation.
	warp::path::peek().and_then(move |peek: warp::path::Peek| {
		let root = root.clone();
		let http_slots = http_slots.clone();
		async move {
			let permit = http_slots
				.try_acquire_owned()
				.map_err(|_| warp::reject::custom(TooManyRequests))?;
			let segments = decode_tail_components(peek.as_str())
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

pub fn overlay_route(
	overlay_server_path: PathBuf,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (warp::reply::Response,), Error = warp::Rejection> + Clone
{
	warp::path("overlay")
		.and(static_guard(overlay_server_path.clone(), false, http_slots))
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
		})
}

pub fn tiles_route(
	tiles_path: PathBuf,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (warp::reply::Response,), Error = warp::Rejection> + Clone
{
	warp::path("tile")
		.and(static_guard(tiles_path.clone(), true, http_slots))
		.and(warp::fs::dir(tiles_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response())
}

pub fn preview_route(
	temp_files_path: PathBuf,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (warp::reply::Response,), Error = warp::Rejection> + Clone
{
	warp::path("preview")
		.and(static_guard(temp_files_path.clone(), false, http_slots))
		.and(warp::fs::dir(temp_files_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response())
}

pub fn media_route(
	media_files_path: PathBuf,
	http_slots: Arc<Semaphore>,
) -> impl Filter<Extract = (warp::reply::Response,), Error = warp::Rejection> + Clone
{
	warp::path("media")
		.and(static_guard(media_files_path.clone(), false, http_slots))
		.and(warp::fs::dir(media_files_path))
		.map(|_permit, reply: warp::fs::File| reply.into_response())
}

pub async fn reject_errors(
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
	use super::{
		MAX_CONCURRENT_HTTP, decode_tail_components, is_allowed_tile_http_path,
		media_route, overlay_route, preview_route, reject_errors, tiles_route,
	};
	use std::{
		collections::HashMap,
		fs,
		net::Ipv4Addr,
		sync::Arc,
		time::{SystemTime, UNIX_EPOCH},
	};
	use tokio::{
		io::{AsyncReadExt, AsyncWriteExt},
		net::{TcpListener, TcpStream},
		sync::Semaphore,
	};
	use warp::Filter;

	async fn http_get(
		port: u16,
		path: &str,
	) -> (u16, HashMap<String, String>, String) {
		let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
			.await
			.unwrap();
		let req = format!(
			"GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
		);
		stream.write_all(req.as_bytes()).await.unwrap();
		let mut raw = Vec::new();
		stream.read_to_end(&mut raw).await.unwrap();
		let text = String::from_utf8_lossy(&raw);
		let (head, body) = text.split_once("\r\n\r\n").unwrap();
		let mut lines = head.lines();
		let status = lines
			.next()
			.unwrap()
			.split_whitespace()
			.nth(1)
			.unwrap()
			.parse::<u16>()
			.unwrap();
		let mut headers = HashMap::new();
		for line in lines {
			if let Some((k, v)) = line.split_once(':') {
				headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
			}
		}
		(status, headers, body.to_string())
	}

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

	#[tokio::test]
	async fn composed_static_routes_serve_nested_assets_and_block_private_paths() {
		let unique = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.unwrap()
			.as_nanos();
		let root = std::env::temp_dir().join(format!(
			"slippy2-static-routes-test-{}-{unique}",
			std::process::id()
		));
		let overlay_dir = root.join("overlay");
		let tiles_dir = root.join("tiles");
		let preview_dir = root.join("preview");
		let media_dir = root.join("media");

		fs::create_dir_all(overlay_dir.join("assets")).unwrap();
		fs::write(overlay_dir.join("index.html"), "<!doctype html>overlay-shell")
			.unwrap();
		fs::write(
			overlay_dir.join("assets").join("index-abc.js"),
			"console.log('overlay-boot');",
		)
		.unwrap();

		fs::create_dir_all(tiles_dir.join("widget_abc/core/config")).unwrap();
		fs::create_dir_all(tiles_dir.join("widget_abc/config/icon")).unwrap();
		fs::create_dir_all(tiles_dir.join("folder_xyz/config/icon")).unwrap();
		fs::write(
			tiles_dir.join("widget_abc/core/index.html"),
			"<div id='widget'></div>",
		)
		.unwrap();
		fs::write(
			tiles_dir.join("widget_abc/core/config/meta.json"),
			r#"{"name":"Test"}"#,
		)
		.unwrap();
		fs::write(
			tiles_dir.join("widget_abc/core/script.js"),
			"window.widgetLoaded = true;",
		)
		.unwrap();
		fs::write(tiles_dir.join("widget_abc/config/icon/icon.png"), "PNGDATA")
			.unwrap();
		fs::write(
			tiles_dir.join("widget_abc/config/values.json"),
			r#"{"secret":true}"#,
		)
		.unwrap();
		fs::write(
			tiles_dir.join("widget_abc/config/meta.json"),
			r#"{"name":"PrivateTileMeta"}"#,
		)
		.unwrap();
		fs::write(
			tiles_dir.join("folder_xyz/config/icon/folder.png"),
			"FOLDERPNG",
		)
		.unwrap();

		fs::create_dir_all(&preview_dir).unwrap();
		fs::write(preview_dir.join("sample.png"), "PREVIEWPNG").unwrap();
		fs::create_dir_all(&media_dir).unwrap();
		fs::write(media_dir.join("alert.wav"), "WAVDATA").unwrap();

		let http_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_HTTP));
		let routes = overlay_route(overlay_dir, http_slots.clone())
			.or(tiles_route(tiles_dir, http_slots.clone()))
			.or(preview_route(preview_dir, http_slots.clone()))
			.or(media_route(media_dir, http_slots))
			.recover(reject_errors);

		let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
		let port = listener.local_addr().unwrap().port();
		let server = tokio::spawn(async move {
			warp::serve(routes).incoming(listener).run().await;
		});

		// Overlay shell and nested JS assets must serve their own files, not index.html.
		let (status, headers, body) =
			http_get(port, "/overlay/?widgetId=widget_abc").await;
		assert_eq!(status, 200);
		assert_eq!(body, "<!doctype html>overlay-shell");
		assert_eq!(
			headers.get("x-frame-options").map(String::as_str),
			Some("DENY")
		);
		assert_eq!(
			headers.get("content-security-policy").map(String::as_str),
			Some("frame-ancestors 'none'")
		);

		let (status, headers, body) =
			http_get(port, "/overlay/assets/index-abc.js").await;
		assert_eq!(status, 200);
		assert_eq!(body, "console.log('overlay-boot');");
		let js_content_type = headers
			.get("content-type")
			.map(String::as_str)
			.unwrap_or("");
		assert!(
			js_content_type.contains("javascript"),
			"expected JavaScript content-type, got {js_content_type:?}"
		);

		let (status, _, _) =
			http_get(port, "/overlay/assets/missing.js").await;
		assert_eq!(status, 404);

		// Public tile core assets and tile/folder icons must be served.
		for (path, expected) in [
			(
				"/tile/widget_abc/core/index.html?timestamp=1",
				"<div id='widget'></div>",
			),
			(
				"/tile/widget_abc/core/config/meta.json?timestamp=1",
				r#"{"name":"Test"}"#,
			),
			(
				"/tile/widget_abc/core/script.js?timestamp=1",
				"window.widgetLoaded = true;",
			),
			("/tile/widget_abc/config/icon/icon.png", "PNGDATA"),
			("/tile/folder_xyz/config/icon/folder.png", "FOLDERPNG"),
			("/preview/sample.png?timestamp=1", "PREVIEWPNG"),
			("/media/alert.wav", "WAVDATA"),
		] {
			let (status, _, body) = http_get(port, path).await;
			assert_eq!(status, 200, "expected 200 for {path}");
			assert_eq!(body, expected, "unexpected body for {path}");
		}

		// Private widget config files and traversal attempts must be forbidden.
		for blocked in [
			"/tile/widget_abc/config/values.json",
			"/tile/widget_abc/config/meta.json",
			"/tile/widget_abc/core/%2e%2e/config/values.json",
		] {
			let (status, _, _) = http_get(port, blocked).await;
			assert_eq!(status, 403, "expected 403 for {blocked}");
		}

		server.abort();
		let _ = fs::remove_dir_all(&root);
	}
}
