export const ALTSTREAM_BASE_URL = 'https://altstream.online';
export const ALTSTREAM_DOCS_URL = 'https://altstream.online/documentation';
export const ALTSTREAM_CHAT_READ_SCOPE = 'altstream-chat:read';
export const ALTSTREAM_CHAT_AUTH_SCOPE = 'altstream-chat:bot-token';
export const ALTSTREAM_DEFAULT_ACCOUNT_IMAGE = '/app-placeholder.svg';

export function normalizeAltStreamChannel(input: string): string {
	return input
		.trim()
		.replace(/^https?:\/\/(?:www\.)?altstream\.online\//i, '')
		.replace(/^@/, '')
		.split(/[/?#]/, 1)[0]!
		.trim()
		.toLowerCase();
}

export function resolveAltStreamMediaUrl(
	raw: unknown,
	baseUrl: string = ALTSTREAM_BASE_URL,
): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('//')) {
		return null;
	}
	try {
		const parsed = trimmed.startsWith('/')
			? new URL(trimmed, baseUrl)
			: new URL(trimmed);
		if (
			parsed.protocol !== 'https:' ||
			parsed.username ||
			parsed.password
		) {
			return null;
		}
		const resolved = parsed.toString();
		return resolved.length <= 2048 ? resolved : null;
	} catch {
		return null;
	}
}
