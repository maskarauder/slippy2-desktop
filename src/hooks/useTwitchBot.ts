import { useBotsLogDispatch } from '@/contexts/bot_logs/useBotLogsDispatch';
import { useSettings } from '@/contexts/settings/useSettings';
import useWidgetMetas from '@/contexts/widget_metas/useWidgetMetas';
import { cacheBust, createTilesUrl } from '@/helpers/serverUrl';
import logZodError from '@/helpers/zodError';
import { useEffect, useRef } from 'react';
import { z, type JSONType } from 'zod/mini';

const BOT_RATE_BURST = 400;
const BOT_RATE_PER_SEC = 100;
const BOT_MAX_LOG_ITEMS = 20;
const BOT_MAX_PAYLOAD_BYTES = 512 * 1024;

type BotEntry = {
	worker: Worker;
	blobUrl: string;
	tokens: number;
	lastRefill: number;
};

function consumeBotRateToken(entry: BotEntry): boolean {
	const now = Date.now();
	const elapsed = Math.max(0, (now - entry.lastRefill) / 1000);
	entry.tokens = Math.min(
		BOT_RATE_BURST,
		entry.tokens + elapsed * BOT_RATE_PER_SEC,
	);
	entry.lastRefill = now;
	if (entry.tokens < 1) return false;
	entry.tokens -= 1;
	return true;
}

function payloadWithinLimit(data: unknown): boolean {
	try {
		return JSON.stringify(data).length <= BOT_MAX_PAYLOAD_BYTES;
	} catch {
		return false;
	}
}

export default function useTwitchBot() {
	const { addBotLog } = useBotsLogDispatch();
	const widgetMetas = useWidgetMetas();
	const { settings } = useSettings();
	const twitchBots = useRef(new Map<string, BotEntry>());

	function disconnectBot(widgetId: string) {
		const entry = twitchBots.current.get(widgetId);
		if (!entry) return;
		entry.worker.terminate();
		URL.revokeObjectURL(entry.blobUrl);
		twitchBots.current.delete(widgetId);
	}

	function connectBot(widgetId: string, reconnect: boolean = false) {
		if (twitchBots.current.has(widgetId)) {
			if (reconnect) {
				disconnectBot(widgetId);
			} else {
				return;
			}
		}
		// timestamp for cache busting
		const botScriptUrl = createTilesUrl(widgetId, cacheBust('core/bot.js'));

		// blob is necessary to deal with CORS
		// https://gist.github.com/sterlingwes/077b685c22ad6bdc04464db454b5f9f9
		const blob = new Blob([`importScripts(${JSON.stringify(botScriptUrl)})`]);
		const blobUrl = URL.createObjectURL(blob);
		const bot = new Worker(blobUrl);
		const entry: BotEntry = {
			worker: bot,
			blobUrl,
			tokens: BOT_RATE_BURST,
			lastRefill: Date.now(),
		};

		bot.onmessage = async (
			event: MessageEvent<{ type: string; data: Record<string, unknown> }>,
		) => {
			// return if event is formatted incorrectly
			if (!event.data || !event.data.type || !event.data.data) return;
			if (!consumeBotRateToken(entry)) return;
			if (!payloadWithinLimit(event.data.data)) {
				addBotLog(
					widgetId,
					['[slime2:bot]', 'Dropped oversized bot message.'],
					'warn',
				);
				return;
			}

			const { type, data } = event.data;
			try {
				switch (type) {
					case 'slime2:log': {
						const { data: logData, level } = LogData.parse(data);
						addBotLog(
							widgetId,
							logData.slice(0, BOT_MAX_LOG_ITEMS),
							level,
						);

						break;
					}
					case 'slime2:request': {
						dispatchEvent(
							new CustomEvent('bot-request', {
								detail: { ...data, widget_id: widgetId },
							}),
						);
						break;
					}
				}
			} catch (error) {
				const formattedError = logZodError(error, data);
				addBotLog(widgetId, [`[${type}]`, formattedError], 'error');
			}
		};

		bot.onerror = event => {
			addBotLog(
				widgetId,
				[`[Line: ${event.lineno}, Column: ${event.colno}]`, event.message],
				'error',
			);
		};

		// timestamp for cache breaking
		twitchBots.current.set(widgetId, entry);

		dispatchEvent(
			new CustomEvent('bot-registration', { detail: { widgetId } }),
		);
	}

	// terminate all workers on unmount
	useEffect(() => {
		const bots = twitchBots.current;
		return () => {
			for (const entry of bots.values()) {
				entry.worker.terminate();
				URL.revokeObjectURL(entry.blobUrl);
			}
			bots.clear();
		};
	}, []);

	// bot connection hook
	useEffect(() => {
		const activeBotIds = new Set<string>();
		Object.entries(widgetMetas).forEach(([widgetId, widgetMeta]) => {
			if (widgetMeta.type.includes('bot')) {
				activeBotIds.add(widgetId);
				connectBot(widgetId);
			}
		});
		for (const existingId of [...twitchBots.current.keys()]) {
			if (!activeBotIds.has(existingId)) {
				disconnectBot(existingId);
			}
		}

		// disconnect and reconnect bot on core change
		function widgetCoreChangeListener(
			event: CustomEventInit<{ widgetId: string }>,
		) {
			if (!event.detail?.widgetId) return;
			const { widgetId } = event.detail;
			if (widgetMetas[widgetId] && widgetMetas[widgetId].type.includes('bot')) {
				connectBot(widgetId, true);
			} else {
				disconnectBot(widgetId);
			}
		}

		addEventListener('widget-core-change', widgetCoreChangeListener);

		return () => {
			removeEventListener('widget-core-change', widgetCoreChangeListener);
		};
	}, [widgetMetas]);

	// hook for other events
	useEffect(() => {
		const directMessageTypes = [
			'twitch-event',
			'widget-values',
			'widget-accounts',
			'widget-button-click',
			'widget-response',
			'shared-widget-storage-change',
			'emote-catalog-update',
		];

		// directly passing the above events into the bots
		function widgetMessageListener(
			event: CustomEvent<{
				widgetId: string;
				data: Record<string, JSONType>;
			}>,
		) {
			if (!event.detail) return;
			const { widgetId, data } = event.detail;
			const type =
				event.type === 'widget-response'
					? 'slime2:response'
					: `slime2:${event.type}`;
			const newData = { widget_id: widgetId, ...data };

			twitchBots.current
				.get(widgetId)
				?.worker.postMessage({ type, data: newData });

			if (settings.devMode && settings.logWidgetEvents) {
				//? this causes delays for some reason so it's being disabled for now
				// addBotLog(widgetId, [type, 'message.data.data:', newData], 'info');
			}
		}

		directMessageTypes.forEach(type => {
			addEventListener(type, widgetMessageListener as EventListener);
		});

		// disconnect bot if widget is deleted
		function widgetDeleteListener(
			event: CustomEventInit<{ widgetId: string }>,
		) {
			if (!event.detail?.widgetId) return;
			disconnectBot(event.detail.widgetId);
		}

		addEventListener('widget-delete', widgetDeleteListener);

		return () => {
			directMessageTypes.forEach(type => {
				removeEventListener(type, widgetMessageListener as EventListener);
			});

			removeEventListener('widget-delete', widgetDeleteListener);
		};
	}, [settings]);
}

const LogData = z.object({
	data: z.array(z.unknown()),
	level: z.catch(z.literal(['info', 'log', 'error', 'debug', 'warn']), 'log'),
});
