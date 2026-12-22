import { useLoaderData } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { cacheBust, createDataUrl } from '../helpers/serverUrl';
import type { Meta } from '../helpers/widgetApi';

export default function useMetaLoader() {
	const { meta, widgetId } = useLoaderData({ from: '/$' });
	const loadRef = useRef<Promise<void> | null>(null);
	const [ready, setReady] = useState(false);

	useEffect(() => {
		let cancelled = false;
		if (!loadRef.current) {
			setTitle(meta);
			loadCSS(meta, widgetId);
			loadRef.current = loadJS(meta, widgetId);
		}
		void loadRef.current
			.then(() => {
				if (!cancelled) setReady(true);
			})
			.catch(() => {
				if (!cancelled)
					console.error(
						'Unable to load widget scripts. Reload this browser source to retry.',
					);
			});
		return () => {
			cancelled = true;
		};
	}, [meta, widgetId]);
	return ready;
}

// set tab title
function setTitle(meta: Meta) {
	let title = meta.name || 'Slippy2 Desktop Overlay';
	if (meta.version) title = `${title} v${meta.version}`;
	if (meta.creator) title = `${title} by ${meta.creator}`;

	document.title = title;
}

const ALLOWED_SCRIPT_ATTRIBUTES = new Set([
	'type',
	'integrity',
	'crossorigin',
	'defer',
	'referrerpolicy',
]);

function loadCSS(meta: Meta, widgetId: string) {
	meta.import?.css?.forEach(css => {
		const href = generateImportURL(css, widgetId);
		if (!href) return;
		const linkElement = document.createElement('link');
		linkElement.setAttribute('rel', 'stylesheet');
		linkElement.setAttribute('href', href);
		linkElement.setAttribute('type', 'text/css');
		document.head.appendChild(linkElement);
	});
}

async function loadJS(meta: Meta, widgetId: string) {
	for (const js of meta.import?.js ?? []) {
		const scriptElement = document.createElement('script');
		let hasSrc = false;

		if (typeof js === 'string') {
			const src = generateImportURL(js, widgetId);
			if (!src) throw new Error('Invalid widget script import path.');
			scriptElement.src = src;
			hasSrc = true;
		} else {
			Object.entries(js).forEach(([attribute, value]) => {
				const normalized = attribute.toLowerCase();
				if (normalized === 'src') {
					const src = generateImportURL(value, widgetId);
					if (!src) throw new Error('Invalid widget script import path.');
					scriptElement.src = src;
					hasSrc = true;
				} else if (ALLOWED_SCRIPT_ATTRIBUTES.has(normalized)) {
					scriptElement.setAttribute(normalized, value);
				}
			});
		}

		if (!hasSrc) {
			throw new Error('Widget script import is missing a valid src.');
		}

		scriptElement.async = false;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => finish(new Error('Widget script load timed out.')),
				30000,
			);
			function finish(error?: Error) {
				clearTimeout(timer);
				scriptElement.onload = null;
				scriptElement.onerror = null;
				if (error) {
					scriptElement.remove();
					reject(error);
				} else resolve();
			}
			scriptElement.onload = () => finish();
			scriptElement.onerror = () =>
				finish(new Error('Widget script load failed.'));
			document.head.appendChild(scriptElement);
		});
	}
}

function generateImportURL(fileName: string, widgetId: string): string | null {
	if (typeof fileName !== 'string' || !fileName.trim()) return null;
	const trimmed = fileName.trim();
	if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
		try {
			const parsed = new URL(trimmed);
			if (parsed.username || parsed.password) return null;
			const isLoopback =
				parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
			if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback)) {
				return parsed.toString();
			}
			return null;
		} catch {
			return null;
		}
	}

	if (
		trimmed.startsWith('/') ||
		trimmed.includes('\\') ||
		trimmed.includes('?') ||
		trimmed.includes('#') ||
		/[\u0000-\u001f\u007f]/.test(trimmed)
	) {
		return null;
	}
	const segments = trimmed.split('/');
	if (
		segments.some(
			segment =>
				segment === '' || segment === '.' || segment === '..',
		)
	) {
		return null;
	}

	return cacheBust(createDataUrl(widgetId, `core/${trimmed}`));
}
