import axios from 'axios';
import {
	ALTSTREAM_BASE_URL,
	normalizeAltStreamChannel,
	resolveAltStreamMediaUrl,
} from '../altstream/altstreamConstants';
import type { AltStreamEmoteEntry } from '../altstream/altstreamEvents';
import { createCachedJsonGet } from '../requestCache';

const altstreamAxios = axios.create({
	baseURL: `${ALTSTREAM_BASE_URL}/api/v1`,
});
const cachedGet = createCachedJsonGet(altstreamAxios);

type AltStreamEmotesApiResponse = {
	data?: {
		channel?: string;
		emotes?: {
			id: string | number;
			name: string;
			url: string;
			displayOrder?: number;
		}[];
	};
};

export function normalizeAltStreamEmoteCatalog(
	response: AltStreamEmotesApiResponse | null | undefined,
): AltStreamEmoteEntry[] {
	const rawList = response?.data?.emotes;
	if (!Array.isArray(rawList)) return [];

	const seen = new Set<string>();
	const emotes: AltStreamEmoteEntry[] = [];
	for (const entry of rawList) {
		if (!entry || typeof entry.name !== 'string') continue;
		const rawName = entry.name.trim();
		if (!rawName || !/^[A-Za-z0-9_-]{1,64}$/.test(rawName)) continue;
		const url = resolveAltStreamMediaUrl(entry.url, ALTSTREAM_BASE_URL);
		if (!url) continue;
		const id =
			typeof entry.id === 'string' ||
			(typeof entry.id === 'number' && Number.isSafeInteger(entry.id))
				? String(entry.id)
				: rawName;
		const name = `:${rawName}:`;
		if (seen.has(name)) continue;
		seen.add(name);
		emotes.push({
			id,
			name,
			rawName,
			srcAnimated: url,
			srcStatic: url,
		});
	}
	return emotes;
}

const altstreamEmoteApi = {
	async getChannelEmotes(channel: string): Promise<AltStreamEmoteEntry[]> {
		const normalized = normalizeAltStreamChannel(channel);
		if (!normalized || !/^[a-z0-9_-]{1,32}$/.test(normalized)) {
			return [];
		}
		try {
			const { data } = await cachedGet<AltStreamEmotesApiResponse>(
				`/channels/${normalized}/emotes`,
			);
			return normalizeAltStreamEmoteCatalog(data);
		} catch {
			return [];
		}
	},
};

export default altstreamEmoteApi;
