import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { fixture } from './helpers/fixtures.mjs';
import { loadTs } from './helpers/load-ts.mjs';

function widgetHarness() {
	const sent = [],
		bot = [];
	const api = loadTs(
		'src/helpers/widgetMessage.ts',
		{
			'@/contexts/widget_setting_parent/useWidgetValueKey': {},
			'./commands': {
				sendWebsocketMessage: async (message, channel) =>
					sent.push({ message: JSON.parse(message), channel }),
			},
			'./json/widgetValues': { DEFAULT_VOLUME: 0.2 },
			'./media': {},
		},
		{
			dispatchEvent: event => bot.push(event),
			CustomEvent: class {
				constructor(type, options) {
					this.type = type;
					this.detail = options.detail;
				}
			},
		},
	);
	return { api, sent, bot };
}

test('AltStream fixtures normalize emotes, stickers, replies, highlights, moderation and community events', async () => {
	const altstreamEmotesMod = loadTs(
		'src/helpers/services/emotes/altstream.ts',
		{
			axios: { create: () => ({}) },
			'../requestCache': { createCachedJsonGet: () => async () => ({}) },
		},
	);
	const eventsMod = loadTs(
		'src/helpers/services/altstream/altstreamEvents.ts',
	);

	const data = fixture('altstream');
	const catalog = altstreamEmotesMod.normalizeAltStreamEmoteCatalog(
		data.emotes,
	);
	assert.equal(catalog.length, 2);
	assert.deepEqual(
		JSON.parse(
			JSON.stringify(catalog.map(e => [e.id, e.name, e.srcAnimated])),
		),
		[
			[
				'101',
				':FixtureWave:',
				'https://altstream.online/api/media/stickers/fixture_wave.gif',
			],
			[
				'102',
				':FixtureHeart:',
				'https://cdn.example.invalid/emotes/heart.webp',
			],
		],
	);

	const emoteMap = new Map(catalog.map(e => [e.name, e]));
	const normalized = data.events
		.map(event =>
			eventsMod.parseAltStreamSseMessage(JSON.stringify(event), emoteMap),
		)
		.filter(Boolean);

	// 8 supported valid events; missing-author and unrecognized event are dropped.
	assert.equal(normalized.length, 8);

	const [first, stickerMsg, reply, highlight, del, clear, follow, tip] =
		normalized;

	assert.equal(first.id, '10492819');
	assert.equal(first.type, 'message');
	assert.equal(first.timestamp, '2026-01-01T00:00:00.000Z');
	assert.equal(
		first.data.chatter_user_id,
		'360143a9-2db5-433b-a196-89eb0288a3ca',
	);
	assert.equal(first.data.color, '#38bdf8');
	assert.equal(first.data.pronouns, 'They/Them');
	assert.equal(first.data.message_type, 'user_intro');
	assert.equal(
		first.data.user_channel_badge_image,
		'https://altstream.online/api/media/badges/tier2.webp',
	);
	assert.equal(first.data.badges[0].image_url, first.data.user_channel_badge_image);
	assert.deepEqual(JSON.parse(JSON.stringify(first.data.message.fragments)), [
		{ type: 'text', text: 'Hi ' },
		{
			type: 'emote',
			text: ':FixtureWave:',
			emote: {
				id: '101',
				name: 'FixtureWave',
				url: 'https://altstream.online/api/media/stickers/fixture_wave.gif',
			},
		},
		{ type: 'text', text: ' chat!' },
	]);

	assert.equal(stickerMsg.data.chatter_user_id, '147997363779141632');
	assert.equal(stickerMsg.data.message.text, ':FixtureSit:');
	assert.deepEqual(
		JSON.parse(JSON.stringify(stickerMsg.data.message.fragments)),
		[
			{
				type: 'emote',
				text: ':FixtureSit:',
				emote: {
					id: 'FixtureSit',
					name: 'FixtureSit',
					url: 'https://altstream.online/api/media/stickers/fixture_sit.webp',
				},
			},
		],
	);

	assert.equal(reply.type, 'reply');
	assert.equal(reply.data.message_type, 'reply');
	assert.equal(reply.data.reply.message_id, '10492819');

	assert.equal(highlight.type, 'highlight');
	assert.equal(highlight.data.message_type, 'highlight');
	assert.equal(highlight.data.redemption.reward_name, 'Highlight Message');

	assert.equal(del.type, 'delete');
	assert.equal(del.data.message_id, '10492819');
	assert.equal(clear.type, 'clear');
	assert.equal(follow.type, 'follow');
	assert.equal(follow.data.followed_by.id, '147997363779141632');
	assert.equal(tip.type, 'tip');
	assert.equal(tip.data.kofi.amount, '5.00');

	const h = widgetHarness();
	for (const event of normalized) {
		await h.api.sendAltStreamEvent(
			'altstream_read_fixture',
			'left',
			event.id,
			event.type,
			event.timestamp,
			event.data,
		);
	}
	assert.equal(h.sent.length, normalized.length);
	assert.equal(h.bot.length, normalized.length);
	assert.equal(h.sent[0].message.type, 'altstream-event');
	assert.equal(h.sent[0].channel, 'widget_left');
	assert.equal(h.sent[0].message.data.account_id, 'altstream_read_fixture');
});

test('AltStream credentials are redacted from logs and diagnostics', () => {
	const safeLog = loadTs('src/helpers/safeLog.ts');
	const diagnostics = loadTs('src/helpers/diagnostics.ts');
	const botToken = 'as_bot_fixture999888777';
	const line = `Header x-bot-token=${botToken} Authorization: Bearer ${botToken} {"botToken":"${botToken}"}`;
	const cleaned = safeLog.safeLogText(line);
	assert(!cleaned.includes(botToken));
	assert(cleaned.includes('[REDACTED]'));
	const report = diagnostics.buildDiagnostics('1.6.1', {}, {}, line);
	assert(!JSON.stringify(report).includes(botToken));
});

test('AltStream linked accounts preserve exact IDs and reject ownership conflicts', () => {
	const editor = loadTs('src/helpers/accountLinkEditor.ts');
	const fields = {
		idField: 'viewer',
		accountsField: 'identities',
		platformField: 'site',
		accountField: 'uid',
	};
	const rows = editor.readLinkedIdentities(
		[
			{
				viewer: 'sample',
				identities: [
					{
						site: 'altstream',
						uid: '360143a9-2db5-433b-a196-89eb0288a3ca',
					},
				],
			},
		],
		fields,
	);
	assert.equal(
		rows[0].accounts[0].account,
		'360143a9-2db5-433b-a196-89eb0288a3ca',
	);
	assert.throws(
		() =>
			editor.writeLinkedIdentities(
				[
					...rows,
					{ id: 'other', accounts: rows[0].accounts, original: {} },
				],
				fields,
			),
		/already linked/,
	);
});

test('AltStream simulation dispatches mock events without bot replies', async () => {
	const sent = [];
	const sim = loadTs('src/helpers/simulator.ts', {
		'./widgetMessage': {
			sendAltStreamEvent: async (...args) => sent.push(args),
		},
		'./services/youtube/youtubeChatReader': {
			abortableDelay: async () => {},
		},
	});
	for (const kind of ['chat', 'emote', 'sticker', 'highlight', 'redemption', 'tip']) {
		await sim.simulateBurst({
			platform: 'altstream',
			kind,
			name: 'Sample Viewer',
			text: 'Hello AltStream!',
			widgetIds: ['overlay-1'],
			count: 1,
			interval: 100,
			signal: new AbortController().signal,
			onProgress() {},
		});
	}
	assert.equal(sent.length, 6);
	assert(sent.every(args => args.at(-2) === true && args.at(-1) === false));
	assert.equal(sent[0][3], 'message');
	assert.equal(sent[2][5].sticker.name, 'sampleSticker');
	assert.equal(sent[3][3], 'highlight');
	assert.equal(sent[4][3], 'redemption');
	assert.equal(sent[5][3], 'tip');
});

test('built-in chat box loads AltStream emotes and handles AltStream messages, badges, delete and clear', async () => {
	const source = readFileSync(
		new URL(
			'../resources/widgets/slime2_overlay_chat_box/script.js',
			import.meta.url,
		),
		'utf8',
	);
	const listeners = new Map();
	const requests = [];
	const api = vm.runInNewContext(
		source +
			'\n({ Widget, AltStream, buildBadges, buildEmoteFragment, buildTextFragments, altstreamEventListener })',
		{
			window: {
				slime2: {
					request(type, data) {
						return new Promise(resolve => {
							requests.push({ type, data, resolve });
						});
					},
				},
			},
			document: {
				getElementById(id) {
					if (id === 'widget') {
						return {
							querySelector() {
								return null;
							},
							querySelectorAll() {
								return [];
							},
						};
					}
					return { tagName: 'TEMPLATE', content: id };
				},
				importNode(id) {
					const attrs = new Map();
					const img = {
						setAttribute(k, v) {
							attrs.set(k, v);
						},
						getAttribute(k) {
							return attrs.get(k);
						},
						src: '',
					};
					const text = { textContent: '' };
					return {
						id,
						img,
						text,
						querySelector(sel) {
							if (sel === '.badge') return img;
							if (sel === '.text') return text;
							if (sel.includes('.emote')) return img;
							return img;
						},
					};
				},
			},
			URL,
			addEventListener(type, handler) {
				listeners.set(type, handler);
			},
		},
	);

	const assignPromise = listeners.get('slime2:widget-accounts')({
		detail: {
			accounts: [
				{
					id: 'altstream_read_1',
					service: 'altstream',
					serviceId: '360143a9-2db5-433b-a196-89eb0288a3ca',
				},
			],
		},
	});
	assert.equal(requests.length, 1);
	assert.equal(requests[0].type, 'get-altstream-emotes');
	requests[0].resolve([
		{
			id: '101',
			name: ':FixtureWave:',
			srcAnimated: 'https://cdn.example.invalid/wave.gif',
			srcStatic: 'https://cdn.example.invalid/wave.gif',
		},
	]);
	await assignPromise;
	assert.equal(api.AltStream.thirdPartyEmotes.has(':FixtureWave:'), true);

	const safeBadges = api.buildBadges(
		[
			{ image_url: 'https://cdn.example.invalid/badge.webp' },
			{ image_url: 'javascript:alert(1)' },
		],
		'altstream',
	);
	assert.equal(safeBadges.length, 1);
	assert.equal(
		safeBadges[0].img.getAttribute('src'),
		'https://cdn.example.invalid/badge.webp',
	);

	const emoteOk = api.buildEmoteFragment(
		{
			type: 'emote',
			text: ':FixtureWave:',
			emote: { id: '101', url: 'https://cdn.example.invalid/wave.gif' },
		},
		'altstream',
	);
	assert.equal(emoteOk.id, 'emote-fragment-template');
	assert.equal(emoteOk.img.src, 'https://cdn.example.invalid/wave.gif');

	const emoteBlocked = api.buildEmoteFragment(
		{
			type: 'emote',
			text: ':Bad:',
			emote: { id: 'bad', url: 'http://cdn.example.invalid/bad.gif' },
		},
		'altstream',
	);
	assert.equal(emoteBlocked.id, 'text-fragment-template');
	assert.equal(emoteBlocked.text.textContent, ':Bad:');

	api.altstreamEventListener({
		detail: {
			type: 'delete',
			timestamp: '2026-01-01T00:00:20.000Z',
			data: { message_id: '10492819' },
		},
	});
	assert.equal(api.Widget.messagesDeleted.has('10492819'), true);

	api.altstreamEventListener({
		detail: {
			type: 'clear',
			timestamp: '2026-01-01T00:00:25.000Z',
			data: {},
		},
	});
	assert.equal(
		api.Widget.lastChatClear.toISOString(),
		'2026-01-01T00:00:25.000Z',
	);
});
