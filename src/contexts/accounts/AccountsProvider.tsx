import {
	type Accounts,
	deleteTokens,
	loadAccounts,
} from '@/helpers/json/accounts';
import twitchApi from '@/helpers/services/twitch/twitchApi';
import { TwitchReauthorizationError } from '@/helpers/services/twitch/twitchAuth';
import youtubeApi from '@/helpers/services/youtube/youtubeApi';
import { YouTubeReauthorizationError } from '@/helpers/services/youtube/youtubeAuth';
import { getYouTubeErrorDetails } from '@/helpers/services/youtube/youtubeError';
import axios from 'axios';
import type { AppliedWidgetUpdate } from '@/helpers/widgetUpdater';
import {
	replaceWidgetAccountSlots,
	type WidgetAccountSlots,
} from '@/helpers/widgetAccountMigration';
import { useEffect, useReducer, useRef } from 'react';
import { AccountsContext } from './useAccounts';
import {
	AccountsDispatchContext,
	accountsReducer,
} from './useAccountsDispatch';

export default function AccountsProvider({ children }: Props.WithChildren) {
	const [accounts, dispatch] = useReducer(accountsReducer, {});
	const appliedSlots = useRef<WidgetAccountSlots>({});
	const refreshedProfiles = useRef(new Set<string>());
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	function setAccounts(accounts: Accounts) {
		dispatch({ type: 'set', accounts });
	}

	useEffect(() => {
		function updated(event: CustomEventInit<AppliedWidgetUpdate>) {
			if (event.detail) {
				Object.assign(appliedSlots.current, event.detail.accountSlots);
				dispatch({
					type: 'widget-update-slots',
					slots: event.detail.accountSlots,
				});
			}
		}
		addEventListener('widget-update-applied', updated);
		return () => removeEventListener('widget-update-applied', updated);
	}, []);

	useEffect(() => {
		let cancelled = false;
		async function getAccounts() {
			const loaded = await loadAccounts();
			if (cancelled) return;
			setAccounts(
				replaceWidgetAccountSlots(loaded, appliedSlots.current),
			);
		}

		void getAccounts();
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		const activeIds = new Set(Object.keys(accounts));
		for (const id of refreshedProfiles.current) {
			if (!activeIds.has(id) || accounts[id]?.reauthorize) {
				refreshedProfiles.current.delete(id);
			}
		}

		const pendingAccounts = Object.values(accounts).filter(
			account =>
				!account.reauthorize &&
				(account.service === 'twitch' ||
					account.service === 'youtube') &&
				!refreshedProfiles.current.has(account.id),
		);
		if (pendingAccounts.length === 0) return;

		void Promise.all(
			pendingAccounts.map(async account => {
				refreshedProfiles.current.add(account.id);
				try {
					if (account.service === 'twitch') {
						const response = await twitchApi.getUser(
							account.id,
							account.serviceId,
						);
						if (!mountedRef.current) return;
						const user = response.data.data[0];
						if (!user) return;

						if (
							account.username !== user.login ||
							account.displayName !== user.display_name ||
							account.image !== user.profile_image_url
						) {
							dispatch({
								type: 'update-profile',
								id: account.id,
								username: user.login,
								displayName: user.display_name,
								image: user.profile_image_url,
							});
						}
					} else if (account.service === 'youtube') {
						const response = await youtubeApi.getMyChannel(
							account.id,
						);
						if (!mountedRef.current) return;
						const channel = response.data.items?.[0];
						if (!channel) return;

						const username =
							channel.snippet.customUrl?.replace(/^@/, '') ??
							channel.id;
						const image =
							channel.snippet.thumbnails?.high?.url ??
							channel.snippet.thumbnails?.medium?.url ??
							channel.snippet.thumbnails?.default?.url ??
							'';
						if (
							account.username !== username ||
							account.displayName !== channel.snippet.title ||
							account.image !== image
						) {
							dispatch({
								type: 'update-profile',
								id: account.id,
								username,
								displayName: channel.snippet.title,
								image,
							});
						}
					}
				} catch (error) {
					if (!mountedRef.current) return;
					console.error(
						`Unable to update ${account.service} account:`,
						account.service === 'youtube'
							? getYouTubeErrorDetails(error)
							: error,
					);
					const isAuthError =
						account.service === 'twitch'
							? error instanceof TwitchReauthorizationError ||
								(axios.isAxiosError(error) &&
									error.response?.status === 401)
							: error instanceof YouTubeReauthorizationError ||
								(axios.isAxiosError(error) &&
									error.response?.status === 401);
					if (!isAuthError) {
						return;
					}

					dispatch({
						type: 'set-reauthorize',
						id: account.id,
						reauthorize: true,
					});

					try {
						await deleteTokens(account.id);
					} catch (deleteError) {
						console.error(deleteError);
					}
				}
			}),
		);
	}, [accounts]);

	return (
		<AccountsContext value={accounts}>
			<AccountsDispatchContext value={dispatch}>
				{children}
			</AccountsDispatchContext>
		</AccountsContext>
	);
}
