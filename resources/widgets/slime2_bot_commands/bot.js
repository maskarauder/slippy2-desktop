'use strict';

// Globals
// ***************************************************************************
/** @type {Map<String, [(value: any) => void, (reason?: any) => void]>} */
const RequestMap = new Map();

const EPOCH_DATE = new Date(0);
const MAX_TRACKED_MESSAGES = 2000;
const MAX_TRACKED_USERS = 1000;
const MAX_PENDING_REQUESTS = 64;
const REQUEST_TIMEOUT_MS = 30000;
let requestSequence = 0;

function addBoundedSet(set, value, maxSize) {
	if (!value) return;
	set.delete(value);
	set.add(value);
	while (set.size > maxSize) {
		const oldest = set.keys().next().value;
		if (oldest === undefined) break;
		set.delete(oldest);
	}
}

function setBoundedMap(map, key, value, maxSize) {
	if (!key) return;
	map.delete(key);
	map.set(key, value);
	while (map.size > maxSize) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

const Widget = {
	readAccount: { id: '', serviceId: '' },
	botAccount: { id: '', serviceId: '' },
	/** @type {Map<string, any>} */
	values: new Map(),

	/** @type {Set<string>} */
	messagesDeleted: new Set(),

	/** @type {Map<string, Date>} */
	usersCleared: new Map(),

	lastChatClear: EPOCH_DATE,

	/** @type {Map<string, Map<string, Date>>} */
	lastSent: new Map(),

	/** @type {Set<string>} */
	botMessageIds: new Set(),

	/** @type {Map<string, Promise<void>>} */
	replyPromises: new Map(),
};

// Listeners
// ***************************************************************************

addEventListener('message', messageListener);
function messageListener(message) {
	if (!message || !message.data || !message.data.type || !message.data.data) {
		return;
	}

	const event = message.data;

	switch (event.type) {
		case 'slime2:widget-values':
			return widgetValuesListener(event);
		case 'slime2:widget-accounts':
			return widgetAccountsListener(event);
		case 'slime2:twitch-event':
			return twitchEventListener(event);
		case 'slime2:response':
			return responseListener(event);
	}
}

function widgetValuesListener(event) {
	Widget.values = new Map(Object.entries(event.data));
	const activeCommands = new Set(Widget.values.get('commands-list') ?? []);
	for (const commandId of Widget.lastSent.keys()) {
		if (!activeCommands.has(commandId)) {
			Widget.lastSent.delete(commandId);
		}
	}
}

function widgetAccountsListener(event) {
	const accounts = event.data?.accounts ?? [];

	Widget.readAccount = accounts[0] ?? Widget.readAccount;
	Widget.botAccount = accounts[1] ?? Widget.botAccount;
}

function twitchEventListener(event) {
	const eventDate = new Date(event.data.timestamp);

	const { type, data, mock } = event.data;

	// ignore mock events
	if (mock) return;

	switch (type) {
		case 'channel.chat.message':
			return handleChatMessage(data, eventDate);

		// used to ensure that deleted messages aren't replied to
		case 'channel.chat.message_delete':
			return handleChatMessageDelete(data);
		case 'channel.chat.clear':
			return handleChatClear(eventDate);
		case 'channel.chat.clear_user_messages':
			return handleChatClearUserMessages(data, eventDate);
	}
}

// used to resolve requests that use the `sendRequest` function
function responseListener(event) {
	const { type, response, request_id } = event.data;

	const resolveReject = RequestMap.get(request_id);
	if (!resolveReject) return;

	// delete the related resolver before invoking it
	RequestMap.delete(request_id);

	const [resolve, reject] = resolveReject;
	if (response instanceof Object && 'error' in response) {
		reject(response.error);
	} else {
		resolve(response);
	}
}

// Twitch Event Handlers
// ***************************************************************************

async function handleChatMessage(data, eventDate) {
	const {
		broadcaster_user_id,
		badges,
		message_id,
		message,
		chatter_user_id,
		chatter_user_name,
		chatter_user_login,
	} = data;

	// wait for previous bot replies to be processed
	// ensures that Widget.botMessageIds is accurate
	await Promise.allSettled([...Widget.replyPromises.values()]);
	if (Widget.botMessageIds.has(message_id)) {
		// don't respond to messages that the bot had sent, to prevent bot loops
		return;
	}

	const ignoreList = Widget.values.get('ignore-list') ?? [];
	if (
		ignoreList.some(ignoreUser => {
			// user display name and username can be different, so check both
			// https://blog.twitch.tv/en/2016/08/22/localized-display-names-e00ee8d3250a/
			return [chatter_user_name, chatter_user_login].some(user => {
				return ignoreUser.toLowerCase() === user.toLowerCase();
			});
		})
	) {
		// ignore messages from users in the ignore list
		return;
	}

	/** @type {string | null | undefined} */
	let userFollowDateString = undefined;

	const commandIds = Widget.values.get('commands-list') ?? [];
	for (const commandId of commandIds) {
		/** @param {string} settingId */
		function getValue(settingId) {
			return getMultiSectionValue(commandId, settingId);
		}

		let enabled = getValue('enabled') ?? true;
		if (!enabled) {
			// ignore command if disabled
			continue;
		}

		let reply = (getValue('reply') ?? '').trim();
		if (!reply) {
			// ignore command if it has no reply
			continue;
		}

		const aliases = getValue('aliases') ?? [];
		const command = getValue('command') ?? '';
		const keywords = getValue('keywords') ?? [];
		const endIndex = findEndIndex(
			message.text,
			[command, ...aliases],
			keywords,
		);

		if (endIndex === null) {
			// message doesn't contain any command words
			continue;
		}

		let argumentError = false;
		const messageArguments = message.text
			.substring(endIndex)
			.split(/\s+/)
			.filter(word => word !== '');
		reply = reply.replace(/\{([1-9])\}/g, (_match, indexText) => {
			const messageArgument = messageArguments[Number(indexText) - 1];
			if (!messageArgument) {
				// argument specified in reply but missing in message
				argumentError = true;
				return '';
			}
			return messageArgument.startsWith('@') && messageArgument.length > 1
				? messageArgument.substring(1)
				: messageArgument;
		});

		if (argumentError) {
			continue;
		}

		const globalCooldown = getValue('global-cooldown') ?? 0;
		if (onCooldown(eventDate, commandId, 'global', globalCooldown)) {
			// global cooldown active
			continue;
		}

		const userCooldown = getValue('user-cooldown') ?? 5;
		if (onCooldown(eventDate, commandId, chatter_user_id, userCooldown)) {
			// user cooldown active
			continue;
		}

		// check allowed roles

		const allowedRoles = getValue('allowed-roles') ?? ['everyone'];

		function badgeRoleCheck(role, ...badgeSetIds) {
			return allowedRoles.includes(role) && hasBadge(badges, ...badgeSetIds);
		}

		if (
			!allowedRoles.includes('everyone') &&
			!badgeRoleCheck('broadcaster', 'broadcaster') &&
			!badgeRoleCheck('mod', 'moderator', 'lead_moderator') &&
			!badgeRoleCheck('vip', 'vip') &&
			!badgeRoleCheck('sub', 'subscriber', 'founder')
		) {
			// user did not pass badge roles

			if (!allowedRoles.includes('follower')) {
				continue;
			}

			if (userFollowDateString === undefined) {
				// cache for the other command checks
				try {
					userFollowDateString =
						await getTwitchFollowDate(chatter_user_id);
				} catch {
					userFollowDateString = null;
				}
			}

			const minFollowHours = getValue('follow-age') ?? 0;
			if (!followAgeCheck(userFollowDateString, eventDate, minFollowHours)) {
				// user did not pass follow age check
				continue;
			}
		}

		if (
			// chat cleared
			eventDate < Widget.lastChatClear ||
			// message deleted
			Widget.messagesDeleted.has(message_id) ||
			// user banned or timed out
			eventDate < (Widget.usersCleared.get(chatter_user_id) ?? EPOCH_DATE)
		) {
			// if message was already deleted by the above checks,
			// don't reply and skip processing of other commands
			return;
		}

		// all checks passed

		// set last sent map for this command if it doesn't already exist
		if (!Widget.lastSent.has(commandId)) {
			Widget.lastSent.set(commandId, new Map());
		}

		// set global and user last sent dates for cooldown checks
		const commandCooldowns = Widget.lastSent.get(commandId);
		commandCooldowns.set('global', eventDate);
		setBoundedMap(
			commandCooldowns,
			chatter_user_id,
			eventDate,
			MAX_TRACKED_USERS,
		);

		// send reply and skip processing of other commands
		sendReply(reply, message_id);
		return;
	}
}

function handleChatMessageDelete(data) {
	const { message_id } = data;
	addBoundedSet(Widget.messagesDeleted, message_id, MAX_TRACKED_MESSAGES);
}

function handleChatClear(eventDate) {
	Widget.lastChatClear = eventDate;
}

function handleChatClearUserMessages(data, eventDate) {
	const { target_user_id } = data;
	setBoundedMap(
		Widget.usersCleared,
		target_user_id,
		eventDate,
		MAX_TRACKED_USERS,
	);
}

// Requests
// ***************************************************************************

/**
 * Sends a chat message, which can include any emote that the bot has access to.
 *
 * @param {string} message
 * @param {string} [parentMessageId] - If specified, chat message is sent as a
 *   reply to that message.
 * @returns {Promise<{
 * 	message_id: string;
 * 	is_sent: boolean;
 * 	drop_reason?: { code: string; message: string };
 * }>}
 */
async function sendChatMessage(
	message,
	parentMessageId, // optional
) {
	return sendRequest('post-twitch-chat-message', {
		account_id: Widget.botAccount.id,
		broadcaster_id: Widget.readAccount.serviceId,
		message,
		reply_parent_message_id: parentMessageId,
	});
}

/**
 * Returns ISO string of follow date, or `null` if they aren't following.
 *
 * @param {string} userId
 * @returns {Promise<null | string>}
 */
async function getTwitchFollowDate(userId) {
	return sendRequest('get-twitch-follow-date', {
		account_id: Widget.readAccount.id,
		user_id: userId,
	});
}

// Helpers
// ***************************************************************************

/**
 * If the message contains the provided prefixes or keywords, returns the end
 * index of the command, otherwise returns `null`.
 *
 * @param {string} messageText
 * @param {string[]} prefixes
 * @param {string[]} keywords
 * @returns {null | number}
 */
function findEndIndex(messageText, prefixes, keywords) {
	const prefixRegexPart = stringsToRegexOr(prefixes);
	const keywordRegexPart = stringsToRegexOr(keywords);

	const regexParts = [];

	if (prefixRegexPart) {
		// ^ matches start of string, \b is word boundary
		regexParts.push(String.raw`^(${prefixRegexPart})\b`);
	}

	if (keywordRegexPart) {
		// \b is word boundary
		regexParts.push(String.raw`\b(${keywordRegexPart})\b`);
	}

	if (regexParts.length === 0) {
		// no prefixes or keywords defined
		return null;
	}

	// case insensitive regex for checking both prefixes and keywords
	const regex = new RegExp(regexParts.join('|'), 'i');
	const match = messageText.match(regex);

	if (!match) return null;
	return (match.index || 0) + match[0].length;
}

/**
 * Returns true if the given `eventDate` is within the command's cooldown.
 *
 * @param {Date} eventDate - Message Date
 * @param {string} commandId - Command reference
 * @param {string} cooldownId - `"global"` or user ID
 * @param {number} cooldownSeconds - Cooldown amount in seconds
 * @returns {boolean}
 */
function onCooldown(eventDate, commandId, cooldownId, cooldownSeconds) {
	if (cooldownSeconds === 0) {
		// no cooldown
		return false;
	}

	const lastSentDate =
		Widget.lastSent.get(commandId)?.get(cooldownId) ?? EPOCH_DATE;

	const timeSinceLastSent = eventDate.getTime() - lastSentDate.getTime();

	return timeSinceLastSent < cooldownSeconds * 1000;
}

/**
 * Returns `true` if the Badges contain at least one of the Badge Set IDs.
 *
 * @param {{
 * 	set_id: string;
 * 	id: string;
 * 	info: string;
 * }[]} badges
 * @param {...string} badgeSetIds
 * @returns {boolean}
 */
function hasBadge(badges, ...badgeSetIds) {
	return badges.some(badge => {
		return badgeSetIds.some(setId => {
			return badge.set_id === setId;
		});
	});
}

/**
 * Returns `true` if the difference between the `followDateString` and
 * `eventDate` is greater than `minFollowHours`.
 *
 * @param {string | null} followDateString - From {@link getTwitchFollowDate}
 * @param {Date} eventDate
 * @param {number} minFollowHours
 * @returns {boolean}
 */
function followAgeCheck(followDateString, eventDate, minFollowHours) {
	if (!followDateString) {
		// user is not a follower
		return false;
	}

	const followDate = new Date(followDateString);
	if (Number.isNaN(followDate.getTime())) {
		return false;
	}
	const minFollowTime = minFollowHours * 60 * 60 * 1000;
	const userFollowTime = eventDate.getTime() - followDate.getTime();

	return userFollowTime >= minFollowTime;
}

/**
 * Sends a chat message as a reply.
 *
 * @param {string} replyMessage
 * @param {string} parentMessageId
 */
function sendReply(replyMessage, parentMessageId) {
	const promiseId = `${parentMessageId}_${Date.now()}_${++requestSequence}`;

	const replyPromise = (async () => {
		try {
			const response = await sendChatMessage(replyMessage, parentMessageId);
			const botMessageId = response?.message_id;
			// save botMessageId to ensure that the bot ignores
			// messages that it had sent through this widget
			if (botMessageId) {
				addBoundedSet(
					Widget.botMessageIds,
					botMessageId,
					MAX_TRACKED_MESSAGES,
				);
			}
		} catch (error) {
			console.warn('Failed to send bot reply:', error);
		} finally {
			// promise settled, delete from external map
			Widget.replyPromises.delete(promiseId);
		}
	})();

	// add promise to external map
	Widget.replyPromises.set(promiseId, replyPromise);
}

/**
 * Gets a value from within a Multi-Section
 *
 * @param {string} subsectionId
 * @param {string} settingId
 */
function getMultiSectionValue(subsectionId, settingId) {
	return Widget.values.get(`${subsectionId}.${settingId}`);
}

/**
 * Sends a request to Slime2, resolved by `'slime2:response'` event listener
 *
 * @param {string} type - Request type
 * @param {any} payload - Request data
 */
async function sendRequest(type, payload) {
	if (RequestMap.size >= MAX_PENDING_REQUESTS) {
		throw new Error('Too many pending widget requests.');
	}
	const requestId = `${type}_${Date.now()}_${++requestSequence}`;

	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timeout);
			RequestMap.delete(requestId);
		};
		const timeout = setTimeout(() => {
			cleanup();
			reject(new Error(`Widget request timed out: ${type}`));
		}, REQUEST_TIMEOUT_MS);

		RequestMap.set(requestId, [
			value => {
				cleanup();
				resolve(value);
			},
			error => {
				cleanup();
				reject(error);
			},
		]);
		send('slime2:request', {
			request_id: requestId,
			request_type: type,
			payload,
		});
	});
}

/**
 * Sends data back to Slime2
 *
 * @param {string} type
 * @param {any} data
 */
function send(type, data) {
	postMessage({ type, data });
}

/**
 * Given a string array, joins them in a regex OR.
 *
 * The strings are trimmed, discarding empty ones, and regex escaped.
 *
 * @param {string[]} stringArray
 * @returns {string}
 */
function stringsToRegexOr(stringArray) {
	return stringArray
		.reduce((result, prefix) => {
			const trimmedPrefix = prefix.trim();
			if (trimmedPrefix !== '') {
				result.push(escapeRegExp(trimmedPrefix));
			}
			return result;
		}, [])
		.join('|');
}

/**
 * Escapes all characters that have special functionality in regex by inserting
 * a backslash before them
 *
 * Characters escaped: . * + ? ^ $ { } ( ) | [ ] \
 *
 * @param {string} string
 * @returns {string}
 */
function escapeRegExp(string) {
	return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Console Message Override
// ***************************************************************************

['log', 'debug', 'info', 'warn', 'error'].forEach(level => {
	const consoleFunction = console[level];
	console[level] = (...data) => {
		consoleFunction(...data);
		// forward to bot log
		send('slime2:log', { data, level });
	};
});
