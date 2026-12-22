import clsx from 'clsx';
import Linkify from 'linkify-react';
import ExternalLink, { isSafeExternalHref } from './ExternalLink';

type LinkifyTextProps = {
	linkClassName?: string;
};

export default function LinkifyText(
	props: React.DetailedHTMLProps<
		React.HTMLAttributes<HTMLParagraphElement>,
		HTMLParagraphElement
	> &
		LinkifyTextProps,
) {
	const { linkClassName, className, ...rest } = props;

	return (
		<Linkify
			{...rest}
			className={clsx('wrap-break-word', className)}
			as='div'
			options={{
				target: '_blank',
				nl2br: true, // converts \n line breaks to <br> tags
				className: clsx('inline underline', linkClassName),
				validate: (value, type) =>
					type === 'url' &&
					isSafeExternalHref(
						/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
							? value
							: `https://${value}`,
					),
				render: ({ attributes, content }) => {
					const { href, class: className } = attributes;
					if (!href || !isSafeExternalHref(href)) return content;
					return (
						<ExternalLink href={href} className={className}>
							{content}
						</ExternalLink>
					);
				},
			}}
		/>
	);
}
