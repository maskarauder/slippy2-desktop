import { ProxyType } from 'pluralmind';
import type { Member, MessageFragment, System } from 'pluralmind';
import * as pluralmind from 'pluralmind';

import Random from '@/helpers/random';
import { randomMockUser } from '../mock';
import { MOCK_PRONOUNS } from './pronouns';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
const MAX_PENDING_FETCHES = 64;
const FETCH_TIMEOUT_MS = 5000;
const TWITCH_USER_ID = /^\d{1,32}$/;

const systemCache = new Map<
	string,
	{ system: System | null; expiresAt: number }
>();
const pendingFetches = new Map<string, Promise<System | null>>();

export const MOCK_PROXY_PREFIX = 'm: ';

async function fetchBoundedSystem(userId: string): Promise<System | null> {
	const now = Date.now();
	const cached = systemCache.get(userId);
	if (cached && cached.expiresAt > now) {
		// Refresh LRU position.
		systemCache.delete(userId);
		systemCache.set(userId, cached);
		return cached.system;
	}
	if (cached) systemCache.delete(userId);

	const inFlight = pendingFetches.get(userId);
	if (inFlight) return inFlight;
	if (pendingFetches.size >= MAX_PENDING_FETCHES) return cached?.system ?? null;

	let task!: Promise<System | null>;
	task = (async () => {
		try {
			const response = await fetch(
				`https://pluralmind.chat/api/v2/system/${encodeURIComponent(userId)}`,
				{
					credentials: 'omit',
					signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				},
			);
			let system: System | null;
			if (response.ok) {
				system = (await response.json()) as System;
			} else if (response.status === 404) {
				system = null;
			} else {
				return cached?.system ?? null;
			}
			const expiresAt = Date.now() + CACHE_TTL_MS;
			systemCache.delete(userId);
			systemCache.set(userId, { system, expiresAt });
			while (systemCache.size > MAX_CACHE_ENTRIES) {
				const oldest = systemCache.keys().next().value;
				if (oldest !== undefined) systemCache.delete(oldest);
				else break;
			}
			return system;
		} catch {
			return cached?.system ?? null;
		} finally {
			if (pendingFetches.get(userId) === task) {
				pendingFetches.delete(userId);
			}
		}
	})();
	pendingFetches.set(userId, task);
	return task;
}

export async function getSystemProxiedMessage(
	platform: 'twitch',
	userId: string,
	message: string | MessageFragment[],
) {
	if (platform !== 'twitch' || !message) return null;

	try {
		let system: System | null;
		if (userId.startsWith('mock_')) {
			system = createMockSystem();
		} else {
			if (!TWITCH_USER_ID.test(userId)) return null;
			system = await fetchBoundedSystem(userId);
		}
		if (!system) return null;
		return pluralmind.getProxiedMessage(system, message) ?? null;
	} catch (e) {
		console.error('Pluralmind error:', e);
		return null;
	}
}

function createMockSystem(): System {
	const member: Member = {
		id: Random.integer(1, 1000),
		name: randomMockUser('Member'),
		proxies: [{ text: MOCK_PROXY_PREFIX, type: ProxyType.Prefix }],
		case_sensitive: false,
		require_space: false,
		color: Random.boolean() ? Random.hexCode() : null,
		pronouns: Random.boolean() ? Random.item(MOCK_PRONOUNS).join('/') : null,
	};

	return {
		id: Random.integer(1, 1000),
		color: null,
		pronouns: null,
		autoproxy_member_id: null,
		members: [member],
	};
}
