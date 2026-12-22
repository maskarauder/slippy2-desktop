import ExternalLink from '@/components/ExternalLink';
import DoubleSquareSvg from '@/components/svg/DoubleSquareSvg';
import useAccounts from '@/contexts/accounts/useAccounts';
import { useAccountsDispatch } from '@/contexts/accounts/useAccountsDispatch';
import { usePage } from '@/contexts/pages/usePage';
import { usePageContext } from '@/contexts/pages/usePageContext';
import {
	type Account,
	generateAccountId,
	setTokens,
} from '@/helpers/json/accounts';
import { safeLogValue } from '@/helpers/safeLog';
import twitchApi from '@/helpers/services/twitch/twitchApi';
import twitchAuth from '@/helpers/services/twitch/twitchAuth';
import { Description, Field, Input, Label } from '@headlessui/react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import axios from 'axios';
import { useEffect, useRef, useState } from 'react';
import type { AuthenticationContext, AuthenticationPages } from '.';
import DialogCancelButton from '../DialogButton/DialogCancelButton';

const SERVICE: Account['service'] = 'twitch';

export default function TwitchAuthPage() {
	const { type, setAccountId } = usePageContext<AuthenticationContext>();
	const { setPage } = usePage<AuthenticationPages>();

	const accounts = useAccounts();
	const accountsRef = useRef(accounts);
	accountsRef.current = accounts;
	const { addAccount } = useAccountsDispatch();
	const callbacksRef = useRef({ addAccount, setAccountId, setPage });
	callbacksRef.current = { addAccount, setAccountId, setPage };

	const [dcf, setDcf] = useState<{
		device_code: string;
		user_code: string;
		verification_uri: string;
		expires_in: number;
		interval: number;
	}>();
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [activating, setActivating] = useState(false);
	const [fetchingUser, setFetchingUser] = useState(false);
	const [copied, setCopied] = useState(false);

	const statusMessage = errorMessage
		? errorMessage
		: activating
			? 'Checking for authorization...'
			: fetchingUser
				? 'Authorized! Connecting account...'
				: null;

	useEffect(() => {
		let cancelled = false;
		setErrorMessage(null);
		void twitchAuth
			.startDCF(type)
			.then(response => {
				if (!cancelled) setDcf(response.data);
			})
			.catch(error => {
				console.error(
					'Failed to start Twitch device flow:',
					safeLogValue(error),
				);
				if (!cancelled) {
					setErrorMessage(
						'Unable to start Twitch authorization. Close and try again.',
					);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [type]);

	useEffect(() => {
		if (!dcf) return;

		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let pollDelayMs = Math.max(5000, (dcf.interval || 5) * 1000);
		const expiresAt = Date.now() + Math.max(60, dcf.expires_in || 1800) * 1000;

		async function poll() {
			if (cancelled) return;
			if (Date.now() >= expiresAt) {
				setActivating(false);
				setErrorMessage(
					'Twitch activation code expired. Close and start again.',
				);
				return;
			}
			try {
				const activationResponse = await twitchAuth.obtainDCFTokens(
					type,
					dcf!.device_code,
				);
				if (cancelled) return;

				// successful response, user has authorized
				setActivating(false);
				setFetchingUser(true);

				try {
					const { access_token, refresh_token, scope } =
						activationResponse.data;
					const validationResponse =
						await twitchAuth.validateAccessToken(access_token);
					if (cancelled) return;

					const { user_id } = validationResponse.data;
					const accountId = generateAccountId(SERVICE, type, user_id);

					await setTokens(accountId, access_token, refresh_token);
					if (cancelled) return;

					const userResponse = await twitchApi.getUser(accountId, user_id);
					if (cancelled) return;
					const user = userResponse.data.data[0];
					if (!user) {
						throw new Error('Twitch user profile response was empty.');
					}
					const existingAccount: Account | undefined =
						accountsRef.current[accountId];

					const account: Account = {
						id: accountId,
						type,
						service: SERVICE,
						serviceId: user_id,
						username: user.login,
						displayName: user.display_name,
						image: user.profile_image_url,
						scopes: scope,
						reauthorize: false,
						default: existingAccount ? existingAccount.default : false,
						widgets: existingAccount ? existingAccount.widgets : {},
					};

					callbacksRef.current.addAccount(account);
					callbacksRef.current.setAccountId(accountId);
					callbacksRef.current.setPage('success');
				} catch (error) {
					console.error(
						'Failed to complete Twitch account setup:',
						safeLogValue(error),
					);
					if (!cancelled) {
						setFetchingUser(false);
						setErrorMessage(
							'Failed to complete Twitch account setup. Close and retry.',
						);
					}
				}
				return;
			} catch (error) {
				if (cancelled) return;
				if (axios.isAxiosError(error)) {
					const errData = error.response?.data as
						| { message?: string; error?: string }
						| undefined;
					const errCode = errData?.message ?? errData?.error;
					if (errCode === 'slow_down') {
						pollDelayMs = Math.min(pollDelayMs + 5000, 30_000);
					} else if (errCode === 'access_denied') {
						setActivating(false);
						setErrorMessage(
							'Twitch authorization was cancelled. Close and try again.',
						);
						return;
					} else if (
						errCode === 'expired_token' ||
						errCode === 'invalid device code'
					) {
						setActivating(false);
						setErrorMessage(
							'Twitch activation code expired. Close and start again.',
						);
						return;
					} else if (errCode !== 'authorization_pending') {
						console.warn(
							'Unexpected Twitch device flow poll response:',
							safeLogValue(error),
						);
					}
				} else {
					console.warn(
						'Twitch device flow poll failed:',
						safeLogValue(error),
					);
				}
			}

			if (!cancelled) {
				timer = setTimeout(() => {
					void poll();
				}, pollDelayMs);
			}
		}

		timer = setTimeout(() => {
			void poll();
		}, pollDelayMs);

		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [dcf, type]);

	if (!dcf) {
		return (
			<div className='flex w-full flex-1 flex-col gap-6'>
				<p>{errorMessage ?? 'Loading Twitch Activation...'}</p>
				<div className='flex justify-end'>
					<DialogCancelButton />
				</div>
			</div>
		);
	}

	return (
		<div className='flex w-full flex-1 flex-col gap-6'>
			<Field className='flex w-full flex-col gap-4'>
				<div className='flex flex-col'>
					<Label className='pl-2 text-4.5 font-semibold text-shadow-[0_1px_white]'>
						Activation Code
					</Label>
					<div className='input-wrapper flex w-full overflow-visible p-0'>
						<Input
							value={dcf.user_code}
							className='min-w-0 flex-1 pr-1 pl-6 text-7 font-bold tracking-[0.2em] input-class'
							readOnly
						/>
						<button
							type='button'
							className='relative flex rounded-2 border border-white bg-lime-200 bg-linear-to-b from-lime-200 to-lime-300 p-2 font-fredoka font-medium text-lime-800 outline-2 outline-offset-0! outline-lime-600 over:bg-lime-200 over:bg-none over:text-lime-800 over:outline-4 over:outline-lime-600'
							onClick={async () => {
								await writeText(dcf.user_code);
								setCopied(true);
							}}
						>
							<div className='absolute inset-0 bottom-1/2 bg-linear-to-b from-white/30 to-white/20'></div>
							<div className='relative flex flex-1 items-center gap-2 text-4.5 drop-shadow-[0_1px_3px_#FFFB]'>
								<DoubleSquareSvg className='size-4.5' />
								<p>{copied ? 'Copied!' : 'Copy'}</p>
							</div>
						</button>
					</div>
				</div>
				<Description
					as='div'
					className='mx-0.5 rounded-2 border-2 border-zinc-300 bg-white px-3 py-2'
				>
					<ol className='list-decimal pl-4'>
						<li>
							<strong>Copy</strong> the activation code <strong>above</strong>.
						</li>
						<li>
							Go to{' '}
							<ExternalLink
								className='font-bold text-green-600 underline'
								href='https://www.twitch.tv/activate'
								onClick={() => {
									setActivating(true);
								}}
							>
								https://www.twitch.tv/activate
							</ExternalLink>
							.
						</li>
						<li>
							<strong>Paste</strong> the code and <strong>activate</strong>.
						</li>
						<li>
							<strong>Review</strong> the permissions and{' '}
							<strong>authorize</strong>.
						</li>
						<li>
							<strong>Return here</strong> to finish connecting.
						</li>
					</ol>
				</Description>
				{statusMessage && (
					<p className='-mt-2 pl-2 text-3.5'>{statusMessage}</p>
				)}
			</Field>

			<div className='flex justify-end'>
				<DialogCancelButton />
			</div>
		</div>
	);
}
