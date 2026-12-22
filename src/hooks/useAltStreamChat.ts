import useAccounts from '@/contexts/accounts/useAccounts';
import { useAccountsDispatch } from '@/contexts/accounts/useAccountsDispatch';
import useWidgetMetas from '@/contexts/widget_metas/useWidgetMetas';
import { relatedWidgetIds } from '@/helpers/accountRouting';
import { startAltStreamChat, stopAltStreamChat } from '@/helpers/commands';
import { beginConnection } from '@/helpers/connectionStatus';
import type { Account } from '@/helpers/json/accounts';
import {
	parseAltStreamSseMessage,
	type AltStreamEmoteEntry,
	type NormalizedAltStreamEvent,
} from '@/helpers/services/altstream/altstreamEvents';
import altstreamEmoteApi from '@/helpers/services/emotes/altstream';
import { sendAltStreamEvent } from '@/helpers/widgetMessage';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useRef, useState } from 'react';
import { useReconnectRequest } from './useReconnectRequest';

type AltStreamBackendMessage = {
	accountId: string;
	sessionId: string;
	message: string;
};

type AltStreamBackendStatus = {
	accountId: string;
	sessionId: string;
	state:
		| 'connecting'
		| 'connected'
		| 'reconnecting'
		| 'reauthorize'
		| 'error';
	code?: number;
	message?: string;
	retryAfterMs?: number;
};

export default function useAltStreamChat() {
	const accounts = useAccounts();
	const widgetMetas = useWidgetMetas();
	const { addAccount: updateAccount } = useAccountsDispatch();
	const accountsRef = useRef(accounts);
	const widgetMetasRef = useRef(widgetMetas);
	const updateAccountRef = useRef(updateAccount);
	const sessions = useRef(new Map<string, string>());
	const statuses = useRef(
		new Map<string, ReturnType<typeof beginConnection>>(),
	);
	const channelEmotes = useRef(
		new Map<string, Map<string, AltStreamEmoteEntry>>(),
	);
	const nextRetryTick = useRef(Date.now() + 300_000);
	const operations = useRef(new Map<string, Promise<void>>());
	const [listenersReady, setListenersReady] = useState(false);
	const [retryTick, setRetryTick] = useState(0);
	accountsRef.current = accounts;
	widgetMetasRef.current = widgetMetas;
	updateAccountRef.current = updateAccount;

	const reconnectRevision = useReconnectRequest(id => {
		if (accountsRef.current[id]?.service !== 'altstream') return false;
		const session = sessions.current.get(id);
		sessions.current.delete(id);
		channelEmotes.current.delete(id);
		statuses.current.get(id)?.dispose();
		statuses.current.delete(id);
		if (session)
			void enqueue(id, () => stopAltStreamChat(id, session)).catch(
				() => {},
			);
		return true;
	});

	// Serialize native mutations; a delayed stop can never cancel a newer reader.
	function enqueue(accountId: string, operation: () => Promise<void>) {
		const task = (operations.current.get(accountId) ?? Promise.resolve())
			.catch(() => {})
			.then(operation)
			.finally(() => {
				if (operations.current.get(accountId) === task)
					operations.current.delete(accountId);
			});
		operations.current.set(accountId, task);
		return task;
	}

	function refreshChannelEmotes(
		accountId: string,
		sessionId: string,
		channel: string,
	) {
		void altstreamEmoteApi
			.getChannelEmotes(channel)
			.then(emotes => {
				if (sessions.current.get(accountId) !== sessionId) return;
				const lookup = new Map<string, AltStreamEmoteEntry>();
				for (const emote of emotes) {
					lookup.set(emote.name, emote);
				}
				channelEmotes.current.set(accountId, lookup);
			})
			.catch(() => {});
	}

	useEffect(() => {
		let disposed = false;
		let unlisteners: VoidFunction[] = [];
		const appWindow = getCurrentWebviewWindow();
		const queue: {
			accountId: string;
			sessionId: string;
			event: NormalizedAltStreamEvent;
		}[] = [];
		const seen = new Set<string>();
		let processing = false;
		let lastOverflow = 0;

		async function drain() {
			if (processing) return;
			processing = true;
			try {
				while (!disposed && queue.length) {
					const { accountId, sessionId, event } = queue.shift()!;
					const account = accountsRef.current[accountId];
					if (
						!account ||
						sessions.current.get(accountId) !== sessionId
					)
						continue;
					try {
						await Promise.all(
							relatedWidgetIds(
								account,
								accountsRef.current,
								widgetMetasRef.current,
							).map(widgetId =>
								sendAltStreamEvent(
									account.id,
									widgetId,
									event.id,
									event.type,
									event.timestamp,
									event.data,
								),
							),
						);
					} catch (error) {
						console.error(
							'Unable to forward AltStream chat event:',
							error,
						);
					}
				}
			} finally {
				processing = false;
			}
		}

		function stop(accountId: string, sessionId: string) {
			sessions.current.delete(accountId);
			channelEmotes.current.delete(accountId);
			void enqueue(accountId, () =>
				stopAltStreamChat(accountId, sessionId),
			).catch(error =>
				console.error('Unable to stop AltStream chat:', error),
			);
		}

		Promise.allSettled([
			appWindow.listen<AltStreamBackendMessage>(
				'altstream-chat-message',
				event => {
					const { accountId, sessionId, message } = event.payload;
					if (
						disposed ||
						sessions.current.get(accountId) !== sessionId
					)
						return;
					const normalized = parseAltStreamSseMessage(
						message,
						channelEmotes.current.get(accountId),
					);
					if (!normalized) return;

					// Include event type in deduplication key so moderation
					// events referencing a message ID never collide with the message.
					const key = JSON.stringify([
						accountId,
						normalized.type,
						normalized.id,
					]);
					if (seen.has(key)) return;
					seen.add(key);
					while (seen.size > 2000)
						seen.delete(seen.values().next().value!);

					if (queue.length >= 256) {
						queue.shift();
						if (Date.now() - lastOverflow > 60_000) {
							lastOverflow = Date.now();
							console.warn(
								'AltStream display queue reached its limit; dropping the oldest pending message.',
							);
						}
					}
					queue.push({ accountId, sessionId, event: normalized });
					void drain();
				},
			),
			appWindow.listen<AltStreamBackendStatus>(
				'altstream-chat-status',
				event => {
					const {
						accountId,
						sessionId,
						state,
						code,
						message,
						retryAfterMs,
					} = event.payload;
					if (
						disposed ||
						sessions.current.get(accountId) !== sessionId
					)
						return;
					const account = accountsRef.current[accountId];
					if (state === 'reauthorize') {
						statuses.current.get(accountId)?.update({
							state: 'reauthorize',
							detail: message,
						});
						stop(accountId, sessionId);
						if (account && !account.reauthorize) {
							updateAccountRef.current({
								...account,
								reauthorize: true,
							});
						}
						// Preserve stored credentials even when they need user attention.
						console.error(
							`AltStream credentials need attention for ${account?.displayName ?? accountId}:`,
							message,
						);
					} else if (state === 'error') {
						statuses.current.get(accountId)?.update({
							state: 'error',
							detail: message,
							retryAt: nextRetryTick.current,
						});
						stop(accountId, sessionId);
						console.error(
							`AltStream connection stopped${code ? ` (${code})` : ''}:`,
							message,
						);
					} else if (state === 'connected') {
						statuses.current
							.get(accountId)
							?.update({ state: 'connected', transport: 'sse' });
						if (account) {
							refreshChannelEmotes(
								accountId,
								sessionId,
								account.username,
							);
						}
						console.info(
							`AltStream connected for ${account?.displayName ?? accountId}.`,
						);
					} else if (state === 'reconnecting') {
						statuses.current.get(accountId)?.update({
							state: 'reconnecting',
							transport: 'sse',
							detail: message,
							retryAt: Date.now() + (retryAfterMs ?? 5_000),
						});
						console.warn(
							`AltStream reconnecting${code ? ` (${code})` : ''}:`,
							message,
						);
					} else if (state === 'connecting') {
						statuses.current
							.get(accountId)
							?.update({ state: 'connecting', transport: 'sse' });
					}
				},
			),
		]).then(results => {
			const ready = results.flatMap(result =>
				result.status === 'fulfilled' ? [result.value] : [],
			);
			if (disposed || ready.length !== results.length) {
				ready.forEach(unlisten => unlisten());
				if (!disposed)
					console.error(
						'Unable to register all AltStream chat listeners.',
					);
				return;
			}
			unlisteners = ready;
			setListenersReady(true);
		});

		nextRetryTick.current = Date.now() + 300_000;
		const retry = setInterval(() => {
			nextRetryTick.current = Date.now() + 300_000;
			setRetryTick(value => value + 1);
		}, 300_000);

		return () => {
			disposed = true;
			clearInterval(retry);
			unlisteners.forEach(unlisten => unlisten());
			queue.length = 0;
			seen.clear();
		};
	}, []);

	useEffect(() => {
		if (!listenersReady) return;
		const needed = new Map(
			Object.values(accounts)
				.filter(account =>
					isAltStreamAccountNeeded(account, accounts, widgetMetas),
				)
				.map(account => [account.id, account]),
		);

		for (const [accountId, sessionId] of sessions.current) {
			if (needed.has(accountId)) continue;
			sessions.current.delete(accountId);
			channelEmotes.current.delete(accountId);
			void enqueue(accountId, () =>
				stopAltStreamChat(accountId, sessionId),
			).catch(error =>
				console.error('Unable to stop AltStream chat:', error),
			);
		}

		for (const [accountId, account] of needed) {
			if (sessions.current.has(accountId)) continue;
			const sessionId = crypto.randomUUID();
			statuses.current.set(accountId, beginConnection(accountId));
			sessions.current.set(accountId, sessionId);
			refreshChannelEmotes(accountId, sessionId, account.username);
			void enqueue(accountId, async () => {
				if (sessions.current.get(accountId) !== sessionId) return;
				await startAltStreamChat(
					accountId,
					account.username,
					sessionId,
				);
			}).catch(error => {
				if (sessions.current.get(accountId) !== sessionId) return;
				sessions.current.delete(accountId);
				channelEmotes.current.delete(accountId);
				console.error(
					'Unable to start AltStream chat; retrying on the next scheduled attempt:',
					error,
				);
				statuses.current.get(accountId)?.update({
					state: 'error',
					retryAt: nextRetryTick.current,
				});
			});
		}

		for (const [id, status] of statuses.current) {
			if (!needed.has(id)) {
				status.dispose();
				statuses.current.delete(id);
			}
		}
	}, [accounts, listenersReady, widgetMetas, retryTick, reconnectRevision]);

	useEffect(
		() => () => {
			for (const [accountId, sessionId] of sessions.current) {
				void enqueue(accountId, () =>
					stopAltStreamChat(accountId, sessionId),
				).catch(error =>
					console.error('Unable to stop AltStream chat:', error),
				);
			}
			sessions.current.clear();
			channelEmotes.current.clear();
			statuses.current.forEach(status => status.dispose());
			statuses.current.clear();
		},
		[],
	);
}

function isAltStreamAccountNeeded(
	account: Account,
	accounts: ReturnType<typeof useAccounts>,
	widgetMetas: ReturnType<typeof useWidgetMetas>,
) {
	return (
		!account.reauthorize &&
		account.service === 'altstream' &&
		account.type === 'read' &&
		relatedWidgetIds(account, accounts, widgetMetas).length > 0
	);
}
