import ExternalLink from '@/components/ExternalLink';
import TextField from '@/components/input_fields/TextField';
import VideoCameraSvg from '@/components/svg/VideoCameraSvg';
import useAccounts from '@/contexts/accounts/useAccounts';
import { useAccountsDispatch } from '@/contexts/accounts/useAccountsDispatch';
import { usePage } from '@/contexts/pages/usePage';
import { usePageContext } from '@/contexts/pages/usePageContext';
import { verifyAltStreamChannel } from '@/helpers/commands';
import {
	type Account,
	deleteTokens,
	generateAccountId,
	setTokens,
} from '@/helpers/json/accounts';
import {
	ALTSTREAM_CHAT_AUTH_SCOPE,
	ALTSTREAM_CHAT_READ_SCOPE,
	ALTSTREAM_DEFAULT_ACCOUNT_IMAGE,
	ALTSTREAM_DOCS_URL,
	normalizeAltStreamChannel,
} from '@/helpers/services/altstream/altstreamConstants';
import { useState } from 'react';
import type { AuthenticationContext, AuthenticationPages } from '.';
import DialogCancelButton from '../DialogButton/DialogCancelButton';
import DialogConfirmButton from '../DialogButton/DialogConfirmButton';

const SERVICE: Account['service'] = 'altstream';

export default function AltStreamAuthPage() {
	const { type, accountId, setAccountId } =
		usePageContext<AuthenticationContext>();
	const { setPage } = usePage<AuthenticationPages>();
	const accounts = useAccounts();
	const { addAccount } = useAccountsDispatch();
	const existingAccount = accounts[accountId];
	const [username, setUsername] = useState(existingAccount?.username ?? '');
	const [botToken, setBotToken] = useState('');
	const [connecting, setConnecting] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string>();

	async function connect() {
		const normalizedUsername = normalizeAltStreamChannel(username);
		const normalizedBotToken = botToken.trim();

		if (type !== 'read') {
			setErrorMessage('AltStream bot accounts are not supported yet.');
			return;
		}

		if (
			!normalizedUsername ||
			normalizedUsername.length > 32 ||
			!/^[a-z0-9_-]{1,32}$/.test(normalizedUsername)
		) {
			setErrorMessage(
				'Enter a valid AltStream channel username without spaces.',
			);
			return;
		}

		setConnecting(true);
		setErrorMessage(undefined);

		try {
			const verified = await verifyAltStreamChannel(
				normalizedUsername,
				normalizedBotToken || undefined,
			);
			const newAccountId =
				accountId ||
				generateAccountId(SERVICE, type, verified.serviceId);
			const previousAccount = accounts[newAccountId] ?? existingAccount;

			if (normalizedBotToken) {
				await setTokens(newAccountId, normalizedBotToken, '');
			} else if (previousAccount) {
				try {
					await deleteTokens(newAccountId);
				} catch {
					// No previously stored bot token to clear.
				}
			}

			const scopes = verified.authenticated
				? [ALTSTREAM_CHAT_READ_SCOPE, ALTSTREAM_CHAT_AUTH_SCOPE]
				: [ALTSTREAM_CHAT_READ_SCOPE];

			const account: Account = {
				id: newAccountId,
				type,
				service: SERVICE,
				serviceId: verified.serviceId,
				username: verified.username,
				displayName: verified.displayName,
				image: verified.image || ALTSTREAM_DEFAULT_ACCOUNT_IMAGE,
				scopes,
				reauthorize: false,
				default: previousAccount?.default ?? false,
				widgets: previousAccount?.widgets ?? {},
			};

			addAccount(account);
			setAccountId(newAccountId);
			setPage('success');
		} catch (error) {
			console.error('AltStream connection setup failed:', error);
			setErrorMessage(formatAltStreamSetupError(error));
		} finally {
			setConnecting(false);
		}
	}

	return (
		<div className='flex w-full flex-1 flex-col gap-5'>
			<div className='flex flex-col gap-3 rounded-2 border-2 border-pink-200 bg-pink-50 p-3 text-3.5 text-pink-950'>
				<p className='font-bold'>Official AltStream V2 SSE chat</p>
				<p>
					Public AltStream channels can connect using just the channel
					username. No password or session cookie is used.
				</p>
				<p>
					Add an optional channel bot token (<code>as_bot_...</code>)
					to read 18+/mature or login-gated channels and to receive
					follow events.
				</p>
				<ExternalLink
					href={ALTSTREAM_DOCS_URL}
					className='self-start font-bold text-pink-700 underline'
				>
					Open AltStream API Docs
				</ExternalLink>
			</div>

			<TextField
				label='AltStream channel'
				value={username}
				onChange={setUsername}
				placeholder='username'
				description='The AltStream channel whose live chat Slippy2 Desktop should read.'
			/>

			<TextField
				type='password'
				label='Channel bot token (optional)'
				value={botToken}
				onChange={setBotToken}
				placeholder='as_bot_...'
				description='Optional for public channels. Required for 18+ channels and follow events. Stored in your OS credential store.'
				onEnterKey={() => {
					if (!connecting) void connect();
				}}
			/>

			{errorMessage && (
				<p className='rounded-2 border-2 border-red-300 bg-red-50 px-3 py-2 text-3.5 text-red-800'>
					{errorMessage}
				</p>
			)}

			<div className='mt-auto flex justify-end gap-4'>
				<DialogCancelButton />
				<DialogConfirmButton
					disabled={connecting || username.trim().length === 0}
					icon={<VideoCameraSvg className='size-4.5' />}
					onClick={() => void connect()}
				>
					{connecting ? 'Verifying…' : 'Connect AltStream'}
				</DialogConfirmButton>
			</div>
		</div>
	);
}

function formatAltStreamSetupError(error: unknown): string {
	const code =
		typeof error === 'string'
			? error
			: error instanceof Error
				? error.message
				: '';
	switch (code) {
		case 'ALTSTREAM_INVALID_CHANNEL':
			return 'Enter a valid AltStream channel username without spaces.';
		case 'ALTSTREAM_CHANNEL_NOT_FOUND':
			return 'AltStream channel was not found. Check the spelling of the username.';
		case 'ALTSTREAM_AUTH_REQUIRED':
			return 'This AltStream channel is 18+/mature or login-gated and requires a channel bot token.';
		case 'ALTSTREAM_INVALID_TOKEN':
			return 'AltStream rejected the channel bot token. Check that it is active and belongs to this channel.';
		case 'ALTSTREAM_HTTP_429':
			return 'AltStream rate limited the verification request. Wait a minute and try again.';
		case 'ALTSTREAM_NETWORK':
			return 'Unable to reach AltStream. Check your internet connection and try again.';
		case 'ALTSTREAM_RESPONSE':
			return 'AltStream returned an unexpected response while verifying this channel.';
		default:
			if (/^ALTSTREAM_HTTP_\d{3}$/.test(code)) {
				return `AltStream returned HTTP ${code.slice(-3)} while verifying this channel.`;
			}
			return 'AltStream setup failed. Please try again.';
	}
}
