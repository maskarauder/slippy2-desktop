import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { loadTs } from './helpers/load-ts.mjs';

const require = createRequire(import.meta.url);

test('overlay widgetId validation blocks traversal and URL overrides, and widgetApi disables allowAbsoluteUrls', () => {
	const serverUrlSource = readFileSync(
		new URL('../src-overlay/src/helpers/serverUrl.ts', import.meta.url),
		'utf8',
	).replace(/import\.meta\.env\.PROD/g, 'true');
	const serverUrlCode = ts.transpileModule(serverUrlSource, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const serverUrl = {};
	vm.runInNewContext(serverUrlCode, {
		exports: serverUrl,
		location: { hostname: '127.0.0.1' },
	});
	assert.equal(serverUrl.BASE_DATA_URL, 'http://127.0.0.1:57143/tile');
	assert.equal(serverUrl.assertValidWidgetId('widget_abc-123'), 'widget_abc-123');
	for (const bad of [
		'',
		'../secret',
		'widget/nested',
		'https://evil.example/x',
		'//evil.example/x',
		'widget?a=1',
		'widget#hash',
		'a'.repeat(121),
	]) {
		assert.throws(() => serverUrl.assertValidWidgetId(bad), /Invalid widget ID/);
	}
	assert.equal(
		serverUrl.cacheBust('a.js?x=1').includes('&timestamp='),
		true,
	);

	let capturedConfig;
	loadTs('src-overlay/src/helpers/widgetApi.ts', {
		axios: {
			__esModule: true,
			default: {
				create(config) {
					capturedConfig = config;
					return { get: async () => ({ data: '' }) };
				},
			},
		},
		'./serverUrl': serverUrl,
	});
	assert.equal(capturedConfig.allowAbsoluteUrls, false);
});

test('useMetaLoader strips disallowed script attributes, blocks traversal/http, and preserves external https URLs', async () => {
	const effects = [];
	const scripts = [];
	const links = [];
	const useMetaLoader = loadTs(
		'src-overlay/src/hooks/useMetaLoader.ts',
		{
			react: {
				useRef: value => ({ current: value }),
				useState: value => [value, () => {}],
				useEffect: fn => effects.push(fn),
			},
			'@tanstack/react-router': {
				useLoaderData: () => ({
					widgetId: 'widget_1',
					meta: {
						import: {
							css: ['styles.css', '../escape.css', 'http://evil.example/a.css'],
							js: [
								{
									SRC: 'https://cdn.example.invalid/lib.js',
									onload: 'alert(1)',
									integrity: 'sha384-test',
									crossOrigin: 'anonymous',
								},
							],
						},
					},
				}),
			},
			'../helpers/serverUrl': {
				cacheBust: x => `${x}?timestamp=1`,
				createDataUrl: (id, file) => `http://localhost:57143/tile/${id}/${file}`,
			},
		},
		{
			document: {
				createElement(tag) {
					const attrs = new Map();
					const el = {
						tag,
						attrs,
						setAttribute(k, v) {
							attrs.set(k, v);
						},
						remove() {},
					};
					return el;
				},
				head: {
					appendChild(node) {
						if (node.tag === 'link') links.push(node);
						else scripts.push(node);
					},
				},
			},
			console: { error() {}, warn() {}, info() {} },
		},
	).default;

	useMetaLoader();
	const cleanup = effects[0]();
	assert.equal(links.length, 1);
	assert.equal(
		links[0].attrs.get('href'),
		'http://localhost:57143/tile/widget_1/core/styles.css?timestamp=1',
	);
	assert.equal(scripts.length, 1);
	assert.equal(scripts[0].src, 'https://cdn.example.invalid/lib.js');
	assert.equal(scripts[0].attrs.has('onload'), false);
	assert.equal(scripts[0].attrs.get('integrity'), 'sha384-test');
	assert.equal(scripts[0].attrs.get('crossorigin'), 'anonymous');
	scripts[0].onload();
	await new Promise(resolve => setImmediate(resolve));
	cleanup();
});

test('overlay websocket stops reconnecting on 4001 auth failure and enforces UTF-8 byte cap', async () => {
	const compiled = ts.transpileModule(
		readFileSync(
			new URL('../src-overlay/src/hooks/useSlime2Websocket.ts', import.meta.url),
			'utf8',
		),
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;

	const target = new EventTarget();
	const effects = [];
	const timers = new Map();
	const sockets = [];
	let nextId = 0;
	class Socket {
		static CONNECTING = 0;
		static OPEN = 1;
		readyState = 0;
		bufferedAmount = 0;
		constructor() {
			sockets.push(this);
		}
		addEventListener() {}
		removeEventListener() {}
		open() {
			this.readyState = 1;
			this.onopen?.();
			this.onmessage?.({
				data: JSON.stringify({
					widgetId: 'widget_test',
					type: 'registered',
					data: {},
				}),
			});
		}
		send() {}
		close(code = 1006) {
			this.readyState = 3;
			this.onclose?.({ code });
		}
	}
	const exports = {};
	const slime2 = {};
	const deps = {
		'@tanstack/react-router': { useLoaderData: () => ({ widgetId: 'widget_test' }) },
		nanoid: { nanoid: () => `${++nextId}` },
		react: {
			useRef: v => ({ current: v }),
			useCallback: fn => fn,
			useEffect: fn => effects.push(fn),
		},
		'zod/mini': require('zod/mini'),
		'../helpers/serverUrl': { WEBSOCKET_BASE_URL: 'ws://localhost/test' },
		'../helpers/zodError': { default: e => { throw e; } },
	};
	vm.runInNewContext(compiled, {
		exports,
		slime2,
		WebSocket: Socket,
		URLSearchParams,
		TextEncoder,
		location: { hash: '#token=' + 'x'.repeat(48) },
		CustomEvent,
		addEventListener: target.addEventListener.bind(target),
		removeEventListener: target.removeEventListener.bind(target),
		dispatchEvent: target.dispatchEvent.bind(target),
		console: { info() {}, warn() {}, error() {} },
		setTimeout(fn, delay) {
			const id = ++nextId;
			timers.set(id, { fn, delay });
			return id;
		},
		clearTimeout(id) {
			timers.delete(id);
		},
		setInterval: () => ++nextId,
		clearInterval() {},
		require: name => deps[name],
	});
	exports.default(true);
	const cleanup = effects[0]();
	sockets[0].open();

	// 200,000 3-byte UTF-8 chars = 600,000 bytes (> 512 KiB) despite JS .length < 512 KiB
	await assert.rejects(
		slime2.request('test', { text: '€'.repeat(200_000) }),
		/connection budget/,
	);

	// 4001 auth failure must NOT schedule a reconnect timer
	timers.clear();
	sockets[0].close(4001);
	assert.equal(timers.size, 0);
	cleanup();
});

test('diagnostics redaction strips ws/wss tokens and credentials', () => {
	const { redactDiagnosticLog } = loadTs('src/helpers/diagnostics.ts');
	const out = redactDiagnosticLog(
		'connect wss://user:pass@events.example.invalid/v1?token=secret123#frag ws://localhost:57143/websocket',
	);
	assert(!out.includes('secret123'));
	assert(!out.includes('pass'));
	assert(out.includes('https://') === false);
	assert(out.includes('wss://events.example.invalid/v1'));
	assert(out.includes('[local URL omitted]'));
});

test('pluralmind validates numeric Twitch user IDs and bounds cache entries', async () => {
	const fetched = [];
	const mod = loadTs(
		'src/helpers/services/pluralmind.ts',
		{
			pluralmind: {
				ProxyType: { Prefix: 'prefix' },
				parseSystemMessage: () => null,
			},
			'@/helpers/random': { __esModule: true, default: {} },
			'../mock': { randomMockUser: () => ({}) },
			'./pronouns': { MOCK_PRONOUNS: [] },
		},
		{
			fetch: async url => {
				fetched.push(url);
				return { ok: false, status: 404, json: async () => null };
			},
			AbortSignal: { timeout: () => new AbortController().signal },
		},
	);

	assert.equal(
		await mod.getSystemProxiedMessage('twitch', '../admin', 'hello'),
		null,
	);
	assert.equal(fetched.length, 0);

	assert.equal(
		await mod.getSystemProxiedMessage('twitch', '123456', 'hello'),
		null,
	);
	assert.equal(fetched.length, 1);
	assert.equal(fetched[0], 'https://pluralmind.chat/api/v2/system/123456');

	// Cached negative 404 prevents duplicate fetches
	await mod.getSystemProxiedMessage('twitch', '123456', 'hello again');
	assert.equal(fetched.length, 1);
});

test('twitchAuth sends refresh_token in POST body and preserves existing refresh token when unrotated', async () => {
	const postCalls = [];
	let saved = { accessToken: 'old', refreshToken: 'keep-me', validatedAt: 0 };
	const http = {
		get: async () => {
			throw Object.assign(new Error('401'), {
				isAxiosError: true,
				response: { status: 401 },
			});
		},
		post: async (url, body, config) => {
			postCalls.push({ url, body, config });
			return { data: { access_token: 'fresh-access' } };
		},
	};
	const auth = loadTs('src/helpers/services/twitch/twitchAuth.ts', {
		axios: {
			__esModule: true,
			default: {
				create: () => http,
				isAxiosError: e => e?.isAxiosError === true,
			},
		},
		'../../json/accounts': {
			getTokens: async () => saved,
			setTokens: async (_, accessToken, refreshToken, extra) => {
				saved = { ...extra, accessToken, refreshToken, validatedAt: Date.now() };
				return saved;
			},
			deleteTokens() {},
		},
	});

	const next = await auth.default.getValidTokens('acc1');
	assert.equal(next.accessToken, 'fresh-access');
	assert.equal(next.refreshToken, 'keep-me');
	assert.equal(postCalls.length, 1);
	assert.equal(postCalls[0].config?.params, undefined);
	assert(postCalls[0].body instanceof URLSearchParams);
	assert.equal(postCalls[0].body.get('refresh_token'), 'keep-me');

	// Token belonging to a previous/different Twitch Client ID must trigger reauthorization cleanly
	const mismatchedHttp = {
		get: async () => ({
			data: { client_id: 'legacy-client-id', user_id: '42' },
		}),
		post: async () => {
			throw new Error('should not attempt refresh on mismatched client_id');
		},
	};
	const mismatchedAuth = loadTs('src/helpers/services/twitch/twitchAuth.ts', {
		axios: {
			__esModule: true,
			default: {
				create: () => mismatchedHttp,
				isAxiosError: e => e?.isAxiosError === true,
			},
		},
		'../../json/accounts': {
			getTokens: async () => ({
				accessToken: 'legacy-token',
				refreshToken: 'legacy-refresh',
				validatedAt: 0,
			}),
			setTokens: async () => {
				throw new Error('should not save mismatched token');
			},
			deleteTokens() {},
		},
	});
	await assert.rejects(
		mismatchedAuth.default.getValidTokens('acc-legacy'),
		mismatchedAuth.TwitchReauthorizationError,
	);
});

test('command bot resists placeholder expansion bomb, fixes blank triggers, follower gate, and request timeouts', async () => {
	const botSource = readFileSync(
		new URL('../resources/widgets/slime2_bot_commands/bot.js', import.meta.url),
		'utf8',
	);
	const posted = [];
	const timers = new Map();
	let nextTimer = 0;
	let listener;
	const api = vm.runInNewContext(
		botSource +
			'\n({ Widget, RequestMap, findEndIndex, followAgeCheck, sendRequest, messageListener })',
		{
			addEventListener(type, fn) {
				if (type === 'message') listener = fn;
			},
			postMessage(msg) {
				posted.push(msg);
			},
			console: { log() {}, debug() {}, info() {}, warn() {}, error() {} },
			setTimeout(fn, delay) {
				const id = ++nextTimer;
				timers.set(id, { fn, delay });
				return id;
			},
			clearTimeout(id) {
				timers.delete(id);
			},
		},
	);

	// Blank triggers must return null, never false
	assert.equal(api.findEndIndex('hello world', [''], ['']), null);

	// Follower age compares milliseconds against hours in ms
	const now = new Date('2026-01-02T00:00:00Z');
	const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
	const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
	assert.equal(api.followAgeCheck(tenMinAgo, now, 1), false);
	assert.equal(api.followAgeCheck(twoHoursAgo, now, 1), true);

	// Single-pass placeholder substitution prevents {1} -> {2}{2} amplification
	listener({
		data: {
			type: 'slime2:widget-accounts',
			data: {
				accounts: [
					{ id: 'read1', serviceId: 'broadcaster1' },
					{ id: 'bot1', serviceId: 'botuser1' },
				],
			},
		},
	});
	listener({
		data: {
			type: 'slime2:widget-values',
			data: {
				'commands-list': ['cmd1'],
				'cmd1.enabled': true,
				'cmd1.command': '!echo',
				'cmd1.reply': '{1} {2}',
				'cmd1.allowed-roles': ['follower'],
				'cmd1.follow-age': 1,
				'cmd1.user-cooldown': 0,
			},
		},
	});

	const handlePromise = listener({
		data: {
			type: 'slime2:twitch-event',
			data: {
				type: 'channel.chat.message',
				timestamp: now.toISOString(),
				mock: false,
				data: {
					broadcaster_user_id: 'broadcaster1',
					badges: [],
					message_id: 'msg-1',
					message: { text: '!echo {2}{2}{2} SAFE' },
					chatter_user_id: 'viewer-42',
					chatter_user_name: 'Viewer',
					chatter_user_login: 'viewer',
				},
			},
		},
	});
	await new Promise(resolve => setImmediate(resolve));
	const followReq = posted.find(
		m => m.type === 'slime2:request' && m.data.request_type === 'get-twitch-follow-date',
	);
	assert(followReq, 'follower gate should request follow date with chatter_user_id');
	assert.equal(followReq.data.payload.user_id, 'viewer-42');

	listener({
		data: {
			type: 'slime2:response',
			data: {
				type: 'get-twitch-follow-date',
				request_id: followReq.data.request_id,
				response: twoHoursAgo,
			},
		},
	});
	await handlePromise;

	const replyReq = posted.find(
		m => m.type === 'slime2:request' && m.data.request_type === 'post-twitch-chat-message',
	);
	assert(replyReq);
	assert.equal(replyReq.data.payload.message, '{2}{2}{2} SAFE');
	assert.equal(api.Widget.replyPromises.size, 1);
	const storedReply = api.Widget.replyPromises.values().next().value;
	assert.equal(typeof storedReply?.then, 'function');

	// RequestMap timeout cleans up unresolved requests
	const timedOut = api.sendRequest('test-timeout', {});
	const assertion = assert.rejects(timedOut, /timed out/);
	const timer = [...timers.values()].findLast(t => t.delay === 30000);
	assert(timer);
	timer.fn();
	await assertion;
	assert.equal(api.RequestMap.size, 1); // only replyReq remains
});

test('alert box returns on cleared user, prevents double-shift on re-entrant hideAlert, and guards null hide-words values', async () => {
	const alertSource = readFileSync(
		new URL('../resources/widgets/slime2_overlay_alert_box/script.js', import.meta.url),
		'utf8',
	);
	let resolveAnim;
	const makeEl = () => ({
		classList: {
			set: new Set(),
			value: '',
			add(...c) { c.forEach(x => this.set.add(x)); },
			remove(...c) { c.forEach(x => this.set.delete(x)); },
			toggle() {},
			forEach(fn) { this.set.forEach(fn); },
		},
		style: { setProperty() {} },
		setAttribute() {},
		removeAttribute() {},
		replaceChildren() {},
		pause() {},
		load() {},
		play: () => Promise.resolve(),
		volume: 0,
		currentTime: 0,
		getAnimations: () => [{ finished: new Promise(r => { resolveAnim = r; }) }],
	});
	const els = new Map([
		['alert', makeEl()],
		['audio', makeEl()],
		['video', makeEl()],
		['image', makeEl()],
		['message', makeEl()],
		['flood', makeEl()],
		['blur', makeEl()],
		['offset', makeEl()],
		['morph', makeEl()],
		['rounding-blur', makeEl()],
		['rounding-matrix', makeEl()],
	]);
	const api = vm.runInNewContext(
		alertSource +
			'\n({ Widget, handleAlerts, handleClearUser, playAlert, hideAlert, queueAlert })',
		{
			window: { slime2: { request: async () => null } },
			document: {
				getElementById(id) {
					if (id.endsWith('-template')) {
						return { tagName: 'TEMPLATE', content: {} };
					}
					return els.get(id);
				},
				importNode() {
					return { querySelector: () => ({ textContent: '' }) };
				},
			},
			addEventListener() {},
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
		},
	);

	// Nullish variable value with hide-words must not throw
	api.Widget.values.set('hide-words', ['', 'badword']);
	api.Widget.values.set('follow', []);
	assert.doesNotThrow(() =>
		api.handleAlerts('u1', 'follow', {
			'{username}': { value: 'good', accent: true },
			'{message}': { value: undefined },
		}),
	);

	// Cleared user in playAlert must return early without setting alertUserId
	api.handleClearUser({ target_user_id: 'banned-1' });
	let playedSecond = false;
	api.queueAlert(() => api.playAlert('banned-1', 'follow', 'a1', []));
	assert.equal(api.Widget.alertUserId, '');
	assert.equal(api.Widget.alertQueue.length, 0);

	// Re-entrant hideAlert({ immediate: true }) during exit animation must shift only once
	api.Widget.alertQueue.push(
		() => {},
		() => {
			playedSecond = true;
		},
	);
	const animatedHide = api.hideAlert({ immediate: false, useSoundFadeOut: false });
	await api.hideAlert({ immediate: true });
	resolveAnim();
	await animatedHide;
	assert.equal(playedSecond, true);
	assert.equal(api.Widget.alertQueue.length, 1);
});

test('chat box removes external colorjs CDN, handles selector-unsafe IDs, fixes FFZ 4x fallback, and tokenizes emotes', () => {
	const meta = JSON.parse(
		readFileSync(
			new URL('../resources/widgets/slime2_overlay_chat_box/config/meta.json', import.meta.url),
			'utf8',
		),
	);
	assert.deepEqual(meta.import.js, ['script.js']);

	const chatSource = readFileSync(
		new URL('../resources/widgets/slime2_overlay_chat_box/script.js', import.meta.url),
		'utf8',
	);
	const children = [];
	const makeMessage = (msgId, userId) => {
		const attrs = new Map([
			['data-message-id', msgId],
			['data-user-id', userId],
		]);
		const el = {
			getAttribute: k => attrs.get(k),
			querySelectorAll: () => [],
			remove() {
				const idx = children.indexOf(el);
				if (idx >= 0) children.splice(idx, 1);
			},
		};
		return el;
	};
	children.push(makeMessage("id'with]quotes", "user'1"));
	children.push(makeMessage('keep-me', 'user-2'));

	const api = vm.runInNewContext(
		chatSource +
			'\n({ Twitch, Widget, accessibleTextColor, buildFfzEmoteImageUrl, replaceEmoteLayer, buildTextFragments, handleChatMessageDelete, handleChatClearUserMessages })',
		{
			window: { slime2: {} },
			document: {
				getElementById(id) {
					if (id === 'widget') {
						return {
							querySelector() {
								throw new Error('querySelector should not be called with untrusted IDs');
							},
							querySelectorAll(sel) {
								assert.equal(sel, '.message');
								return [...children];
							},
						};
					}
					return { tagName: 'TEMPLATE', content: id };
				},
				importNode(id) {
					const text = { textContent: '' };
					const anim = { src: '', dataset: {} };
					const stat = { src: '', dataset: {} };
					return {
						id,
						text,
						anim,
						stat,
						querySelector(sel) {
							if (sel === '.text') return text;
							if (sel === '.emote.animated') return anim;
							if (sel === '.emote.static') return stat;
							return text;
						},
					};
				},
			},
			URL,
			addEventListener() {},
		},
	);

	// Local accessibleTextColor works without global Color and handles invalid inputs
	assert.match(api.accessibleTextColor('#112233', 'black'), /^#[0-9a-f]{6}$/);
	assert.match(api.accessibleTextColor('#eeeeee', 'white'), /^#[0-9a-f]{6}$/);
	assert.equal(api.accessibleTextColor('not-a-color', 'black'), 'not-a-color');

	// FFZ 4x missing must fall back to 2x / 1x instead of undefined
	assert.equal(
		api.buildFfzEmoteImageUrl({ '1': 'https://cdn.example.invalid/1', '2': 'https://cdn.example.invalid/2', '4': null }),
		'https://cdn.example.invalid/2',
	);

	// Selector-unsafe IDs delete safely without throwing or touching other messages
	api.handleChatMessageDelete({ message_id: "id'with]quotes" });
	assert.equal(children.length, 1);
	assert.equal(children[0].getAttribute('data-message-id'), 'keep-me');

	// Token-map + complex emote regex matches both normal and punctuated emotes
	api.replaceEmoteLayer(api.Twitch, 'seventv', [
		{
			name: 'Kappa',
			srcAnimated: 'https://cdn.example.invalid/kappa.webp',
			srcStatic: 'https://cdn.example.invalid/kappa_s.webp',
		},
		{
			name: 'Mr.Destructoid',
			srcAnimated: 'https://cdn.example.invalid/mr.webp',
			srcStatic: 'https://cdn.example.invalid/mr_s.webp',
		},
	]);
	const fragments = api.buildTextFragments(
		{ type: 'text', text: 'hi Kappa! Mr.Destructoid, KappaKappa' },
		'twitch',
	);
	assert.equal(fragments.filter(f => f.id === 'emote-fragment-template').length, 2);
	assert.equal(fragments[1].anim.src, 'https://cdn.example.invalid/kappa.webp');
	assert.equal(fragments[1].stat.src, '');
	assert.equal(fragments[1].stat.dataset.emoteSrc, 'https://cdn.example.invalid/kappa_s.webp');
	assert.equal(fragments[3].anim.src, 'https://cdn.example.invalid/mr.webp');
});

test('useAccountsDispatch keeps callback references stable across re-renders when dispatch is unchanged', () => {
	const hooks = [];
	let hookIndex = 0;
	const depsChanged = (prev, next) =>
		!prev ||
		!next ||
		prev.length !== next.length ||
		next.some((value, i) => !Object.is(value, prev[i]));
	const dispatch = () => {};
	const { useAccountsDispatch } = loadTs(
		'src/contexts/accounts/useAccountsDispatch.ts',
		{
			react: {
				createContext: v => ({ _default: v }),
				useContext: () => dispatch,
				useCallback(fn, deps) {
					const idx = hookIndex++;
					const prev = hooks[idx];
					if (prev && !depsChanged(prev.deps, deps)) return prev.value;
					hooks[idx] = { value: fn, deps };
					return fn;
				},
				useMemo(factory, deps) {
					const idx = hookIndex++;
					const prev = hooks[idx];
					if (prev && !depsChanged(prev.deps, deps)) return prev.value;
					const value = factory();
					hooks[idx] = { value, deps };
					return value;
				},
			},
			'@/helpers/json/accounts': {
				deleteTokens: async () => {},
				saveAccounts: async () => {},
			},
		},
	);

	hookIndex = 0;
	const first = useAccountsDispatch();
	hookIndex = 0;
	const second = useAccountsDispatch();

	assert.equal(second, first);
	assert.equal(second.addAccount, first.addAccount);
	assert.equal(second.removeAccount, first.removeAccount);
	assert.equal(second.setDefaultAccount, first.setDefaultAccount);
	assert.equal(second.slotAccount, first.slotAccount);
	assert.equal(second.copyWidgetAccounts, first.copyWidgetAccounts);
});

test('TwitchAuthPage completes authorization across state-triggered re-renders and cancels only on unmount', async () => {
	const source = readFileSync(
		new URL(
			'../src/components/dialog/AuthenticationDialog/TwitchAuthPage.tsx',
			import.meta.url,
		),
		'utf8',
	);
	const compiled = ts.transpileModule(source, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
			jsx: ts.JsxEmit.ReactJSX,
		},
	}).outputText;

	const safeLog = loadTs('src/helpers/safeLog.ts');

	function createHarness({ unmountDuringValidate = false } = {}) {
		const states = [];
		const refs = [];
		const effects = [];
		let stateIdx = 0;
		let refIdx = 0;
		let effectIdx = 0;
		let rendering = false;
		let needsRender = false;
		let unmounted = false;

		const timers = new Map();
		let nextTimer = 0;
		let pollCalls = 0;
		const savedTokens = [];
		const addedAccounts = [];
		const setAccountIds = [];
		const setPages = [];
		let resolveValidate;

		const depsChanged = (prev, next) =>
			!prev ||
			!next ||
			prev.length !== next.length ||
			next.some((value, i) => !Object.is(value, prev[i]));

		const exports = {};
		const mocks = {
			'react/jsx-runtime': {
				jsx: (type, props) => ({ type, props }),
				jsxs: (type, props) => ({ type, props }),
			},
			react: {
				useState(initial) {
					const idx = stateIdx++;
					if (!(idx in states)) {
						states[idx] =
							typeof initial === 'function' ? initial() : initial;
					}
					const setState = next => {
						if (unmounted) return;
						const value =
							typeof next === 'function' ? next(states[idx]) : next;
						if (Object.is(states[idx], value)) return;
						states[idx] = value;
						scheduleRender();
					};
					return [states[idx], setState];
				},
				useRef(initial) {
					const idx = refIdx++;
					if (!(idx in refs)) refs[idx] = { current: initial };
					return refs[idx];
				},
				useEffect(fn, deps) {
					const idx = effectIdx++;
					effects[idx] = {
						...(effects[idx] ?? {}),
						pendingFn: fn,
						pendingDeps: deps,
					};
				},
			},
			axios: {
				__esModule: true,
				default: {
					isAxiosError: err => err?.isAxiosError === true,
				},
			},
			'@headlessui/react': {
				Description: 'div',
				Field: 'div',
				Input: 'input',
				Label: 'label',
			},
			'@tauri-apps/plugin-clipboard-manager': {
				writeText: async () => {},
			},
			'@/components/ExternalLink': { __esModule: true, default: 'a' },
			'@/components/svg/DoubleSquareSvg': { __esModule: true, default: 'svg' },
			'../DialogButton/DialogCancelButton': {
				__esModule: true,
				default: 'button',
			},
			'@/contexts/accounts/useAccounts': {
				__esModule: true,
				default: () => ({}),
			},
			// Return fresh callbacks every render to prove TwitchAuthPage never cancels polling on re-render.
			'@/contexts/accounts/useAccountsDispatch': {
				useAccountsDispatch: () => ({
					addAccount: account => addedAccounts.push(account),
				}),
			},
			'@/contexts/pages/usePage': {
				usePage: () => ({
					setPage: page => setPages.push(page),
				}),
			},
			'@/contexts/pages/usePageContext': {
				usePageContext: () => ({
					type: 'read',
					setAccountId: id => setAccountIds.push(id),
				}),
			},
			'@/helpers/json/accounts': {
				generateAccountId: (service, type, id) => `${service}_${type}_${id}`,
				setTokens: async (accountId, accessToken, refreshToken) => {
					savedTokens.push({ accountId, accessToken, refreshToken });
				},
			},
			'@/helpers/safeLog': safeLog,
			'@/helpers/services/twitch/twitchAuth': {
				__esModule: true,
				default: {
					startDCF: async () => ({
						data: {
							device_code: 'dev-code-1',
							user_code: 'ABCD-1234',
							verification_uri: 'https://www.twitch.tv/activate',
							expires_in: 1800,
							interval: 5,
						},
					}),
					obtainDCFTokens: async () => {
						pollCalls += 1;
						if (pollCalls === 1) {
							throw Object.assign(new Error('pending'), {
								isAxiosError: true,
								response: {
									status: 400,
									data: { message: 'authorization_pending' },
								},
							});
						}
						return {
							data: {
								access_token: 'tok-access',
								refresh_token: 'tok-refresh',
								scope: ['user:read:chat'],
							},
						};
					},
					validateAccessToken: async () =>
						await new Promise(resolve => {
							resolveValidate = () =>
								resolve({ data: { user_id: '12345' } });
						}),
				},
			},
			'@/helpers/services/twitch/twitchApi': {
				__esModule: true,
				default: {
					getUser: async () => ({
						data: {
							data: [
								{
									login: 'streamer',
									display_name: 'Streamer',
									profile_image_url: 'https://cdn.example.invalid/avatar.png',
								},
							],
						},
					}),
				},
			},
		};

		vm.runInNewContext(compiled, {
			exports,
			module: { exports },
			Date,
			Error,
			Math,
			console: { error() {}, warn() {}, info() {}, debug() {} },
			setTimeout(fn, delay) {
				const id = ++nextTimer;
				timers.set(id, { fn, delay });
				return id;
			},
			clearTimeout(id) {
				timers.delete(id);
			},
			require: name => mocks[name],
		});

		function render() {
			if (unmounted) return;
			rendering = true;
			needsRender = false;
			stateIdx = 0;
			refIdx = 0;
			effectIdx = 0;
			exports.default();
			rendering = false;

			for (const entry of effects) {
				if (!entry) continue;
				if (!entry.initialized || depsChanged(entry.deps, entry.pendingDeps)) {
					entry.cleanup?.();
					entry.deps = entry.pendingDeps;
					entry.initialized = true;
					entry.cleanup = entry.pendingFn();
				}
			}

			if (needsRender && !unmounted) render();
		}

		function scheduleRender() {
			if (rendering) {
				needsRender = true;
			} else {
				render();
			}
		}

		function unmount() {
			unmounted = true;
			for (const entry of effects) {
				entry?.cleanup?.();
			}
		}

		async function flushMicrotasks() {
			for (let i = 0; i < 6; i++) {
				await new Promise(resolve => setImmediate(resolve));
			}
		}

		async function runNextTimer() {
			const first = timers.entries().next().value;
			assert(first, 'expected scheduled poll timer');
			const [id, { fn }] = first;
			timers.delete(id);
			fn();
			await flushMicrotasks();
		}

		return {
			render,
			unmount,
			flushMicrotasks,
			runNextTimer,
			resolveValidate: () => resolveValidate?.(),
			get pollCalls() {
				return pollCalls;
			},
			savedTokens,
			addedAccounts,
			setAccountIds,
			setPages,
			timers,
			unmountDuringValidate,
		};
	}

	// Happy path: authorization succeeds even though setActivating(false) + setFetchingUser(true)
	// re-renders TwitchAuthPage with brand-new callback references while validateAccessToken is in flight.
	const happy = createHarness();
	happy.render();
	await happy.flushMicrotasks();
	assert.equal(happy.timers.size, 1);

	// Poll 1: authorization_pending -> schedules another poll
	await happy.runNextTimer();
	assert.equal(happy.pollCalls, 1);
	assert.equal(happy.timers.size, 1);

	// Poll 2: obtainDCFTokens succeeds -> re-renders into fetchingUser while validateAccessToken awaits
	await happy.runNextTimer();
	assert.equal(happy.pollCalls, 2);
	assert.equal(happy.timers.size, 0);

	happy.resolveValidate();
	await happy.flushMicrotasks();

	assert.equal(happy.savedTokens.length, 1);
	assert.equal(happy.savedTokens[0].accountId, 'twitch_read_12345');
	assert.equal(happy.addedAccounts.length, 1);
	assert.equal(happy.addedAccounts[0].username, 'streamer');
	assert.deepEqual(happy.setAccountIds, ['twitch_read_12345']);
	assert.deepEqual(happy.setPages, ['success']);
	happy.unmount();

	// Unmount path: cancelling the dialog mid-validation prevents mutating account state
	const cancelled = createHarness({ unmountDuringValidate: true });
	cancelled.render();
	await cancelled.flushMicrotasks();
	await cancelled.runNextTimer();
	await cancelled.runNextTimer();
	cancelled.unmount();
	cancelled.resolveValidate();
	await cancelled.flushMicrotasks();
	assert.equal(cancelled.savedTokens.length, 0);
	assert.equal(cancelled.addedAccounts.length, 0);
	assert.deepEqual(cancelled.setPages, []);
});
