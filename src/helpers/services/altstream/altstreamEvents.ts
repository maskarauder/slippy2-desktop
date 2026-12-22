import {
	ALTSTREAM_BASE_URL,
	resolveAltStreamMediaUrl,
} from './altstreamConstants';

export type AltStreamEmoteEntry = {
	id: string;
	name: string;
	rawName: string;
	srcAnimated: string;
	srcStatic: string;
};

export type AltStreamMessageFragment =
	| { type: 'text'; text: string }
	| {
			type: 'emote';
			text: string;
			emote: { id: string; name: string; url: string };
	  };

export type NormalizedAltStreamEvent = {
	id: string;
	type: string;
	timestamp: string;
	data: Record<string, unknown>;
};

const CHAT_TYPES = new Set(['message', 'reply', 'highlight']);
const COMMUNITY_TYPES = new Set([
	'redemption',
	'follow',
	'tip',
	'subscription',
	'shop',
	'raid_received',
	'raid_started',
	'raid_cancelled',
	'shoutout',
	'pin',
	'unpin',
	'system_message',
	'stream_state',
	'shared_chat_state',
]);
const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const EMOTE_SHORTCODE = /:([A-Za-z0-9_-]{1,64}):/g;

export function parseAltStreamSseMessage(
	rawMessage: string,
	channelEmotes?: ReadonlyMap<string, AltStreamEmoteEntry>,
): NormalizedAltStreamEvent | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawMessage);
	} catch (error) {
		console.error('AltStream returned invalid JSON:', error);
		return null;
	}
	return normalizeAltStreamEvent(parsed, channelEmotes);
}

export function normalizeAltStreamEvent(
	raw: unknown,
	channelEmotes?: ReadonlyMap<string, AltStreamEmoteEntry>,
): NormalizedAltStreamEvent | null {
	if (!isRecord(raw) || typeof raw.type !== 'string') return null;
	const type = raw.type.trim();
	if (!type) return null;

	const timestamp = normalizeTimestamp(raw.sentAt ?? raw.timestamp);
	const sourceChannel = firstString(raw, ['sourceChannel', 'channel']) ?? null;

	if (type === 'delete') {
		const message = isRecord(raw.message) ? raw.message : {};
		const targetId =
			firstString(raw, ['targetId', 'messageId']) ??
			firstString(message, ['id']);
		if (!targetId) return null;
		const eventId = firstString(raw, ['id']) ?? `delete_${targetId}`;
		return {
			id: eventId,
			type: 'delete',
			timestamp,
			data: {
				message_id: targetId,
				target_id: targetId,
				source_channel: sourceChannel,
			},
		};
	}

	if (type === 'clear') {
		const eventId = firstString(raw, ['id']) ?? `clear_${timestamp}`;
		return {
			id: eventId,
			type: 'clear',
			timestamp,
			data: {
				source_channel: sourceChannel,
			},
		};
	}

	if (CHAT_TYPES.has(type)) {
		return normalizeChatMessage(raw, type, timestamp, channelEmotes);
	}

	if (COMMUNITY_TYPES.has(type)) {
		return normalizeCommunityEvent(raw, type, timestamp);
	}

	return null;
}

function normalizeChatMessage(
	raw: Record<string, unknown>,
	type: string,
	timestamp: string,
	channelEmotes?: ReadonlyMap<string, AltStreamEmoteEntry>,
): NormalizedAltStreamEvent | null {
	const author = normalizeAuthor(raw.author);
	if (!author) return null;

	const messageObj = isRecord(raw.message) ? raw.message : {};
	const rawText =
		typeof messageObj.text === 'string'
			? messageObj.text
			: typeof raw.text === 'string'
				? raw.text
				: '';
	const sticker = normalizeSticker(messageObj.sticker);

	if (!rawText && !sticker) return null;

	const messageId =
		firstString(messageObj, ['id']) ??
		firstString(raw, ['id']) ??
		crypto.randomUUID();
	const displayText = rawText || (sticker ? `:${sticker.name}:` : '');
	const fragments = buildAltStreamFragments(rawText, sticker, channelEmotes);
	const isFirstMessage = Boolean(raw.isFirstMessage);
	const reply = normalizeReply(raw.reply);
	const redemption = normalizeRedemption(raw.redemption ?? raw.reward);
	const badges = author.user_channel_badge_image
		? [
				{
					set_id: 'altstream_channel_supporter',
					id: String(author.channel_supporter_tier ?? 1),
					info: '',
					image_url: author.user_channel_badge_image,
				},
			]
		: [];

	const messageType =
		type === 'highlight'
			? 'highlight'
			: isFirstMessage && type === 'message'
				? 'user_intro'
				: type === 'reply'
					? 'reply'
					: 'chat';

	return {
		id: messageId,
		type,
		timestamp,
		data: {
			message: {
				text: displayText,
				fragments,
			},
			chatter_user_name: author.display_name,
			chatter_user_login: author.username,
			chatter_user_id: author.id,
			message_id: messageId,
			color: author.color,
			badges,
			altstream_badges: author.badges,
			roles: author.roles,
			pronouns: author.pronouns,
			avatar_url: author.avatar_url,
			channel_supporter_tier: author.channel_supporter_tier,
			user_channel_badge_image: author.user_channel_badge_image,
			is_first_message: isFirstMessage,
			source: firstString(raw, ['source']) ?? 'local',
			source_channel:
				firstString(raw, ['sourceChannel', 'channel']) ?? null,
			message_type: messageType,
			...(sticker ? { sticker } : {}),
			...(reply ? { reply } : {}),
			...(redemption ? { redemption } : {}),
		},
	};
}

function normalizeCommunityEvent(
	raw: Record<string, unknown>,
	type: string,
	timestamp: string,
): NormalizedAltStreamEvent {
	const eventId =
		firstString(raw, ['id']) ??
		`${type}_${timestamp}_${crypto.randomUUID()}`;
	const author = normalizeAuthor(raw.author);
	const followedBy = normalizeAuthor(raw.followedBy);
	const redemption = normalizeRedemption(raw.redemption);
	const raid = normalizeRaid(raw.raid);
	const shoutout = normalizeShoutout(raw.shoutout);
	const kofi = normalizeSupportPayload(raw.kofi);
	const bmac = normalizeSupportPayload(raw.bmac);
	const messageObj = isRecord(raw.message) ? raw.message : null;
	const text =
		(messageObj && typeof messageObj.text === 'string'
			? messageObj.text
			: null) ??
		(typeof raw.text === 'string' ? raw.text : null);
	const actor = author ?? followedBy ?? redemption?.from ?? raid?.from ?? null;

	const data: Record<string, unknown> = {
		source: firstString(raw, ['source']) ?? 'local',
		source_channel: firstString(raw, ['sourceChannel', 'channel']) ?? null,
		...(actor
			? {
					chatter_user_id: actor.id,
					chatter_user_login: actor.username,
					chatter_user_name: actor.display_name,
					color: actor.color,
					pronouns: actor.pronouns,
					avatar_url: actor.avatar_url,
					roles: actor.roles,
					altstream_badges: actor.badges,
				}
			: {}),
		...(followedBy ? { followed_by: followedBy } : {}),
		...(redemption ? { redemption } : {}),
		...(raid ? { raid } : {}),
		...(shoutout ? { shoutout } : {}),
		...(kofi ? { kofi } : {}),
		...(bmac ? { bmac } : {}),
		...(text !== null
			? {
					message: {
						id: firstString(messageObj ?? {}, ['id']) ?? eventId,
						text,
						fragments: [{ type: 'text', text }],
					},
				}
			: {}),
		...(typeof raw.isLive === 'boolean' ? { is_live: raw.isLive } : {}),
		...(isRecord(raw.stream) ? { stream: raw.stream } : {}),
		...(isRecord(raw.sharedChat) ? { shared_chat: raw.sharedChat } : {}),
	};

	return {
		id: eventId,
		type,
		timestamp,
		data,
	};
}

export function buildAltStreamFragments(
	text: string,
	sticker: { name: string; url: string } | null,
	channelEmotes?: ReadonlyMap<string, AltStreamEmoteEntry>,
): AltStreamMessageFragment[] {
	const fragments: AltStreamMessageFragment[] = [];

	if (text) {
		if (!channelEmotes || channelEmotes.size === 0) {
			fragments.push({ type: 'text', text });
		} else {
			let lowerLookup: Map<string, AltStreamEmoteEntry> | undefined;
			let cursor = 0;
			EMOTE_SHORTCODE.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = EMOTE_SHORTCODE.exec(text)) !== null) {
				const token = match[0];
				let emote = channelEmotes.get(token);
				if (!emote) {
					if (!lowerLookup) {
						lowerLookup = new Map();
						for (const [key, entry] of channelEmotes) {
							lowerLookup.set(key.toLowerCase(), entry);
						}
					}
					emote = lowerLookup.get(token.toLowerCase());
				}
				if (!emote) continue;

				if (match.index > cursor) {
					fragments.push({
						type: 'text',
						text: text.slice(cursor, match.index),
					});
				}
				fragments.push({
					type: 'emote',
					text: token,
					emote: {
						id: emote.id,
						name: emote.rawName,
						url: emote.srcAnimated,
					},
				});
				cursor = match.index + token.length;
			}
			if (cursor < text.length) {
				fragments.push({
					type: 'text',
					text: text.slice(cursor),
				});
			}
		}
	}

	if (sticker) {
		if (fragments.length > 0) {
			fragments.push({ type: 'text', text: ' ' });
		}
		fragments.push({
			type: 'emote',
			text: `:${sticker.name}:`,
			emote: {
				id: sticker.name,
				name: sticker.name,
				url: sticker.url,
			},
		});
	}

	return fragments.length > 0 ? fragments : [{ type: 'text', text: '' }];
}

function normalizeAuthor(raw: unknown) {
	if (!isRecord(raw)) return null;
	const username = firstString(raw, ['channelName', 'username', 'displayName']);
	const displayName = firstString(raw, [
		'displayName',
		'channelName',
		'username',
	]);
	const id = firstString(raw, ['id']) ?? username;
	if (!id || !username || !displayName) return null;

	const rawRoles = isRecord(raw.roles) ? raw.roles : {};
	const rawColor = typeof raw.color === 'string' ? raw.color.trim() : '';
	const color = HEX_COLOR.test(rawColor) ? rawColor : null;
	const pronouns =
		typeof raw.pronouns === 'string' && raw.pronouns.trim()
			? raw.pronouns.trim().slice(0, 64)
			: null;
	const badges = Array.isArray(raw.badges)
		? raw.badges
				.filter((entry): entry is string => typeof entry === 'string')
				.slice(0, 32)
		: [];
	const tier =
		typeof raw.channelSupporterTier === 'number' &&
		Number.isFinite(raw.channelSupporterTier)
			? Math.floor(raw.channelSupporterTier)
			: null;

	return {
		id,
		username: username.toLowerCase(),
		display_name: displayName,
		color,
		pronouns,
		avatar_url: resolveAltStreamMediaUrl(raw.image, ALTSTREAM_BASE_URL),
		channel_supporter_tier: tier,
		user_channel_badge_image: resolveAltStreamMediaUrl(
			raw.userChannelBadgeImage,
			ALTSTREAM_BASE_URL,
		),
		roles: {
			broadcaster: Boolean(rawRoles.broadcaster),
			moderator: Boolean(rawRoles.moderator),
			channelSubscriber: Boolean(rawRoles.channelSubscriber),
			altstreamSubscriber: Boolean(rawRoles.altstreamSubscriber),
			follower: Boolean(rawRoles.follower),
			isBot: Boolean(rawRoles.isBot),
		},
		badges,
	};
}

function normalizeSticker(raw: unknown): { name: string; url: string } | null {
	if (!isRecord(raw)) return null;
	const url = resolveAltStreamMediaUrl(raw.url, ALTSTREAM_BASE_URL);
	if (!url) return null;
	const name = (firstString(raw, ['name']) ?? 'sticker').slice(0, 100);
	return { name, url };
}

function normalizeReply(raw: unknown) {
	if (!isRecord(raw)) return null;
	const messageId = firstString(raw, ['messageId']);
	if (!messageId) return null;
	return {
		message_id: messageId,
		author_display_name:
			firstString(raw, ['messageAuthorDisplayName']) ?? '',
		author_username:
			firstString(raw, ['messageAuthorChannelName'])?.toLowerCase() ?? '',
	};
}

function normalizeRedemption(raw: unknown) {
	if (!isRecord(raw)) return null;
	const rewardName = firstString(raw, ['rewardName', 'name']);
	const id = firstString(raw, ['id']);
	const rewardId = firstString(raw, ['rewardId']);
	if (!rewardName && !id && !rewardId) return null;
	const cost = Number(raw.cost);
	return {
		id: id ?? '',
		reward_id: rewardId ?? '',
		reward_name: (rewardName ?? '').slice(0, 120),
		cost: Number.isFinite(cost) ? Math.max(0, Math.floor(cost)) : 0,
		points_name: firstString(raw, ['pointsName']) ?? 'Points',
		user_input: typeof raw.userInput === 'string' ? raw.userInput : null,
		from: normalizeAuthor(raw.from),
	};
}

function normalizeRaid(raw: unknown) {
	if (!isRecord(raw)) return null;
	const viewers = Number(raw.viewers ?? 0);
	const countdown =
		raw.countdownSeconds !== undefined && raw.countdownSeconds !== null
			? Number(raw.countdownSeconds)
			: null;
	return {
		from: normalizeAuthor(raw.from),
		to: normalizeAuthor(raw.to),
		viewers: Number.isFinite(viewers)
			? Math.max(0, Math.floor(viewers))
			: 0,
		countdown_seconds:
			countdown !== null && Number.isFinite(countdown)
				? Math.max(0, Math.floor(countdown))
				: null,
		start_time:
			raw.startTime !== undefined && raw.startTime !== null
				? normalizeTimestamp(raw.startTime)
				: null,
	};
}

function normalizeShoutout(raw: unknown) {
	if (!isRecord(raw)) return null;
	const target = normalizeAuthor(raw.target);
	if (!target) return null;
	return {
		target,
		target_bio: typeof raw.targetBio === 'string' ? raw.targetBio : null,
		last_played_game:
			typeof raw.lastPlayedGame === 'string' ? raw.lastPlayedGame : null,
		last_played_cover_url: resolveAltStreamMediaUrl(
			raw.lastPlayedCoverUrl,
			ALTSTREAM_BASE_URL,
		),
	};
}

function normalizeSupportPayload(raw: unknown) {
	if (!isRecord(raw)) return null;
	return {
		from: firstString(raw, ['from']) ?? '',
		amount: firstString(raw, ['amount']) ?? '',
		currency_code: firstString(raw, ['currencyCode', 'currency']) ?? '',
		message: typeof raw.message === 'string' ? raw.message : null,
		tier_name: typeof raw.tierName === 'string' ? raw.tierName : null,
		is_first_subscription_payment:
			typeof raw.isFirstSubscriptionPayment === 'boolean'
				? raw.isFirstSubscriptionPayment
				: null,
		items: raw.items ?? null,
	};
}

function normalizeTimestamp(value: unknown): string {
	if (typeof value === 'number' || typeof value === 'string') {
		const numeric = Number(value);
		if (Number.isFinite(numeric) && numeric > 0) {
			const ms =
				numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
			return new Date(ms).toISOString();
		}
		const date = new Date(value);
		if (!Number.isNaN(date.valueOf())) return date.toISOString();
	}
	return new Date().toISOString();
}

function firstString(
	record: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
		if (typeof value === 'number' && Number.isSafeInteger(value)) {
			return String(value);
		}
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
