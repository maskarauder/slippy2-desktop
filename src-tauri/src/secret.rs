use crate::SecretEntries;
use std::sync::Arc;

static KEYRING_SERVICE_NAME: &str = "slime2.stream";
const MAX_KEY_BYTES: usize = 256;
const MAX_CACHED_ENTRIES: usize = 256;

fn validate_key(key: &str) -> Result<(), String> {
	if key.is_empty()
		|| key.len() > MAX_KEY_BYTES
		|| key.bytes().any(|b| b < 0x20 || b == 0x7f)
	{
		return Err("Invalid credential key.".into());
	}
	Ok(())
}

pub fn sanitize_keyring_error(error: &keyring::Error) -> &'static str {
	match error {
		keyring::Error::NoEntry => "credential not found",
		keyring::Error::Ambiguous(_) => "ambiguous credential entry",
		keyring::Error::TooLong(_, _) => "credential field too long",
		keyring::Error::Invalid(_, _) => "invalid credential field",
		keyring::Error::NoStorageAccess(_) => "credential store access denied",
		keyring::Error::PlatformFailure(_) => "credential store platform error",
		keyring::Error::BadEncoding(_) => "invalid credential encoding",
		_ => "credential store error",
	}
}

pub fn get_secret(entries: &SecretEntries, key: &str) -> Result<String, String> {
	let entry = get_entry(entries, key)?;
	entry
		.get_password()
		.map_err(|error| sanitize_keyring_error(&error).to_string())
}

pub fn set_secret(
	entries: &SecretEntries,
	key: &str,
	value: &str,
) -> Result<(), String> {
	let entry = get_entry(entries, key)?;
	entry
		.set_password(value)
		.map_err(|error| sanitize_keyring_error(&error).to_string())
}

pub fn delete_secret(entries: &SecretEntries, key: &str) -> Result<(), String> {
	validate_key(key)?;
	let entry = {
		let mut guard = entries
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		guard.remove(key)
	};
	let entry = match entry {
		Some(existing) => existing,
		None => Arc::new(
			keyring::Entry::new(KEYRING_SERVICE_NAME, key)
				.map_err(|error| sanitize_keyring_error(&error).to_string())?,
		),
	};
	entry
		.delete_credential()
		.map_err(|error| sanitize_keyring_error(&error).to_string())
}

pub fn get_entry(
	entries: &SecretEntries,
	key: &str,
) -> Result<Arc<keyring::Entry>, String> {
	validate_key(key)?;
	{
		let guard = entries
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		if let Some(existing) = guard.get(key) {
			return Ok(existing.clone());
		}
	}
	let created = Arc::new(
		keyring::Entry::new(KEYRING_SERVICE_NAME, key)
			.map_err(|error| sanitize_keyring_error(&error).to_string())?,
	);
	let mut guard = entries
		.lock()
		.unwrap_or_else(|poisoned| poisoned.into_inner());
	if let Some(existing) = guard.get(key) {
		return Ok(existing.clone());
	}
	if guard.len() >= MAX_CACHED_ENTRIES {
		if let Some(evict_key) = guard.keys().next().cloned() {
			guard.remove(&evict_key);
		}
	}
	guard.insert(key.to_string(), created.clone());
	Ok(created)
}
