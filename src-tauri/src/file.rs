use serde::{Deserialize, Serialize};
use serde_json::Number;
use std::{
	collections::{HashMap, HashSet},
	fs::{self, File, OpenOptions},
	io::{self, Read, Write},
	path::{Component, Path, PathBuf},
	time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, path::BaseDirectory};
use zip::ZipArchive;

pub const MAX_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ZIP_FILES: usize = 20_000;
const MAX_ZIP_FILE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_COPY_FILES: usize = 20_000;
const MAX_COPY_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_COPY_DEPTH: usize = 32;

const RESERVED_WINDOWS_NAMES: &[&str] = &[
	"CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6",
	"COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
	"LPT7", "LPT8", "LPT9",
];

pub fn valid_tile_id(id: &str) -> bool {
	crate::server::access::valid_widget_id(id) && !is_reserved_windows_name(id)
}

pub fn valid_single_segment(name: &str) -> bool {
	if name.is_empty()
		|| name.len() > 240
		|| name == "."
		|| name == ".."
		|| name.contains('/')
		|| name.contains('\\')
		|| name.contains(':')
		|| is_reserved_windows_name(name)
		|| name.bytes().any(|b| b < 0x20 || b == 0x7f)
	{
		return false;
	}
	let mut comps = Path::new(name).components();
	matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
}

pub fn is_reserved_windows_name(name: &str) -> bool {
	if name.ends_with(' ') || name.ends_with('.') {
		return true;
	}
	let stem = name.split('.').next().unwrap_or("");
	RESERVED_WINDOWS_NAMES
		.iter()
		.any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

pub fn is_symlink(path: &Path) -> bool {
	fs::symlink_metadata(path)
		.map(|meta| meta.file_type().is_symlink())
		.unwrap_or(false)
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

fn normalize_lexical(path: &Path) -> io::Result<PathBuf> {
	let mut out = PathBuf::new();
	for comp in path.components() {
		match comp {
			Component::Prefix(prefix) => out.push(prefix.as_os_str()),
			Component::RootDir => out.push(comp.as_os_str()),
			Component::CurDir => {}
			Component::Normal(part) => out.push(part),
			Component::ParentDir => {
				return Err(io::Error::new(
					io::ErrorKind::PermissionDenied,
					"Path traversal is not allowed.",
				));
			}
		}
	}
	Ok(out)
}

/// Confine JSON command paths to app-owned `AppConfig/config` or `AppData/tiles`
/// trees while excluding internal security/journal files.
pub fn validate_app_json_path(
	app: &AppHandle,
	raw_path: &str,
) -> io::Result<PathBuf> {
	if raw_path.is_empty()
		|| raw_path.len() > 4096
		|| raw_path.bytes().any(|b| b < 0x20 || b == 0x7f)
	{
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"Invalid JSON file path.",
		));
	}
	let requested = normalize_lexical(Path::new(raw_path))?;
	let config_root = normalize_lexical(&config_path(app))?;
	let tiles_root = normalize_lexical(&tiles_path(app))?;

	let (root, rel) = if let Ok(rel) = requested.strip_prefix(&config_root) {
		(config_root, rel.to_path_buf())
	} else if let Ok(rel) = requested.strip_prefix(&tiles_root) {
		let first = rel
			.components()
			.next()
			.and_then(|c| match c {
				Component::Normal(part) => part.to_str(),
				_ => None,
			})
			.unwrap_or("");
		if !valid_tile_id(first) {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				"Invalid tile ID in JSON path.",
			));
		}
		(tiles_root, rel.to_path_buf())
	} else {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"JSON path is outside Slippy2 Desktop directories.",
		));
	};

	if rel.as_os_str().is_empty() {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"JSON path must refer to a file.",
		));
	}

	let mut rel_with_ext = rel.clone();
	rel_with_ext.set_extension("json");
	let rel_lower = rel_with_ext
		.to_string_lossy()
		.replace('\\', "/")
		.to_ascii_lowercase();
	if matches!(
		rel_lower.as_str(),
		"widget-access.json" | "restore-pending.json" | "transaction.json"
	) || rel_lower.ends_with("/transaction.json")
	{
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Access to internal security state file is denied.",
		));
	}

	if has_symlink_under(&root, &rel_with_ext)? {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Symlinks are not allowed in JSON paths.",
		));
	}

	Ok(root.join(rel))
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> io::Result<String> {
	let meta = fs::symlink_metadata(path)?;
	if meta.file_type().is_symlink() || !meta.is_file() {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Target must be a regular file.",
		));
	}
	if meta.len() > max_bytes {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"JSON file exceeds size limit.",
		));
	}
	let file = File::open(path)?;
	let mut buf = Vec::new();
	file.take(max_bytes + 1).read_to_end(&mut buf)?;
	if buf.len() as u64 > max_bytes {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"JSON file exceeds size limit.",
		));
	}
	String::from_utf8(buf)
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid UTF-8."))
}

// file_path must not include .json
pub fn load_json(mut file_path: PathBuf) -> io::Result<String> {
	file_path.set_extension("json");

	// if json file doesn't exist, create it
	if fs::symlink_metadata(&file_path).is_err() {
		save_json("{}", file_path.clone())?;
	}

	read_bounded_utf8(&file_path, MAX_JSON_BYTES)
}

// file_path must not include .json
// simply saves the given string as is, doesn't automatically pretty print it
pub fn save_json(json_string: &str, mut file_path: PathBuf) -> io::Result<()> {
	if json_string.len() as u64 > MAX_JSON_BYTES {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"JSON content exceeds size limit.",
		));
	}
	// create parent folder if it doesn't exist
	if let Some(parent_path) = file_path.parent() {
		if !parent_path.exists() {
			fs::create_dir_all(parent_path)?;
		}
	}

	file_path.set_extension("json");
	if is_symlink(&file_path) {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Refusing to write through a symlink.",
		));
	}

	// write json to file
	fs::write(file_path, json_string)?;

	Ok(())
}

// Write in the same directory, flush, then replace the destination. A failed
// write leaves the last complete file in place. Callers serialize by path.
pub fn save_json_atomic(
	json_string: &str,
	file_path: PathBuf,
) -> io::Result<()> {
	save_json_atomic_inner(json_string, file_path, false)
}

pub fn save_json_atomic_private(
	json_string: &str,
	file_path: PathBuf,
) -> io::Result<()> {
	save_json_atomic_inner(json_string, file_path, true)
}

fn save_json_atomic_inner(
	json_string: &str,
	mut file_path: PathBuf,
	private_mode: bool,
) -> io::Result<()> {
	if json_string.len() as u64 > MAX_JSON_BYTES {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"JSON content exceeds size limit.",
		));
	}
	file_path.set_extension("json");
	if is_symlink(&file_path) {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Refusing to replace a symlink.",
		));
	}
	if let Some(parent) = file_path.parent() {
		fs::create_dir_all(parent)?;
	}
	let temp_name = format!(
		"{}.{}.tmp",
		file_path
			.file_name()
			.and_then(|n| n.to_str())
			.unwrap_or("data.json"),
		nanoid::nanoid!(12)
	);
	let temp_path = file_path.with_file_name(temp_name);
	let result = (|| -> io::Result<()> {
		let mut options = OpenOptions::new();
		options.write(true).create_new(true);
		#[cfg(unix)]
		if private_mode {
			use std::os::unix::fs::OpenOptionsExt;
			options.mode(0o600);
		}
		#[cfg(not(unix))]
		let _ = private_mode;
		let mut file = options.open(&temp_path)?;
		file.write_all(json_string.as_bytes())?;
		file.sync_all()?;
		drop(file);
		fs::rename(&temp_path, &file_path)
	})();
	if result.is_err() {
		let _ = fs::remove_file(&temp_path);
	}
	result
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct WidgetMetaForTileMeta {
	name: String,
	version: String,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct TileMeta {
	pub name: String,
	pub icon: String,
	pub color: String,
}

#[allow(non_snake_case)]
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct TileLocation {
	pub id: String,
	pub index: Number,
	pub folderId: String,
}

pub fn load_widget_meta(core_path: PathBuf) -> io::Result<TileMeta> {
	let json_string = load_json(core_path.join("config").join("meta"))?;

	let meta = serde_json::from_str::<WidgetMetaForTileMeta>(&json_string)?;

	return Ok(TileMeta {
		name: format!("{} v{}", meta.name, meta.version),
		icon: String::from("icon/icon.png"),
		color: String::from("green"),
	});
}

pub fn create_tile_meta(
	config_path: PathBuf,
	meta: TileMeta,
) -> io::Result<()> {
	save_json(
		&serde_json::to_string_pretty(&meta)?,
		config_path.join("meta"),
	)?;

	Ok(())
}

// recursively copy files from source folder to new destination folder
pub fn copy_folder(
	source_path: PathBuf,
	destination_path: PathBuf,
) -> io::Result<()> {
	let src_canon = fs::canonicalize(&source_path)?;
	if let Ok(dst_parent) = destination_path
		.parent()
		.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Invalid destination."))
		.and_then(fs::canonicalize)
	{
		let candidate = destination_path
			.file_name()
			.map(|name| dst_parent.join(name))
			.unwrap_or(dst_parent);
		if candidate.starts_with(&src_canon) {
			return Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				"Destination folder cannot be inside source folder.",
			));
		}
	}
	let mut file_count = 0usize;
	let mut total_bytes = 0u64;
	copy_folder_inner(
		&source_path,
		&destination_path,
		0,
		&mut file_count,
		&mut total_bytes,
	)
}

fn copy_folder_inner(
	source_path: &Path,
	destination_path: &Path,
	depth: usize,
	file_count: &mut usize,
	total_bytes: &mut u64,
) -> io::Result<()> {
	if depth > MAX_COPY_DEPTH {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"Directory nesting exceeds limit.",
		));
	}
	let src_meta = fs::symlink_metadata(source_path)?;
	if src_meta.file_type().is_symlink() || !src_meta.is_dir() {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"Source must be a regular directory.",
		));
	}
	fs::create_dir_all(destination_path)?;

	for entry in fs::read_dir(source_path)? {
		let entry = entry?;
		let file_type = entry.file_type()?;
		if file_type.is_symlink() {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				"Symlinks are not allowed inside widget directories.",
			));
		}
		let entry_source_path = entry.path();
		let entry_destination_path = destination_path.join(entry.file_name());

		if file_type.is_dir() {
			copy_folder_inner(
				&entry_source_path,
				&entry_destination_path,
				depth + 1,
				file_count,
				total_bytes,
			)?;
		} else if file_type.is_file() {
			*file_count += 1;
			if *file_count > MAX_COPY_FILES {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"Too many files in directory copy.",
				));
			}
			let len = entry.metadata()?.len();
			*total_bytes = total_bytes.saturating_add(len);
			if *total_bytes > MAX_COPY_TOTAL_BYTES {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"Directory copy exceeds size limit.",
				));
			}
			fs::copy(entry_source_path, entry_destination_path)?;
		}
	}

	Ok(())
}

// copy files from zip folder to destination folder with strict archive limits
pub fn copy_zip(
	mut archive: ZipArchive<File>,
	destination_path: PathBuf,
) -> io::Result<()> {
	if archive.len() > MAX_ZIP_FILES {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"Archive contains too many entries.",
		));
	}
	fs::create_dir_all(&destination_path)?;
	let mut seen_lower: HashSet<String> = HashSet::new();
	let mut total_bytes: u64 = 0;

	for i in 0..archive.len() {
		let file = archive.by_index(i)?;

		if let Some(mode) = file.unix_mode() {
			let kind = mode & 0o170000;
			if kind == 0o120000 {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"Archive contains symlinks, which are not allowed.",
				));
			}
		}

		let raw_name = file.name().replace('\\', "/");
		if raw_name.starts_with('/') || raw_name.contains('\0') {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"Archive contains an unsafe file path.",
			));
		}

		let file_path = file.enclosed_name().ok_or_else(|| {
			io::Error::new(
				io::ErrorKind::InvalidData,
				"Archive contains a path outside the destination directory.",
			)
		})?;

		let mut normalized = PathBuf::new();
		for comp in file_path.components() {
			match comp {
				Component::Normal(part) => {
					let seg = part.to_str().ok_or_else(|| {
						io::Error::new(
							io::ErrorKind::InvalidData,
							"Archive contains non-UTF-8 paths.",
						)
					})?;
					if seg.is_empty()
						|| seg.len() > 240
						|| seg.bytes().any(|b| b < 0x20 || b == 0x7f)
						|| is_reserved_windows_name(seg)
					{
						return Err(io::Error::new(
							io::ErrorKind::InvalidData,
							"Archive contains a reserved or invalid filename.",
						));
					}
					normalized.push(seg);
				}
				_ => {
					return Err(io::Error::new(
						io::ErrorKind::InvalidData,
						"Archive contains an unsafe file path.",
					));
				}
			}
		}
		if normalized.as_os_str().is_empty() {
			continue;
		}
		let key = normalized
			.to_string_lossy()
			.replace('\\', "/")
			.to_ascii_lowercase();
		if !file.is_dir() && !seen_lower.insert(key) {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"Archive contains duplicate or case-colliding file paths.",
			));
		}

		if file.is_dir() {
			let new_folder_path = destination_path.join(&normalized);
			if !new_folder_path.exists() {
				fs::create_dir_all(new_folder_path)?;
			}
		} else {
			if file.size() > MAX_ZIP_FILE_BYTES {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"Archive file exceeds per-file size limit.",
				));
			}
			if let Some(parent_path) = normalized.parent() {
				let new_folder_path = destination_path.join(parent_path);
				if !new_folder_path.exists() {
					fs::create_dir_all(new_folder_path)?;
				}
			}

			let target = destination_path.join(&normalized);
			if is_symlink(&target) {
				return Err(io::Error::new(
					io::ErrorKind::PermissionDenied,
					"Archive target is a symlink.",
				));
			}
			let mut new_file = File::create(&target)?;
			let remaining_total =
				MAX_ZIP_TOTAL_BYTES.saturating_sub(total_bytes);
			let allowed = MAX_ZIP_FILE_BYTES.min(remaining_total);
			let mut limited = file.take(allowed.saturating_add(1));
			let written = io::copy(&mut limited, &mut new_file)?;
			if written > allowed {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"Archive exceeds maximum extracted size.",
				));
			}
			total_bytes = total_bytes.saturating_add(written);
		}
	}

	Ok(())
}

fn read_file_name(file: &Path) -> io::Result<String> {
	let Some(file_name_os_str) = file.file_name() else {
		return Err(io::Error::new(
			io::ErrorKind::Other,
			"Error reading source file name!",
		));
	};

	let Some(file_name) = file_name_os_str.to_str() else {
		return Err(io::Error::new(
			io::ErrorKind::Other,
			"Error reading source file name!",
		));
	};

	Ok(file_name.to_string())
}

pub fn copy_file_to_folder(
	source_file: &Path,
	destination_folder: PathBuf,
) -> io::Result<String> {
	fs::create_dir_all(&destination_folder)?;

	let file_name = read_file_name(source_file)?;
	fs::copy(source_file, destination_folder.join(&file_name))?;

	Ok(file_name.to_string())
}

fn safe_destination_path(
	source_file: &Path,
	destination_folder: PathBuf,
) -> io::Result<PathBuf> {
	let destination_path =
		destination_folder.join(read_file_name(source_file)?);

	if !destination_path.exists() {
		return Ok(destination_path);
	}

	let file_stem = destination_path
		.file_stem()
		.expect("File to copy has no file name!")
		.to_str()
		.expect("Failed to convert OsStr to str!");
	let extension_option = destination_path.extension().clone();

	// file already exists, attempt to append (#) to it

	// destination file already exists, append (#) to the name
	for index in 1..10 {
		let file_name = format!("{} ({})", file_stem, index);
		let mut numbered_destination_path = destination_folder.join(file_name);

		if let Some(extension) = extension_option {
			numbered_destination_path.set_extension(extension);
		}

		if !numbered_destination_path.exists() {
			log::debug!(
				"File already exists, returning numbered path {:?}",
				numbered_destination_path
			);
			// doesn't exist, safe to copy now
			return Ok(numbered_destination_path);
		}
	}

	// somehow all file name iterations of (1) - (10) exist, append timestamp
	let timestamp = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |time| time.as_secs());
	let file_name = format!("{} ({})", file_stem, timestamp);
	let mut timestamped_destination_path = destination_folder.join(file_name);

	if let Some(extension) = extension_option {
		timestamped_destination_path.set_extension(extension);
	}

	log::debug!(
		"File already exists, numbers exhausted, returning timestamped path {:?}",
		timestamped_destination_path
	);

	// if it somehow still exists, don't care, just going to overwrite
	Ok(timestamped_destination_path)
}

/** Copies a file, appending (#) if the destination file already exists */
pub fn copy_file_safe(
	source_file: &Path,
	destination_folder: PathBuf,
) -> io::Result<String> {
	fs::create_dir_all(&destination_folder)?;
	let destination_path =
		safe_destination_path(source_file, destination_folder)?;

	fs::copy(source_file, &destination_path)?;

	Ok(destination_path
		.file_name()
		.expect("Somehow destination file has no file name?")
		.to_str()
		.expect("Failed to convert OsStr to str!")
		.to_string())
}

pub fn unzip(path: &Path) -> io::Result<ZipArchive<File>> {
	// check if the path is a file
	if !path.is_file() {
		return Err(io::Error::new(
			io::ErrorKind::Other,
			"This is not a file!",
		));
	}

	// check if the path is a zip file
	if let Some(extension) = path.extension() {
		if extension != "zip" {
			return Err(io::Error::new(
				io::ErrorKind::Other,
				"This is not a .zip file!",
			));
		}
	}

	let file = fs::File::open(path)?;
	let archive = ZipArchive::new(file)?;

	Ok(archive)
}

pub fn empty_temp_folder(app: &AppHandle) -> io::Result<()> {
	let temp_folder_path = temp_files_path(app);

	if temp_folder_path.exists() {
		fs::remove_dir_all(temp_folder_path.clone())?;
		fs::create_dir(temp_folder_path)?;
	}

	Ok(())
}

// removes unknown tile folders and files from tiles directory
pub fn clean_tiles_folder(app: &AppHandle) -> io::Result<()> {
	let tile_locations_path = app
		.path()
		.resolve("config", BaseDirectory::AppConfig)
		.expect("Failed to resolve [app_data]/config!")
		.join("tile_locations");

	let tile_locations_json = load_json(tile_locations_path)?;

	let tile_locations = serde_json::from_str::<HashMap<String, TileLocation>>(
		&tile_locations_json,
	)?;

	let tiles_path = tiles_path(app);

	for entry in fs::read_dir(tiles_path)? {
		let entry = entry?;
		let file_type = entry.file_type()?;
		if file_type.is_dir() {
			if let Some(file_name) = entry.file_name().to_str() {
				if !tile_locations.contains_key(file_name) {
					fs::remove_dir_all(entry.path())?
				}
			}
		} else {
			fs::remove_file(entry.path())?
		}
	}

	Ok(())
}

pub fn generate_widget_config(
	app: &AppHandle,
	widget_id: String,
) -> io::Result<()> {
	let core_path = widget_files_core_path(app, widget_id.clone());

	// extract tile meta from widget meta
	let meta = load_widget_meta(core_path)?;

	// path to tile config folder
	let config_path = tile_config_path(app, widget_id.clone());

	// path to core icon
	let core_icon_path = widget_files_core_path(app, widget_id.clone())
		.join("config")
		.join("icon.png");

	// path to tile icon folder
	let destination_folder_path = config_path.join("icon");

	// copy icon into config/icon and get the icon file name
	let icon_file_name = match copy_file_to_folder(
		&core_icon_path,
		destination_folder_path.clone(),
	) {
		Ok(file_name) => Ok(file_name),
		Err(_error) => {
			// on error, fallback to default widget icon
			let default_icon_path =
				resource_assets_path(app).join(default_widget_image_name());

			copy_file_to_folder(&default_icon_path, destination_folder_path)
		}
	}?;

	// create meta.json for the widget tile
	create_tile_meta(
		config_path,
		TileMeta {
			icon: format!("icon/{}", icon_file_name),
			..meta
		},
	)?;

	Ok(())
}

// get path to overlay_server folder (built by src-overlay)
pub fn overlay_server_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("overlay_server", BaseDirectory::Resource)
		.expect("Failed to resolve [resource]/overlay_server!")
}

// get path to tiles folder
pub fn tiles_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("tiles", BaseDirectory::AppData)
		.expect("Failed to resolve [app_data]/tiles!")
}

// get path to a specific tile's config folder
pub fn tile_config_path(app: &AppHandle, tile_id: String) -> PathBuf {
	tiles_path(app).join(tile_id).join("config")
}

// get path to default widgets folder
pub fn default_widget_files_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("widgets", BaseDirectory::Resource)
		.expect("Failed to resolve [resource]/widgets!")
}

// get path to a specific widget's core folder
pub fn widget_files_core_path(app: &AppHandle, widget_id: String) -> PathBuf {
	tiles_path(app).join(widget_id).join("core")
}

// get path to temp folder
pub fn temp_files_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("temp", BaseDirectory::AppData)
		.expect("Failed to resolve [app_data]/temp!")
}

// get path to media folder
pub fn media_files_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("media", BaseDirectory::AppData)
		.expect("Failed to resolve [app_data]/media!")
}

pub fn resource_assets_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("assets", BaseDirectory::Resource)
		.expect("Failed to resolve [resource]/assets!")
}

pub fn config_path(app: &AppHandle) -> PathBuf {
	app.path()
		.resolve("config", BaseDirectory::AppConfig)
		.expect("Failed to resolve [app_config]/config!")
}

pub fn default_folder_image_name() -> String {
	String::from("folder.png")
}

pub fn default_widget_image_name() -> String {
	String::from("widget.png")
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::io::Write;
	use zip::{ZipWriter, write::SimpleFileOptions};

	fn temp_dir(name: &str) -> PathBuf {
		let dir = std::env::temp_dir().join(format!(
			"slime2-file-test-{name}-{}-{}",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		fs::create_dir_all(&dir).unwrap();
		dir
	}

	#[test]
	fn single_segment_and_tile_id_reject_escapes_and_device_names() {
		for bad in [
			"", ".", "..", "../a", "a/b", "a\\b", "CON", "nul.json", "COM1.txt",
			"file.", "file ", "a:stream", "a\0b",
		] {
			assert!(!valid_single_segment(bad), "segment should fail: {bad:?}");
		}
		assert!(valid_single_segment("avatar_1.png"));
		assert!(valid_tile_id("widget_abc-123"));
		assert!(!valid_tile_id("../escape"));
		assert!(!valid_tile_id("CON"));
	}

	#[test]
	fn copy_zip_rejects_traversal_reserved_names_and_case_collisions() {
		let dir = temp_dir("zip");
		for entries in [
			vec![("../escape.txt", "bad")],
			vec![("CON.txt", "bad")],
			vec![("Core/Script.js", "a"), ("core/script.js", "b")],
		] {
			let zip_path = dir.join("bad.zip");
			let out_dir = dir.join("out");
			let _ = fs::remove_dir_all(&out_dir);
			let mut writer = ZipWriter::new(File::create(&zip_path).unwrap());
			let opts = SimpleFileOptions::default();
			for (name, body) in entries {
				writer.start_file(name, opts).unwrap();
				writer.write_all(body.as_bytes()).unwrap();
			}
			writer.finish().unwrap();
			let archive = ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
			assert!(copy_zip(archive, out_dir).is_err());
		}
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn save_json_atomic_private_round_trips_without_temp_leak() {
		let dir = temp_dir("atomic");
		let target = dir.join("secret.json");
		save_json_atomic_private(r#"{"ok":true}"#, target.clone()).unwrap();
		assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"ok":true}"#);
		let entries: Vec<_> = fs::read_dir(&dir)
			.unwrap()
			.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
			.collect();
		assert_eq!(entries, vec!["secret.json".to_string()]);
		fs::remove_dir_all(&dir).unwrap();
	}
}
