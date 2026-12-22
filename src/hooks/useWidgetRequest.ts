import { resolveWidgetAccounts } from '@/helpers/accountRouting';
import {
	isWidgetUpdating,
	widgetUpdateGeneration,
} from '@/helpers/widgetUpdateState';
import { loadWidgetMeta } from '@/helpers/json/widgetMeta';
import useAccounts from '@/contexts/accounts/useAccounts';
import { useBotsLogDispatch } from '@/contexts/bot_logs/useBotLogsDispatch';
import altstreamEmoteApi from '@/helpers/services/emotes/altstream';
import bttvApi from '@/helpers/services/emotes/betterTTV';
import ffzApi from '@/helpers/services/emotes/frankerFaceZ';
import sevenTvApi from '@/helpers/services/emotes/sevenTV';
import { getYouTubeGlobalEmotes } from '@/helpers/services/emotes/YouTube';
import { getSystemProxiedMessage } from '@/helpers/services/pluralmind';
import { getPronouns } from '@/helpers/services/pronouns';
import { resolveWidgetPlatformUser } from '@/helpers/services/platformUserLookup';
import twitchApi from '@/helpers/services/twitch/twitchApi';
import { getTwitchFollowDate } from '@/helpers/services/twitch/twitchFollowDate';
import { capitalizeWord } from '@/helpers/string';
import { sendWidgetResponse, sendWidgetValues } from '@/helpers/widgetMessage';
import logZodError from '@/helpers/zodError';
import type { Account } from '@@/json/accounts';
import { loadWidgetSettings } from '@@/json/widgetSettings';
import {
	broadcastSharedWidgetStorageChange,
	deleteSharedWidgetStorage,
	forgetSharedWidgetStorageSubscriber,
	getSharedWidgetStorage,
	setSharedWidgetStorage,
} from '@@/json/widgetSharedStorage';
import { LEGACY_LOCAL_MEDIA_PREFIX } from '@/helpers/media';
import { flushQueuedSaves } from '@@/json/queueSaveJson';
import {
	loadWidgetValues,
	saveWidgetValues,
	WidgetValuesZ,
	type WidgetValues,
} from '@@/json/widgetValues';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useRef } from 'react';
import { z } from 'zod/mini';

const COMBINED_REQUEST_EVENT_TYPE = 'widget-request';
const MAX_POST_VALUES_KEYS = 512;
const MAX_POST_VALUES_BYTES = 256 * 1024;
const postValuesLocks = new Map<string, Promise<unknown>>();

function containsLegacyLocalMedia(value: unknown): boolean {
	if (typeof value === 'string') {
		return value.startsWith(LEGACY_LOCAL_MEDIA_PREFIX);
	}
	if (Array.isArray(value)) {
		return value.some(containsLegacyLocalMedia);
	}
	if (value && typeof value === 'object') {
		return Object.values(value).some(containsLegacyLocalMedia);
	}
	return false;
}

function serializePostValues<T>(
	widgetId: string,
	work: () => Promise<T>,
): Promise<T> {
	const prior = postValuesLocks.get(widgetId) ?? Promise.resolve();
	const next = prior.then(work, work);
	postValuesLocks.set(widgetId, next);
	return next.finally(() => {
		if (postValuesLocks.get(widgetId) === next) {
			postValuesLocks.delete(widgetId);
		}
	});
}

export default function useWidgetRequest() {
	const accounts = useAccounts();
	const { addBotLog } = useBotsLogDispatch();

	// necessary to get the updated account data within functions
	const accountsRef = useRef(accounts);

	useEffect(() => {
		accountsRef.current = accounts;
	}, [accounts]);

	function getAccount(accountId: string): Account | undefined {
		return accountsRef.current[accountId];
	}

	// take in the requests from the bots/overlays and push them into new event
	useEffect(() => {
		function botRequestListener(event: CustomEventInit<WidgetRequest>) {
			dispatchEvent(
				new CustomEvent(COMBINED_REQUEST_EVENT_TYPE, {
					detail: event.detail,
				}),
			);
		}

		addEventListener('bot-request', botRequestListener);

		let disposed = false;
		const unlistenPromise = getCurrentWebviewWindow().listen<
			z.infer<typeof WidgetRequestZ>
		>('websocket-request', event => {
			if (disposed) return;
			dispatchEvent(
				new CustomEvent(COMBINED_REQUEST_EVENT_TYPE, {
					detail: event.payload,
				}),
			);
		});

		return () => {
			disposed = true;
			removeEventListener('bot-request', botRequestListener);

			void unlistenPromise
				.then(unlisten => {
					if (unlisten) unlisten();
				})
				.catch(error => logZodError(error));
		};
	}, []);

	useEffect(() => {
		function forgetSubscriber(
			event: CustomEventInit<{ widgetId: string }>,
		) {
			if (event.detail?.widgetId)
				forgetSharedWidgetStorageSubscriber(event.detail.widgetId);
		}
		addEventListener('widget-delete', forgetSubscriber);
		addEventListener('widget-core-change', forgetSubscriber);
		return () => {
			removeEventListener('widget-delete', forgetSubscriber);
			removeEventListener('widget-core-change', forgetSubscriber);
		};
	}, []);

	useEffect(() => {
		async function requestListener(event: CustomEventInit<WidgetRequest>) {
			try {
				const request = WidgetRequestZ.parse(event.detail);
				const { widget_id, request_id, request_type } = request;
				const meta =
					'account_id' in request.payload
						? await loadWidgetMeta(widget_id)
						: undefined;

				async function respond(response: unknown) {
					return sendWidgetResponse(
						widget_id,
						request_type,
						request_id,
						response,
					);
				}

				function getValidAccount(
					accountId: string,
					condition?: {
						service: Account['service'];
						type: Account['type'];
					},
				): Account {
					const account = getAccount(accountId);

					if (!account) {
						throw new Error(
							`Slippy2 Desktop account with ID ${accountId} not found!`,
						);
					}

					if (
						condition &&
						!(
							account.type === condition.type &&
							account.service === condition.service
						)
					) {
						throw new Error(
							`Account Error: Only ${capitalizeWord(condition.type)} ${capitalizeWord(condition.service)} accounts can request [${request.request_type}]!`,
						);
					}

					if (
						!meta ||
						!resolveWidgetAccounts(
							widget_id,
							meta,
							accountsRef.current,
						).some(selected => selected?.id === accountId)
					) {
						throw new Error(
							'This account is not assigned to this widget.',
						);
					}
					return account;
				}

				switch (request.request_type) {
					case 'resolve-platform-user': {
						await respond(
							await resolveWidgetPlatformUser(
								widget_id,
								accountsRef.current,
								request.payload,
							),
						);
						break;
					}
					case 'get-shared-widget-storage': {
						const { scope, key } = request.payload;
						await respond(
							await getSharedWidgetStorage(widget_id, scope, key),
						);
						break;
					}
					case 'set-shared-widget-storage': {
						const {
							scope,
							key,
							value_json,
							mode,
							operation_id,
							expected_revision,
						} = request.payload;
						const result = await setSharedWidgetStorage(
							widget_id,
							scope,
							key,
							value_json,
							mode,
							operation_id,
							expected_revision === undefined
								? undefined
								: Number(expected_revision),
						);
						await Promise.all([
							respond(result),
							broadcastSharedWidgetStorageChange(result),
						]);
						break;
					}
					case 'delete-shared-widget-storage': {
						const { scope, key, operation_id } = request.payload;
						const result = await deleteSharedWidgetStorage(
							widget_id,
							scope,
							key,
							operation_id,
						);
						await Promise.all([
							respond(result),
							broadcastSharedWidgetStorageChange(result),
						]);
						break;
					}
					case 'get-youtube-global-emotes': {
						const { account_id } = request.payload;
						getValidAccount(account_id, {
							service: 'youtube',
							type: 'read',
						});
						respond(getYouTubeGlobalEmotes());
						break;
					}
					case 'get-altstream-emotes': {
						const { account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'altstream',
							type: 'read',
						});
						const emotes = await altstreamEmoteApi.getChannelEmotes(
							account.username,
						);
						respond(emotes);
						break;
					}
					case 'get-pronouns': {
						const { platform, user_id, username } = request.payload;
						const pronouns = await getPronouns(
							platform,
							user_id,
							username,
						);
						respond(pronouns);
						break;
					}
					case 'get-system-proxied-message': {
						const { platform, user_id, message } = request.payload;
						const spm = await getSystemProxiedMessage(
							platform,
							user_id,
							message,
						);
						respond(spm);
						break;
					}
					case 'get-twitch-follow-date': {
						const { user_id, account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'twitch',
							type: 'read',
						});

						const followDate = await getTwitchFollowDate(
							account,
							user_id,
						);

						respond(followDate);
						break;
					}
					case 'get-twitch-cheermotes': {
						const { account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'twitch',
							type: 'read',
						});

						const cheermotes = await twitchApi.getCheermotes(
							account.id,
							account.serviceId,
						);

						respond(cheermotes.data.data);
						break;
					}
					case 'get-twitch-global-badges': {
						const { account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'twitch',
							type: 'read',
						});

						const globalBadges = await twitchApi.getGlobalBadges(
							account.id,
						);

						respond(globalBadges.data.data);
						break;
					}
					case 'get-twitch-channel-chat-badges': {
						const { account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'twitch',
							type: 'read',
						});

						const channelBadges =
							await twitchApi.getChannelChatBadges(
								account.id,
								account.serviceId,
							);
						respond(channelBadges.data.data);
						break;
					}
					case 'post-twitch-chat-message': {
						const { account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: 'twitch',
							type: 'bot',
						});

						const {
							broadcaster_id,
							message,
							reply_parent_message_id,
						} = request.payload;

						if (
							!meta ||
							!resolveWidgetAccounts(
								widget_id,
								meta,
								accountsRef.current,
							).some(
								selected =>
									selected?.service === 'twitch' &&
									selected.serviceId === broadcaster_id,
							)
						)
							throw new Error(
								'The target Twitch channel is not assigned to this widget.',
							);
						const chatMessageResponse =
							await twitchApi.sendChatMessage(
								account.id,
								broadcaster_id,
								account.serviceId,
								message,
								reply_parent_message_id,
							);

						respond(chatMessageResponse.data.data[0]);
						break;
					}
					case 'get-betterttv-user': {
						const { platform, account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: platform,
							type: 'read',
						});
						const bttv = await bttvApi.getUser(
							platform,
							account.serviceId,
						);
						respond(bttv);
						break;
					}
					case 'get-frankerfacez-room': {
						const { platform, account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: platform,
							type: 'read',
						});
						const ffz = await ffzApi.getRoom(
							platform,
							account.serviceId,
						);
						respond(ffz);
						break;
					}
					case 'get-seventv-user': {
						const { platform, account_id } = request.payload;
						const account = getValidAccount(account_id, {
							service: platform,
							type: 'read',
						});
						const sevenTv = await sevenTvApi.getUser(
							platform,
							account.serviceId,
						);
						respond(sevenTv);
						break;
					}
					case 'post-slime2-log': {
						const { level, message } = request.payload;
						const formattedMessage = `[Widget ${widget_id}] ${message.slice(0, 4000)}`;

						switch (level) {
							case 'error':
								console.error(formattedMessage);
								break;
							case 'warn':
								console.warn(formattedMessage);
								break;
							default:
								console.info(formattedMessage);
						}

						respond({ success: true });
						break;
					}
					case 'post-slime2-values': {
						const sentValues = request.payload;
						if (Object.keys(sentValues).length > MAX_POST_VALUES_KEYS) {
							throw new Error('Too many widget values in one update.');
						}
						if (
							JSON.stringify(sentValues).length >
							MAX_POST_VALUES_BYTES
						) {
							throw new Error('Widget values payload is too large.');
						}
						if (containsLegacyLocalMedia(sentValues)) {
							throw new Error(
								'Legacy local media prefixes are not allowed in widget updates.',
							);
						}
						await serializePostValues(widget_id, async () => {
							const generation = widgetUpdateGeneration(widget_id);
							if (isWidgetUpdating(widget_id))
								throw new Error(
									'Widget update in progress. Retry after the widget reloads.',
								);

							await flushQueuedSaves();

							// load settings and values from json
							const [settings, values] = await Promise.all([
								loadWidgetSettings(widget_id),
								loadWidgetValues(widget_id),
							]);
							if (
								isWidgetUpdating(widget_id) ||
								widgetUpdateGeneration(widget_id) !== generation
							)
								throw new Error(
									'Widget changed while saving settings. Retry after it reloads.',
								);
							const newValues: WidgetValues = {
								...structuredClone(values),
								...structuredClone(sentValues),
							};

							// send to widget and save to json
							await Promise.all([
								sendWidgetValues(widget_id, settings, newValues),
								saveWidgetValues(widget_id, newValues),
							]);
							if (
								isWidgetUpdating(widget_id) ||
								widgetUpdateGeneration(widget_id) !== generation
							)
								throw new Error(
									'Widget changed while saving settings. Retry after it reloads.',
								);

							// send to widget values provider
							dispatchEvent(
								new CustomEvent('update-values', {
									detail: { widget_id, values: newValues },
								}),
							);
						});

						respond({ success: true });
						break;
					}
					default:
						throw Error('Unhandled request type!');
				}
			} catch (error) {
				const formattedError = logZodError(error, event.detail);

				const requestType = event.detail?.request_type;
				const widgetId = event.detail?.widget_id;
				const requestId = event.detail?.request_id;

				if (widgetId) {
					addBotLog(
						widgetId,
						[`[slime2:request - ${requestType}]`, formattedError],
						'error',
					);

					if (requestType && requestId) {
						sendWidgetResponse(widgetId, requestType, requestId, {
							error: formattedError,
						});
					}
				}
			}
		}

		addEventListener(COMBINED_REQUEST_EVENT_TYPE, requestListener);

		return () => {
			removeEventListener(COMBINED_REQUEST_EVENT_TYPE, requestListener);
		};
	}, []);
}

const SafeTwitchUserIdZ = z
	.string()
	.check(z.regex(/^(\d{1,32}|mock_[A-Za-z0-9_-]{1,64})$/));
const SafeTwitchUsernameZ = z
	.string()
	.check(z.regex(/^[A-Za-z0-9_]{1,25}$/));

const FollowDateRequestZ = z.object({
	request_type: z.literal('get-twitch-follow-date'),
	payload: z.object({
		account_id: z.string(),
		user_id: SafeTwitchUserIdZ,
	}),
});

const ResolvePlatformUserRequestZ = z.object({
	request_type: z.literal('resolve-platform-user'),
	payload: z.object({
		account_id: z.string(),
		platform: z.literal(['twitch', 'youtube', 'tiktok', 'altstream']),
		username: z.string().check(z.minLength(1), z.maxLength(200)),
	}),
});

const PronounsRequestZ = z.object({
	request_type: z.literal('get-pronouns'),
	payload: z.object({
		platform: z.literal('twitch'),
		user_id: SafeTwitchUserIdZ,
		username: SafeTwitchUsernameZ,
	}),
});

const SystemProxiedMessageRequestZ = z.object({
	request_type: z.literal('get-system-proxied-message'),
	payload: z.object({
		platform: z.literal('twitch'),
		user_id: SafeTwitchUserIdZ,
		message: z.union([
			z.string().check(z.maxLength(4000)),
			z
				.array(
					z.looseObject({
						type: z.string(),
						text: z.optional(z.string()),
					}),
				)
				.check(z.maxLength(200)),
		]),
	}),
});

const ThirdPartyPlatformRequestZ = z.object({
	request_type: z.literal(['get-betterttv-user', 'get-frankerfacez-room']),
	payload: z.object({
		account_id: z.string(),
		platform: z.literal(['twitch', 'youtube']),
	}),
});

const SevenTvRequestZ = z.object({
	request_type: z.literal('get-seventv-user'),
	payload: z.object({
		account_id: z.string(),
		platform: z.literal(['twitch', 'youtube']),
	}),
});

const YouTubeGlobalEmotesRequestZ = z.object({
	request_type: z.literal('get-youtube-global-emotes'),
	payload: z.object({
		account_id: z.string(),
	}),
});

const AltStreamEmotesRequestZ = z.object({
	request_type: z.literal('get-altstream-emotes'),
	payload: z.object({
		account_id: z.string(),
	}),
});

const SharedWidgetStorageScopeZ = z.literal(['persistent', 'session']);

const GetSharedWidgetStorageRequestZ = z.object({
	request_type: z.literal('get-shared-widget-storage'),
	payload: z.object({
		scope: SharedWidgetStorageScopeZ,
		key: z.string(),
	}),
});

const SetSharedWidgetStorageRequestZ = z.object({
	request_type: z.literal('set-shared-widget-storage'),
	payload: z.object({
		scope: SharedWidgetStorageScopeZ,
		key: z.string(),
		value_json: z.string(),
		mode: z.literal(['set', 'set-if-absent', 'compare-and-set']),
		operation_id: z.optional(z.string()),
		expected_revision: z.optional(
			z.string().check(z.regex(/^(0|[1-9]\d{0,15})$/)),
		),
	}),
});

const DeleteSharedWidgetStorageRequestZ = z.object({
	request_type: z.literal('delete-shared-widget-storage'),
	payload: z.object({
		scope: SharedWidgetStorageScopeZ,
		key: z.string(),
		operation_id: z.optional(z.string()),
	}),
});

const AccountRequestZ = z.object({
	request_type: z.literal([
		'get-twitch-cheermotes',
		'get-twitch-global-badges',
		'get-twitch-channel-chat-badges',
	]),
	payload: z.object({
		account_id: z.string(),
	}),
});

const ChatMessageRequestZ = z.object({
	request_type: z.literal('post-twitch-chat-message'),
	payload: z.object({
		account_id: z.string(),
		broadcaster_id: z.string(),
		message: z.string(),
		reply_parent_message_id: z.string(),
	}),
});

const ValuesRequestZ = z.object({
	request_type: z.literal('post-slime2-values'),
	payload: WidgetValuesZ,
});

const WidgetLogRequestZ = z.object({
	request_type: z.literal('post-slime2-log'),
	payload: z.object({
		level: z.literal(['info', 'warn', 'error']),
		message: z.string(),
	}),
});

const WidgetRequestZ = z.intersection(
	z.object({
		request_id: z.string(),
		widget_id: z.string(),
	}),
	z.discriminatedUnion('request_type', [
		ResolvePlatformUserRequestZ,
		GetSharedWidgetStorageRequestZ,
		SetSharedWidgetStorageRequestZ,
		DeleteSharedWidgetStorageRequestZ,
		YouTubeGlobalEmotesRequestZ,
		AltStreamEmotesRequestZ,
		PronounsRequestZ,
		SystemProxiedMessageRequestZ,
		FollowDateRequestZ,
		AccountRequestZ,
		ThirdPartyPlatformRequestZ,
		SevenTvRequestZ,
		ChatMessageRequestZ,
		WidgetLogRequestZ,
		ValuesRequestZ,
	]),
);

export type WidgetRequest = z.infer<typeof WidgetRequestZ>;
