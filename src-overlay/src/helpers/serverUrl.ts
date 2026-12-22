const DEV_PORT = 57140;
const PROD_PORT = 57143;
const PORT = import.meta.env.PROD ? PROD_PORT : DEV_PORT;
const HOST =
	import.meta.env.PROD &&
	typeof location !== 'undefined' &&
	(location.hostname === 'localhost' || location.hostname === '127.0.0.1')
		? location.hostname
		: 'localhost';

export const VALID_WIDGET_ID = /^[A-Za-z0-9_-]{1,120}$/;

export function assertValidWidgetId(id: string) {
	if (!VALID_WIDGET_ID.test(id)) {
		throw new Error('Invalid widget ID.');
	}
	return id;
}

export const WEBSOCKET_BASE_URL = `ws://${HOST}:${PORT}/websocket`;
export const BASE_DATA_URL = `http://${HOST}:${PORT}/tile`;

export function createDataUrl(id: string, path: string) {
	const safeId = assertValidWidgetId(id);
	const cleanPath = path.replace(/^\/+/, '');
	return `${BASE_DATA_URL}/${encodeURIComponent(safeId)}/${cleanPath}`;
}

export function cacheBust(path: string) {
	const separator = path.includes('?') ? '&' : '?';
	return `${path}${separator}timestamp=${Date.now()}`;
}
