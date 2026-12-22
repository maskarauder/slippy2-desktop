import useAccounts from '@/contexts/accounts/useAccounts';
import { useAccountsDispatch } from '@/contexts/accounts/useAccountsDispatch';
import useWidgetMetas from '@/contexts/widget_metas/useWidgetMetas';
import { relatedWidgetIds } from '@/helpers/accountRouting';
import twitchAuth, {
	TwitchReauthorizationError,
} from '@/helpers/services/twitch/twitchAuth';
import { startTwitchSession } from '@/helpers/services/twitch/twitchSession';
import { sendTwitchEvent } from '@/helpers/widgetMessage';
import { safeLogText } from '@/helpers/safeLog';
import { useEffect, useRef } from 'react';
import { beginConnection } from '@/helpers/connectionStatus';
import { useReconnectRequest } from './useReconnectRequest';

export default function useTwitchWebsocket() {
	const accounts = useAccounts();
	const widgetMetas = useWidgetMetas();
	const { addAccount: updateAccount } = useAccountsDispatch();
	const latest = useRef({ accounts, widgetMetas, updateAccount });
	latest.current = { accounts, widgetMetas, updateAccount };
	const sessions = useRef(new Map<string, { stop: () => void }>());
	const reconnectRevision = useReconnectRequest(id => {
		if (latest.current.accounts[id]?.service !== 'twitch') return false;
		sessions.current.get(id)?.stop();
		sessions.current.delete(id);
		return true;
	});
	function reauthorize(id: string) {
		const account = latest.current.accounts[id];
		if (account && !account.reauthorize)
			latest.current.updateAccount({ ...account, reauthorize: true });
	}
	async function notification(
		id: string,
		notificationMessage: Twitch.WebsocketMessage.Notification,
	) {
		const account = latest.current.accounts[id];
		if (!account || account.reauthorize) return;
		const related = relatedWidgetIds(
			account,
			latest.current.accounts,
			latest.current.widgetMetas,
		);
		const { subscription_type, message_timestamp: timestamp } =
			notificationMessage.metadata;
		const { event } = notificationMessage.payload;
		// EventsLogProvider loading is currently disabled; avoid overwriting
		// persisted events_log files with single-event arrays on restart.
		await Promise.all(
			related.map(widgetId =>
				sendTwitchEvent(
					account.id,
					widgetId,
					notificationMessage.metadata.message_id,
					subscription_type,
					notificationMessage.metadata.subscription_version,
					timestamp,
					event,
				),
			),
		);
	}
	useEffect(() => {
		const needed = Object.values(accounts).filter(
			account =>
				!account.reauthorize &&
				account.service === 'twitch' &&
				account.type === 'read' &&
				relatedWidgetIds(account, accounts, widgetMetas).length,
		);
		const ids = new Set(needed.map(account => account.id));
		for (const [id, session] of sessions.current)
			if (!ids.has(id)) {
				session.stop();
				sessions.current.delete(id);
			}
		for (const account of needed) {
			if (sessions.current.has(account.id)) continue;
			const status = beginConnection(account.id);
			const session = startTwitchSession({
				account,
				onStatus: status.update,
				onNotification: message => notification(account.id, message),
				onReauthorize: () => reauthorize(account.id),
			});
			sessions.current.set(account.id, {
				stop() {
					session.stop();
					status.dispose();
				},
			});
		}
	}, [accounts, widgetMetas, reconnectRevision]);
	// Validate on startup and during quiet chats; failures are retried without deleting credentials.
	useEffect(() => {
		let disposed = false;
		let running = false;
		async function validate() {
			if (running || disposed) return;
			running = true;
			try {
				for (const account of Object.values(latest.current.accounts)) {
					if (disposed) break;
					if (account.service !== 'twitch' || account.reauthorize)
						continue;
					try {
						await twitchAuth.getValidTokens(account.id);
					} catch (error) {
						if (disposed) break;
						if (error instanceof TwitchReauthorizationError)
							reauthorize(account.id);
						else
							console.warn(
								'Twitch token validation will retry:',
								account.id,
								safeLogText(error),
							);
					}
				}
			} finally {
				running = false;
			}
		}
		void validate();
		const timer = setInterval(() => void validate(), 60_000);
		return () => {
			disposed = true;
			clearInterval(timer);
		};
	}, []);
	useEffect(() => {
		const active = sessions.current;
		return () => {
			for (const session of active.values()) session.stop();
			active.clear();
		};
	}, []);
}
