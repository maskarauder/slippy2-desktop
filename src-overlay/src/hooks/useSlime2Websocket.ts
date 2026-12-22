import { useLoaderData } from '@tanstack/react-router';
import { nanoid } from 'nanoid';
import { useCallback, useEffect, useRef } from 'react';
import { z } from 'zod/mini';
import { WEBSOCKET_BASE_URL } from '../helpers/serverUrl';
import logZodError from '../helpers/zodError';

const WebSocketEvent = z.object({
	widgetId: z.string(),
	type: z.string(),
	data: z.record(z.string(), z.json()),
});

const ResponseEventData = z.object({
	type: z.string(),
	request_id: z.string(),
	response: z.unknown(),
});
type ResponseEventData = z.infer<typeof ResponseEventData>;

const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const HEARTBEAT_TIMEOUT_MS = 10 * 1000;

export default function useSlime2Websocket(ready = true) {
	const websocketRef = useRef<WebSocket>(null);
	const requestMapRef = useRef(
		new Map<string, [(value: any) => void, (reason?: any) => void]>(),
	);
	const devLogEventsRef = useRef(false);
	const reconnectTimerRef = useRef<number>(null);
	const connectAttemptRef = useRef(0);
	const heartbeatIntervalRef = useRef<number>(null);
	const heartbeatTimeoutRef = useRef<number>(null);
	const heartbeatPendingRef = useRef(false);
	const registeredRef = useRef(false);
	const mountedRef = useRef(false);
	const registrationTimerRef = useRef<number>(null);
	const waitingRef = useRef(0);

	const { widgetId } = useLoaderData({ from: '/$' });
	globalThis.slime2.widgetId = widgetId;

	function stopHeartbeat() {
		if (heartbeatIntervalRef.current !== null) {
			clearInterval(heartbeatIntervalRef.current);
			heartbeatIntervalRef.current = null;
		}
		if (heartbeatTimeoutRef.current !== null) {
			clearTimeout(heartbeatTimeoutRef.current);
			heartbeatTimeoutRef.current = null;
		}
		heartbeatPendingRef.current = false;
	}

	function startHeartbeat(websocket: WebSocket) {
		stopHeartbeat();

		const sendHeartbeat = () => {
			if (websocket.readyState !== WebSocket.OPEN) return;

			heartbeatPendingRef.current = true;
			try {
				websocket.send(
					JSON.stringify({
						type: 'heartbeat',
						data: {
							widget_id: widgetId,
							timestamp: Date.now(),
						},
					}),
				);
			} catch {
				websocket.close();
				return;
			}

			if (heartbeatTimeoutRef.current !== null) {
				clearTimeout(heartbeatTimeoutRef.current);
			}
			heartbeatTimeoutRef.current = setTimeout(() => {
				if (heartbeatPendingRef.current && websocketRef.current === websocket) {
					console.warn(
						'Slippy2 Desktop heartbeat timed out; reconnecting the widget websocket.',
					);
					websocket.close();
				}
			}, HEARTBEAT_TIMEOUT_MS);
		};

		sendHeartbeat();
		heartbeatIntervalRef.current = setInterval(
			sendHeartbeat,
			HEARTBEAT_INTERVAL_MS,
		);
	}

	const connect = useCallback(() => {
		if (
			websocketRef.current?.readyState === WebSocket.OPEN ||
			websocketRef.current?.readyState === WebSocket.CONNECTING
		) {
			// websocket already open
			return;
		}

		const token = new URLSearchParams(location.hash.slice(1)).get('token');
		if (!token) {
			console.error(
				'This overlay URL needs an access token. Copy a new OBS URL from Slippy2 Desktop.',
			);
			return;
		}
		registeredRef.current = false;
		const websocket = new WebSocket(WEBSOCKET_BASE_URL);
		websocketRef.current = websocket;
		registrationTimerRef.current = setTimeout(() => websocket.close(), 10000);

		async function waitForWebsocketOpen() {
			return new Promise<void>((resolve, reject) => {
				if (websocket.readyState === WebSocket.OPEN && registeredRef.current) {
					resolve();
					return;
				}
				if (
					websocket.readyState !== WebSocket.CONNECTING &&
					websocket.readyState !== WebSocket.OPEN
				) {
					reject(new Error('Slippy2 Desktop is disconnected.'));
					return;
				}
				function cleanup() {
					clearTimeout(timer);
					removeEventListener('slime2:connected', onOpen);
					websocket.removeEventListener('close', onClose);
				}
				function onOpen() {
					cleanup();
					resolve();
				}
				function onClose() {
					cleanup();
					reject(new Error('Slippy2 Desktop disconnected before the request.'));
				}
				const timer = setTimeout(() => {
					cleanup();
					reject(new Error('Timed out connecting to Slippy2 Desktop.'));
				}, 10000);
				addEventListener('slime2:connected', onOpen);
				websocket.addEventListener('close', onClose);
			});
		}

		// allow widget to make requests to slime2 using the slime2 var
		globalThis.slime2.request = async (
			requestType_or_legacyAccountId: string,
			payload_or_legacyRequestType?: string | Record<string, unknown>,
			legacyPayload?: Record<string, unknown>,
		) => {
			const [requestType, payload] =
				typeof payload_or_legacyRequestType === 'string'
					? [
							payload_or_legacyRequestType ?? '',
							{
								account_id: requestType_or_legacyAccountId,
								...(legacyPayload ?? {}),
							},
						]
					: [
							requestType_or_legacyAccountId,
							payload_or_legacyRequestType ?? {},
						];

			const requestId = `${requestType}_${nanoid()}_${Date.now()}`;

			if (waitingRef.current + requestMapRef.current.size >= 64)
				throw new Error('Too many pending Slippy2 Desktop widget requests.');
			waitingRef.current++;
			try {
				await waitForWebsocketOpen();
			} finally {
				waitingRef.current--;
			}
			if (requestMapRef.current.size >= 64) {
				throw new Error('Too many pending Slippy2 Desktop widget requests.');
			}
			return new Promise((resolve, reject) => {
				function cleanup() {
					clearTimeout(timer);
					requestMapRef.current.delete(requestId);
				}
				const timer = setTimeout(() => {
					cleanup();
					reject(
						new Error(`Slippy2 Desktop request timed out: ${requestType}`),
					);
				}, 30000);
				requestMapRef.current.set(requestId, [
					value => {
						cleanup();
						resolve(value);
					},
					error => {
						cleanup();
						reject(error);
					},
				]);
				const message = JSON.stringify({
					type: 'request',
					data: {
						widget_id: widgetId,
						request_id: requestId,
						request_type: requestType,
						payload,
					},
				});
				try {
					const messageBytes =
						typeof TextEncoder === 'function'
							? new TextEncoder().encode(message).byteLength
							: message.length * 4;
					if (
						messageBytes > 512 * 1024 ||
						websocket.bufferedAmount > 1024 * 1024
					)
						throw new Error(
							'Slippy2 Desktop widget request exceeds the connection budget.',
						);
					websocket.send(message);
				} catch (error) {
					cleanup();
					reject(error);
				}
			});
		};

		// send registration message to slime2 upon open connection
		websocket.onopen = () => {
			const message = JSON.stringify({
				type: 'register',
				data: {
					id: widgetId,
					token,
					channels: [],
				},
			});
			websocket.send(message);
		};

		// listen to websocket messages from slime2 to widget
		websocket.onmessage = async (messageEvent: MessageEvent<any>) => {
			try {
				const {
					widgetId: eventWidgetId,
					type,
					data,
				} = WebSocketEvent.parse(JSON.parse(messageEvent.data));

				if (websocketRef.current !== websocket) return;
				if (eventWidgetId !== widgetId) return;
				if (type === 'registered') {
					if (registeredRef.current) return;
					registeredRef.current = true;
					clearTimeout(registrationTimerRef.current ?? undefined);
					registrationTimerRef.current = null;
					connectAttemptRef.current = 0;
					startHeartbeat(websocket);
					dispatchEvent(new CustomEvent('slime2:connected'));
					console.info('Connected to Slippy2 Desktop!');
				} else if (type === 'widget-response') {
					// resolve the request promise from the widget
					try {
						const { request_id, response } = ResponseEventData.parse(data);

						// find and resolve the related promise
						const resolveReject = requestMapRef.current.get(request_id);
						if (!resolveReject) return;

						const [resolve, reject] = resolveReject;

						if (response instanceof Object && 'error' in response) {
							reject(response.error);
						} else {
							resolve(response);
						}

						// delete the related resolver
						requestMapRef.current.delete(request_id);
					} catch (error) {
						logZodError(error);
					}
				} else if (type === 'widget-core-change') {
					location.reload();
				} else if (type === 'log-events') {
					devLogEventsRef.current = !!data?.logEvents;
				} else if (type === 'heartbeat') {
					if (websocketRef.current === websocket) {
						heartbeatPendingRef.current = false;
						if (heartbeatTimeoutRef.current !== null) {
							clearTimeout(heartbeatTimeoutRef.current);
							heartbeatTimeoutRef.current = null;
						}
					}
				} else {
					const newType = `slime2:${type}`;
					const newData = { widget_id: eventWidgetId, ...data };

					if (devLogEventsRef.current) {
						console.info(
							`%c${newType}`,
							[
								['display', 'block'],
								['padding', '2px 8px'],
								['border-radius', '4px'],
								['background-color', '#d8fa99'],
								['color', '#0d542b'],
								['font-weight', 'bold'],
								['font-size', '14px'],
								['border', '2px solid #0d542b'],
							]
								.map(([property, value]) => `${property}: ${value};`)
								.join(' '),
							'event.detail:',
							newData,
						);
					}

					// for any other type, create events for the widget to listen to
					const customEvent = new CustomEvent(newType, { detail: newData });
					dispatchEvent(customEvent);
				}
			} catch (error) {
				console.error('Websocket Message Error');
				logZodError(error);
			}
		};

		websocket.onerror = () => {
			websocket.close();
		};

		websocket.onclose = event => {
			if (websocketRef.current !== websocket) return;
			registeredRef.current = false;
			clearTimeout(registrationTimerRef.current ?? undefined);
			registrationTimerRef.current = null;
			stopHeartbeat();
			dispatchEvent(new CustomEvent('slime2:disconnected'));
			for (const [, reject] of requestMapRef.current.values()) {
				reject(new Error('Slippy2 Desktop disconnected during the request.'));
			}
			requestMapRef.current.clear();
			if (event.code === 4001) {
				console.error(
					'Widget authentication failed. Copy a new OBS URL from Slippy2 Desktop.',
				);
				return;
			}
			if (event.code !== 3000 && mountedRef.current) reconnect();
		};
	}, [widgetId]);

	const reconnect = useCallback(() => {
		if (reconnectTimerRef.current !== null) {
			// websocket already reconnecting
			return;
		}

		// exponential delay, up to 30 seconds
		const baseDelay = Math.min(500 * 2 ** connectAttemptRef.current, 30 * 1000);

		// deviate delay from -500 to 500 milliseconds
		const deviation = Math.random() * 1000 - 500;

		const reconnectDelay = Math.max(250, Math.floor(baseDelay + deviation));

		connectAttemptRef.current += 1;
		console.info(
			'Disconnected from Slippy2 Desktop! Reconnect attempt:',
			connectAttemptRef.current,
			'Reconnecting in',
			reconnectDelay,
			'milliseconds.',
		);

		reconnectTimerRef.current = setTimeout(() => {
			reconnectTimerRef.current = null;
			if (mountedRef.current) connect();
		}, reconnectDelay);
	}, [connect]);

	useEffect(() => {
		if (!ready) return;
		mountedRef.current = true;
		connect();

		return () => {
			mountedRef.current = false;
			clearTimeout(reconnectTimerRef.current ?? undefined);
			reconnectTimerRef.current = null;
			clearTimeout(registrationTimerRef.current ?? undefined);
			registrationTimerRef.current = null;
			stopHeartbeat();
			for (const [, reject] of requestMapRef.current.values()) {
				reject(new Error('Slippy2 Desktop is disconnected.'));
			}
			requestMapRef.current.clear();

			websocketRef.current?.close(3000, 'Component Unmounted');
			globalThis.slime2.request = async () => {
				throw new Error('Slippy2 Desktop is disconnected.');
			};
		};
	}, [connect, ready]);
}
