import { openUrl } from '@/helpers/commands';

export function isSafeExternalHref(href: string): boolean {
	try {
		const parsed = new URL(href);
		if (parsed.username || parsed.password) return false;
		if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
		if (parsed.protocol === 'http:') {
			return (
				parsed.hostname === 'localhost' ||
				parsed.hostname === '127.0.0.1'
			);
		}
		return false;
	} catch {
		return false;
	}
}

type ExternalLinkProps = {
	href: string;
	onClick?: React.DOMAttributes<HTMLButtonElement>['onClick'];
};

export default function ExternalLink({
	href,
	onClick,
	children,
	className,
}: Props.WithClassNameAndChildren<ExternalLinkProps>) {
	return (
		<button
			type='button'
			role='link'
			className={className}
			onClick={event => {
				if (onClick) {
					onClick(event);
				}
				if (!isSafeExternalHref(href)) return;
				void openUrl(href).catch(error => {
					console.error('Unable to open external link:', error);
				});
			}}
		>
			{children}
		</button>
	);
}
