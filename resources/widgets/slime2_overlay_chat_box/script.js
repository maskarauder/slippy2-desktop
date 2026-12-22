'use strict';

// Globals
// ***************************************************************************
const slime2 = window.slime2;

const EPOCH_DATE = new Date(0);

// for feColorMatrix
const IDENTITY_COLOR_MATRIX = [
	'1 0 0 0 0',
	'0 1 0 0 0',
	'0 0 1 0 0',
	'0 0 0 1 0',
];
const ALPHA_MULTIPLY_COLOR_MATRIX = [
	'1 0 0 0 0',
	'0 1 0 0 0',
	'0 0 1 0 0',
	'0 0 0 30 0',
];

const Widget = {
	connected: true,
	readAccounts: {
		twitch: { id: '' },
		youtube: { id: '' },
		tiktok: { id: '' },
		altstream: { id: '' },
	},
	values: new Map(),
	messagesDeleted: new Set(),
	usersCleared: new Map(),
	lastChatClear: EPOCH_DATE,
	lastPlayedSound: EPOCH_DATE,
};

const Twitch = {
	badges: new Map(),
	cheermotes: new Map(),
	...createEmoteCatalog(),
};

const YouTube = createEmoteCatalog();
const AltStream = createEmoteCatalog();

function createEmoteCatalog() {
	return {
		generation: 0,
		sevenTvRevision: -1,
		emoteLayers: {
			youtube: new Map(),
			altstream: new Map(),
			bttv: new Map(),
			ffz: new Map(),
			seventv: new Map(),
		},
		thirdPartyEmotes: new Map(),
	};
}

const NO_THIRD_PARTY_EMOTES = new Map();
const GIF_IMAGE_CLEANUP = new WeakMap();
const IMAGE_LOAD_TIMEOUT = 5000;

// Listeners
// ***************************************************************************

addEventListener('slime2:widget-values', widgetValuesListener);
addEventListener('slime2:widget-accounts', widgetAccountsListener);
addEventListener('slime2:twitch-event', twitchEventListener);
addEventListener('slime2:youtube-event', youtubeEventListener);
addEventListener('slime2:tiktok-event', tiktokEventListener);
addEventListener('slime2:altstream-event', altstreamEventListener);
addEventListener('slime2:emote-catalog-update', emoteCatalogUpdateListener);
addEventListener('slime2:connected', widgetConnectedListener);
addEventListener('slime2:disconnected', widgetDisconnectedListener);

function replaceEmoteLayer(catalog, provider, emotes, nameKey = 'name') {
	// Missing/failed refreshes retain the last known provider catalog.
	if (!Array.isArray(emotes)) return;
	const layer = new Map();
	for (const emote of emotes) {
		if (typeof emote?.[nameKey] !== 'string' || !emote[nameKey]) continue;
		layer.set(emote[nameKey], { type: provider, data: emote });
	}
	catalog.emoteLayers[provider] = layer;
	// A replacement removes old aliases and reveals overridden providers.
	// Only future messages use this lookup; displayed message DOM is unchanged.
	catalog.thirdPartyEmotes = new Map([
		...catalog.emoteLayers.youtube,
		...catalog.emoteLayers.altstream,
		...catalog.emoteLayers.bttv,
		...catalog.emoteLayers.ffz,
		...catalog.emoteLayers.seventv,
	]);
}

function applySevenTvCatalog(catalog, emotes, revision) {
	if (
		!Array.isArray(emotes) ||
		!emotes.every(
			emote =>
				typeof emote?.name === 'string' &&
				emote.name.length > 0 &&
				typeof emote.srcAnimated === 'string' &&
				emote.srcAnimated.length > 0 &&
				typeof emote.srcStatic === 'string' &&
				emote.srcStatic.length > 0,
		) ||
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		revision <= catalog.sevenTvRevision
	)
		return;
	catalog.sevenTvRevision = revision;
	replaceEmoteLayer(catalog, 'seventv', emotes);
}

function emoteCatalogUpdateListener(event) {
	const data = event.detail;
	if (
		!Widget.connected ||
		data?.provider !== 'seventv' ||
		!['twitch', 'youtube'].includes(data.platform) ||
		!data.account_id ||
		Widget.readAccounts[data.platform].id !== data.account_id
	)
		return;
	applySevenTvCatalog(
		data.platform === 'twitch' ? Twitch : YouTube,
		data.emotes,
		data.revision,
	);
}

function invalidateEmoteCatalog(catalog, clear = true) {
	catalog.generation++;
	catalog.sevenTvRevision = -1;
	if (!clear) return;
	for (const provider of Object.keys(catalog.emoteLayers)) {
		catalog.emoteLayers[provider] = new Map();
	}
	catalog.thirdPartyEmotes = new Map();
}

function widgetDisconnectedListener() {
	Widget.connected = false;
	// Old in-flight responses must not survive a local app connection reset.
	invalidateEmoteCatalog(Twitch, false);
	invalidateEmoteCatalog(YouTube, false);
	invalidateEmoteCatalog(AltStream, false);
}

async function widgetConnectedListener() {
	Widget.connected = true;
	await Promise.all([
		loadTwitchAccountAssets(Widget.readAccounts.twitch, true),
		loadYouTubeAccountAssets(Widget.readAccounts.youtube, true),
		loadAltStreamAccountAssets(Widget.readAccounts.altstream, true),
	]);
}

function widgetValuesListener(event) {
	Widget.values = new Map(Object.entries(event.detail));

	const widgetElement = document.getElementById('widget');

	// use in CSS as var(--custom-[cssVarName])
	function setCustomCSS(cssVarName, value) {
		widgetElement.style.setProperty(`--custom-${cssVarName}`, value);
	}

	function addClass(...classes) {
		widgetElement.classList.add(...classes);
	}

	function removeClass(...classes) {
		widgetElement.classList.remove(...classes);
	}

	function toggleClass(className, force) {
		widgetElement.classList.toggle(className, force);
	}

	function removeClassesWithPrefix(...classPrefixes) {
		const classes = [];
		widgetElement.classList.forEach(widgetClass => {
			classPrefixes.forEach(prefix => {
				if (widgetClass.startsWith(prefix)) {
					classes.push(widgetClass);
				}
			});
		});
		removeClass(...classes);
	}

	// text settings
	[
		// quotation marks around font name is necessary
		// to handle font names that contain spaces
		['font-name', `"${Widget.values.get('font-name') ?? 'Inter'}"`],
		['font-size', `${Widget.values.get('font-size') ?? 14}px`],
		['font-weight', Widget.values.get('font-weight') ?? 'normal'],
		['max-width', `${Widget.values.get('max-width') ?? 500}px`],
		['line-clamp', Widget.values.get('max-lines') ?? 4],
		['message-color', Widget.values.get('message-color') ?? 'white'],
		[
			'username-color',
			Widget.values.get('custom-username-color') ?? 'white',
		],
		[
			'username-font-name',
			`"${Widget.values.get('custom-username-font-name') ?? 'Inter'}"`,
		],
		[
			'username-font-weight',
			Widget.values.get('custom-username-font-weight') ?? 'bold',
		],
		[
			'username-font-size',
			`${Widget.values.get('custom-username-font-size') ?? 14}px`,
		],
		['gap', `${Widget.values.get('gap') ?? 8}px`],
	].forEach(([cssVarName, value]) => {
		setCustomCSS(cssVarName, value);
	});

	[
		['customize-user', Widget.values.get('customize-user') ?? false],
		[
			'message-below-user',
			Widget.values.get('message-below-user') ?? false,
		],
	].forEach(([className, value]) => {
		toggleClass(className, value);
	});

	removeClassesWithPrefix('username-color');
	addClass(`username-color_${Widget.values.get('username-color')}`);

	// shadow settings

	toggleClass('use-shadow', Widget.values.get('use-shadow') ?? false);

	[
		['flood', 'flood-color', 'shadow-color'],
		['blur', 'stdDeviation', 'shadow-blur'],
		['offset', 'dx', 'shadow-offset-x'],
		['offset', 'dy', 'shadow-offset-y'],
	].forEach(([id, attributeName, settingId]) => {
		document
			.getElementById(id)
			.setAttribute(attributeName, Widget.values.get(settingId) ?? 0);
	});

	const shadowSpread = Widget.values.get('shadow-spread') ?? 0;
	const useRounding = shadowSpread > 1; // apply rounding when spread is 2+
	const colorMatrix = useRounding
		? ALPHA_MULTIPLY_COLOR_MATRIX
		: IDENTITY_COLOR_MATRIX;
	[
		// using rounding effectively adds 2px, so subtract that when used
		['morph', 'radius', useRounding ? shadowSpread - 2 : shadowSpread],
		['rounding-blur', 'stdDeviation', useRounding ? 1 : 0],
		['rounding-matrix', 'values', colorMatrix.join(' ')],
	].forEach(([id, attributeName, value]) => {
		document.getElementById(id).setAttribute(attributeName, value);
	});

	// background settings

	[
		['bg-color', Widget.values.get('background-color') ?? 'transparent'],
		['border-color', Widget.values.get('border-color') ?? 'transparent'],
		['border-width', `${Widget.values.get('border-width') ?? 0}px`],
		['border-radius', `${Widget.values.get('border-radius') ?? 0}px`],
		[
			'padding-horizontal',
			`${Widget.values.get('padding-horizontal') ?? 0}px`,
		],
		['padding-vertical', `${Widget.values.get('padding-vertical') ?? 0}px`],
	].forEach(([cssVarName, value]) => {
		setCustomCSS(cssVarName, value);
	});

	// position settings

	removeClassesWithPrefix('arrangement', 'vertical', 'horizontal');
	addClass(
		`arrangement_${Widget.values.get('arrangement') ?? 'vertical'}`,
		`vertical_${Widget.values.get('vertical-flow') ?? 'to-top'}`,
		`vertical_${Widget.values.get('vertical-align') ?? 'left'}`,
		`horizontal_${Widget.values.get('horizontal-flow') ?? 'to-left'}`,
		`horizontal_${Widget.values.get('horizontal-align') ?? 'top'}`,
	);

	// badge settings

	[
		['badge-display', Widget.values.get('hide-badges') ? 'none' : 'inline'],
		['badge-size', Widget.values.get('badge-size') ?? 1.25],
	].forEach(([cssVarName, value]) => {
		setCustomCSS(cssVarName, value);
	});

	// pronoun settings

	setCustomCSS(
		'pronoun-display',
		Widget.values.get('pronouns-display') === 'hidden' ? 'none' : 'inline',
	);
	setCustomCSS(
		'pronoun-transform',
		Widget.values.get('pronouns-display') ?? 'lowercase',
	);

	// plurality settings

	[
		['use-plurality', Widget.values.get('plurality-support') ?? true],
		[
			'plurality-show-usernames',
			Widget.values.get('plurality-show-usernames') ?? false,
		],
	].forEach(([className, value]) => {
		toggleClass(className, value);
	});

	// localized settings

	toggleClass(
		'localized-show-usernames',
		Widget.values.get('localized-show-usernames') ?? false,
	);

	// emote settings
	[
		['use-static-emotes', Widget.values.get('use-static-emotes') ?? false],
		[
			'use-dynamic-emote-sizing',
			Widget.values.get('use-dynamic-emote-sizing') ?? true,
		],
		[
			'single-emote-new-line',
			Widget.values.get('single-emote-new-line') ?? true,
		],
	].forEach(([className, value]) => {
		toggleClass(className, value);
	});

	if (Widget.values.get('use-static-emotes')) {
		releaseMessageGifs(widgetElement);
	}

	[
		['multi-emote-size', Widget.values.get('multi-emote-size') ?? 2],
		['single-emote-size', Widget.values.get('single-emote-size') ?? 4],
	].forEach(([cssVarName, value]) => {
		setCustomCSS(cssVarName, value);
	});

	// animation settings

	removeClassesWithPrefix('animation');
	toggleClass('animation-smooth', Widget.values.get('smooth-enter') ?? true);
	addClass(
		`animation-enter_${Widget.values.get('enter-animation') ?? 'none'}`,
		`animation-exit_${Widget.values.get('exit-animation') ?? 'none'}`,
	);
}

async function widgetAccountsListener(event) {
	const accounts = event.detail?.accounts ?? [];
	const twitchAccount = accounts.find(
		account => account?.service === 'twitch',
	);
	const youtubeAccount = accounts.find(
		account => account?.service === 'youtube',
	);
	const tiktokAccount = accounts.find(
		account => account?.service === 'tiktok',
	);
	const altstreamAccount = accounts.find(
		account => account?.service === 'altstream',
	);

	await Promise.all([
		loadTwitchAccountAssets(twitchAccount),
		loadYouTubeAccountAssets(youtubeAccount),
		loadTikTokAccount(tiktokAccount),
		loadAltStreamAccountAssets(altstreamAccount),
	]);
}

async function loadTikTokAccount(newReadAccount) {
	Widget.readAccounts.tiktok = newReadAccount?.id
		? newReadAccount
		: { id: '' };
}

async function loadAltStreamAccountAssets(newReadAccount, force = false) {
	if (!newReadAccount?.id) {
		Widget.readAccounts.altstream = { id: '' };
		invalidateEmoteCatalog(AltStream);
		return;
	}

	const sameAccount =
		Widget.readAccounts.altstream.id === newReadAccount.id &&
		Widget.readAccounts.altstream.serviceId === newReadAccount.serviceId;
	if (!force && sameAccount) {
		return;
	}

	Widget.readAccounts.altstream = newReadAccount;
	invalidateEmoteCatalog(AltStream, !sameAccount);
	const generation = AltStream.generation;
	if (!Widget.connected) return;

	const [altstreamEmotes] = (
		await Promise.allSettled([getAltStreamEmotes(newReadAccount)])
	).map(result => (result.status === 'fulfilled' ? result.value : null));
	if (!Widget.connected || AltStream.generation !== generation) return;

	replaceEmoteLayer(AltStream, 'altstream', altstreamEmotes);
}

async function loadTwitchAccountAssets(newReadAccount, force = false) {
	if (!newReadAccount?.id) {
		Widget.readAccounts.twitch = { id: '' };
		Twitch.badges.clear();
		Twitch.cheermotes.clear();
		invalidateEmoteCatalog(Twitch);
		return;
	}

	const sameAccount =
		Widget.readAccounts.twitch.id === newReadAccount.id &&
		Widget.readAccounts.twitch.serviceId === newReadAccount.serviceId;
	if (!force && sameAccount) {
		return;
	}

	Widget.readAccounts.twitch = newReadAccount;
	Twitch.badges.clear();
	Twitch.cheermotes.clear();
	invalidateEmoteCatalog(Twitch, !sameAccount);
	const generation = Twitch.generation;
	if (!Widget.connected) return;

	const [
		cheermotes,
		globalBadges,
		channelBadges,
		bttvUser,
		ffzRoom,
		sevenTvUser,
	] = (
		await Promise.allSettled([
			getTwitchCheermotes(newReadAccount),
			getTwitchGlobalBadges(newReadAccount),
			getTwitchChannelChatBadges(newReadAccount),
			getBttvUser(newReadAccount),
			getFfzRoom(newReadAccount),
			getSevenTvUser(newReadAccount),
		])
	).map(result => (result.status === 'fulfilled' ? result.value : null));
	if (!Widget.connected || Twitch.generation !== generation) return;

	replaceEmoteLayer(Twitch, 'bttv', bttvUser?.emotes, 'code');
	replaceEmoteLayer(Twitch, 'ffz', ffzRoom?.emotes);
	// Legacy app responses have no revision and are accepted only before a
	// newer snapshot. A live update received during loading takes precedence.
	applySevenTvCatalog(
		Twitch,
		sevenTvUser?.emotes,
		sevenTvUser?.revision ?? 0,
	);

	// collect global badges into Twitch.badges
	globalBadges?.forEach(badge => {
		const badgeVersions = new Map();

		badge.versions.forEach(version => {
			badgeVersions.set(version.id, version);
		});

		Twitch.badges.set(badge.set_id, {
			...badge,
			versions: badgeVersions,
		});
	});

	// collect channel badges into Twitch.badges
	channelBadges?.forEach(badge => {
		const badgeVersions = new Map();

		badge.versions.forEach(version => {
			badgeVersions.set(version.id, version);
		});

		Twitch.badges.set(badge.set_id, {
			...badge,
			versions: badgeVersions,
		});
	});

	// collect cheermotes into Twitch.cheermotes
	cheermotes?.forEach(cheermote => {
		const cheermoteTiers = new Map();

		cheermote.tiers.forEach(tier => {
			cheermoteTiers.set(tier.min_bits, tier);
		});

		// fallback for cheermotes that don't have a 100,000 tier
		// applies the 10,000 tier but with the 100,000 color
		if (!cheermoteTiers.has(100 * 1000)) {
			cheermoteTiers.set(100 * 1000, {
				...cheermoteTiers.get(10 * 1000),
				color: '#f3a71a',
			});
		}

		// lowercase is important because the prefix that is sent
		// in a cheermote message fragment is lowercase
		Twitch.cheermotes.set(cheermote.prefix.toLowerCase(), {
			...cheermote,
			tiers: cheermoteTiers,
		});
	});
}

async function loadYouTubeAccountAssets(newReadAccount, force = false) {
	if (!newReadAccount?.id) {
		Widget.readAccounts.youtube = { id: '' };
		invalidateEmoteCatalog(YouTube);
		return;
	}

	const sameAccount =
		Widget.readAccounts.youtube.id === newReadAccount.id &&
		Widget.readAccounts.youtube.serviceId === newReadAccount.serviceId;
	if (!force && sameAccount) {
		return;
	}

	Widget.readAccounts.youtube = newReadAccount;
	invalidateEmoteCatalog(YouTube, !sameAccount);
	const generation = YouTube.generation;
	if (!Widget.connected) return;

	const [youtubeGlobalEmotes, bttvUser, ffzRoom, sevenTvUser] = (
		await Promise.allSettled([
			getYouTubeGlobalEmotes(newReadAccount),
			getBttvUser(newReadAccount),
			getFfzRoom(newReadAccount),
			getSevenTvUser(newReadAccount),
		])
	).map(result => (result.status === 'fulfilled' ? result.value : null));
	if (!Widget.connected || YouTube.generation !== generation) return;

	replaceEmoteLayer(YouTube, 'youtube', youtubeGlobalEmotes);
	replaceEmoteLayer(YouTube, 'bttv', bttvUser?.emotes, 'code');
	replaceEmoteLayer(YouTube, 'ffz', ffzRoom?.emotes);
	applySevenTvCatalog(
		YouTube,
		sevenTvUser?.emotes,
		sevenTvUser?.revision ?? 0,
	);
}

function twitchEventListener(event) {
	const eventDate = new Date(event.detail.timestamp);
	const { type, data } = event.detail;

	switch (type) {
		case 'channel.chat.message':
			return handleChatMessage(data, eventDate);
		case 'channel.chat.message_delete':
			return handleChatMessageDelete(data);
		case 'channel.chat.clear':
			return handleChatClear(eventDate);
		case 'channel.chat.clear_user_messages':
			return handleChatClearUserMessages(data, eventDate);
		case 'channel.chat.notification':
			if (data.message && data.message.text) {
				// treat notifications with user input as regular chat messages
				return handleChatMessage(data, eventDate);
			}

			break;
	}
}

function youtubeEventListener(event) {
	const eventDate = new Date(event.detail.timestamp);
	const { type, data } = event.detail;
	const { snippet, authorDetails } = data;

	if (type === 'userBannedEvent') {
		const targetUserId =
			snippet?.userBannedDetails?.bannedUserDetails?.channelId;
		if (targetUserId) {
			handleChatClearUserMessages(
				{ target_user_id: targetUserId },
				eventDate,
			);
		}
		return;
	}

	if (
		!snippet?.hasDisplayContent ||
		!snippet.displayMessage ||
		!authorDetails
	) {
		return;
	}

	return handleChatMessage(
		{
			message: {
				text: snippet.displayMessage,
				fragments: [{ type: 'text', text: snippet.displayMessage }],
			},
			chatter_user_name: authorDetails.displayName,
			chatter_user_login: authorDetails.displayName,
			chatter_user_id: authorDetails.channelId,
			message_id: data.id,
			color: null,
			badges: [],
			message_type: type,
		},
		eventDate,
		'youtube',
	);
}

function tiktokEventListener(event) {
	const eventDate = new Date(event.detail.timestamp);
	const { type, data } = event.detail;

	if (
		type !== 'WebcastChatMessage' ||
		(!data?.message?.text && !data?.message?.fragments?.length)
	)
		return;

	return handleChatMessage(data, eventDate, 'tiktok');
}

function altstreamEventListener(event) {
	const eventDate = new Date(event.detail.timestamp);
	const { type, data } = event.detail;

	if (type === 'delete') {
		if (data?.message_id) {
			return handleChatMessageDelete(data);
		}
		return;
	}

	if (type === 'clear') {
		return handleChatClear(eventDate);
	}

	if (
		!['message', 'reply', 'highlight'].includes(type) ||
		(!data?.message?.text && !data?.message?.fragments?.length)
	)
		return;

	return handleChatMessage(data, eventDate, 'altstream');
}

// Twitch Event Handlers
// ***************************************************************************

/**
 * @param {Object} data
 * @param {Date} eventDate
 */
async function handleChatMessage(data, eventDate, platform = 'twitch') {
	const {
		message,
		chatter_user_name,
		chatter_user_login,
		chatter_user_id,
		message_id,
		color,
		badges,
		message_type,
	} = data;

	const userFilterType = Widget.values.get('user-filter-type') ?? 'deny';

	// filter out users that don't match Allow Users
	if (
		userFilterType === 'allow' &&
		!(Widget.values.get('allow-users') ?? []).some(allowName => {
			return (
				chatter_user_name.toLowerCase() === allowName.toLowerCase() ||
				chatter_user_login.toLowerCase() === allowName.toLowerCase()
			);
		})
	) {
		return;
	}

	// filter out messages that start with these prefixes
	for (const hidePrefix of Widget.values.get('hide-prefixes') ?? []) {
		if (message.text.startsWith(hidePrefix)) {
			return;
		}
	}

	// filter out messages that contain these words
	for (const hideWord of Widget.values.get('hide-words') ?? []) {
		if (message.text.toLowerCase().includes(hideWord.toLowerCase())) {
			return;
		}
	}

	// filter out first time chat messages
	if (Widget.values.get('hide-first-chat') && message_type === 'user_intro') {
		return;
	}

	if (userFilterType === 'deny') {
		// filter out users that match Hide Users
		if (
			(Widget.values.get('hide-users') ?? []).some(hideName => {
				return (
					chatter_user_name.toLowerCase() ===
						hideName.toLowerCase() ||
					chatter_user_login.toLowerCase() === hideName.toLowerCase()
				);
			})
		) {
			return;
		}

		// filter out users who fail the follow age check
		if (
			platform === 'twitch' &&
			!(await checkFollowAge(chatter_user_id, eventDate))
		) {
			return;
		}
	}

	// get user's pronouns and system information
	const [pronouns, proxiedMessage] = await Promise.all([
		platform === 'twitch'
			? getPronouns('twitch', chatter_user_id, chatter_user_login)
			: platform === 'altstream' &&
				  typeof data.pronouns === 'string' &&
				  data.pronouns.trim()
				? data.pronouns
						.trim()
						.split('/')
						.map(part => part.trim())
						.filter(Boolean)
				: null,
		platform === 'twitch'
			? getSystemProxiedMessage(
					'twitch',
					chatter_user_id,
					message.fragments,
				)
			: null,
	]);

	const messageTemplateClone = cloneTemplate('message-template');
	const messageElement = messageTemplateClone.querySelector('.message');

	// apply data attributes for message deletion reference
	messageElement.setAttribute('data-message-id', message_id);
	messageElement.setAttribute('data-user-id', chatter_user_id);

	// apply username color
	if (color) {
		messageElement.style.setProperty('--twitch-username-color', color);
		messageElement.style.setProperty(
			'--twitch-light-username-color',
			lightTextColor(color),
		);
		messageElement.style.setProperty(
			'--twitch-dark-username-color',
			darkTextColor(color),
		);
	}

	// build badges
	const badgeClones = buildBadges(badges, platform);
	messageTemplateClone.querySelector('.badges').append(...badgeClones);

	if (proxiedMessage) {
		// apply proxied message styles
		messageElement.classList.add('proxied-message');

		if (proxiedMessage.color) {
			messageElement.style.setProperty(
				'--proxied-username-color',
				proxiedMessage.color,
			);
			messageElement.style.setProperty(
				'--proxied-light-username-color',
				lightTextColor(proxiedMessage.color),
			);
			messageElement.style.setProperty(
				'--proxied-dark-username-color',
				darkTextColor(proxiedMessage.color),
			);
		}

		// build proxied user
		messageTemplateClone
			.querySelector('.user')
			.append(
				buildUserLabel(
					proxiedMessage.member.name,
					chatter_user_login,
					proxiedMessage.pronouns?.split('/') ?? pronouns,
					{ proxied: true },
				),
			);
	}

	// build user
	messageTemplateClone
		.querySelector('.user')
		.append(
			buildUserLabel(chatter_user_name, chatter_user_login, pronouns),
		);

	// build message text
	/** @type {HTMLSpanElement} */
	const contentElement = messageTemplateClone.querySelector('.content');
	const gifBudget = { remaining: 1 };
	message.fragments.forEach((fragment, index) => {
		const pluralmindFragment = proxiedMessage?.changedFragments?.[index];

		if (pluralmindFragment !== undefined) {
			// Pluralmind has a different version of this fragment, add it
			// as long as pluralmind didn't remove it entirely
			if (pluralmindFragment !== null) {
				contentElement.append(
					...fragmentsWithClass(
						buildMessageFragments(
							pluralmindFragment,
							platform,
							gifBudget,
						),
						'fragment-proxied',
					),
				);
			}

			// append original fragment
			contentElement.append(
				...fragmentsWithClass(
					buildMessageFragments(fragment, platform, gifBudget),
					'fragment-original',
				),
			);
		} else {
			contentElement.append(
				...buildMessageFragments(fragment, platform, gifBudget),
			);
		}
	});

	if (message_type === 'power_ups_gigantified_emote') {
		// handle gigantify emote
		contentElement.classList.add('emote-gigantic');
	} else {
		// handle dynamic emote sizing
		let emoteCount = 0;
		let emoteOnly = true;
		for (const child of contentElement.children) {
			// ignore original fragment in proxied message for emote counting
			if (child.classList.contains('fragment-original')) {
				continue;
			}

			if (child.textContent.trim()) {
				emoteOnly = false;
				break;
			}

			if (
				child.classList.contains('emote') &&
				// check animated to not double count with static
				child.classList.contains('animated')
			) {
				emoteCount++;
			}
		}

		if (emoteOnly) {
			if (emoteCount > 1) {
				contentElement.classList.add('emote-multi');
			} else {
				contentElement.classList.add('emote-single');
			}
		}
	}

	// wait for all images to load
	await Promise.allSettled(
		[...messageTemplateClone.querySelectorAll('img').values()].map(
			waitForMessageImage,
		),
	);

	setTimeout(
		() => {
			const widgetBody = document.getElementById('widget');

			if (
				// chat cleared
				eventDate < Widget.lastChatClear ||
				// message deleted
				Widget.messagesDeleted.has(message_id) ||
				// user banned or timed out
				eventDate <
					(Widget.usersCleared.get(chatter_user_id) ?? EPOCH_DATE)
			) {
				// if message was already deleted by the above checks, don't render
				return;
			}

			displayMessage(messageTemplateClone, message_id);

			// sound handling
			const soundSrc = Widget.values.get('sound');
			if (soundSrc) {
				const now = new Date();
				const cooldown =
					(Widget.values.get('sound-cooldown') ?? 5) * 1000;
				const timeSinceLastSound =
					now.getTime() - Widget.lastPlayedSound.getTime();

				if (timeSinceLastSound > cooldown) {
					// play sound once it passes the cooldown check
					const audio = new Audio(soundSrc);
					audio.volume = Widget.values.get('sound.volume') ?? 0.2;
					audio.play();
					Widget.lastPlayedSound = now;
				}
			}

			// max message handling
			const messages = widgetBody.querySelectorAll('.message:not(.exit)');
			const maxMessages = Widget.values.get('max-messages') ?? 50;
			for (let i = 0; i < messages.length - maxMessages; i++) {
				// hide the oldest visible messages
				const messageElement = messages[i];
				hideMessage(messageElement);
			}

			// message expiration handling
			if (Widget.values.get('expire-messages')) {
				setTimeout(
					() => {
						const messageElement = document
							.getElementById('widget')
							.querySelector(`[data-message-id='${message_id}']`);
						if (messageElement) {
							hideMessage(messageElement);
						}
					},
					// hide after this many seconds
					(Widget.values.get('hide-time') ?? 300) * 1000,
				);
			}
		},
		// message delay handling
		(Widget.values.get('delay') || 0) * 1000,
	);
}

/**
 * @param {DocumentFragment} messageTemplateClone
 * @param {string} messageId
 */
function displayMessage(messageTemplateClone, messageId) {
	/** @type {HTMLDivElement} */
	const widgetBody = document.getElementById('widget');

	const resizeObserver = new ResizeObserver((entries, observer) => {
		const entry = entries.pop();
		if (!entry) return;

		observer.disconnect();

		const { inlineSize: width, blockSize: height } = entry.borderBoxSize[0];
		const newMessageElement = entry.target;

		// set enter animation and sizing as soon as message is rendered

		newMessageElement.classList.add('enter');
		[
			['max-message-width', `${Math.ceil(width) + 50}px`],
			['max-message-height', `${Math.ceil(height) + 50}px`],
		].forEach(([cssVarName, value]) => {
			newMessageElement.style.setProperty(`--${cssVarName}`, value);
		});

		animationsFinished(newMessageElement).finally(() => {
			const hideClipping = Widget.values.get('hide-clipping') ?? true;
			if (hideClipping) {
				// handle clipping

				/** @type {NodeListOf<HTMLElement>} */
				const visibleMessages = document
					.getElementById('widget')
					.querySelectorAll('.message:not(.exit)');

				for (const messageElement of visibleMessages) {
					/** @type {HTMLElement} */
					const parent = messageElement.offsetParent;
					const { offsetTop, offsetLeft, offsetHeight, offsetWidth } =
						messageElement;

					const top = offsetTop;
					const left = offsetLeft;
					const bottom =
						parent.offsetHeight - offsetTop - offsetHeight;
					const right = parent.offsetWidth - offsetLeft - offsetWidth;

					if (top < 0 || left < 0 || bottom < 0 || right < 0) {
						// found message clipping out of bounds
						hideMessage(messageElement);
					} else {
						// all other messages are in bounds, skip processing them
						return;
					}
				}
			}
		});
	});

	// append clone
	widgetBody.appendChild(messageTemplateClone);
	activateMessageGifs(
		widgetBody.querySelector(`.message[data-message-id='${messageId}']`),
	);

	// add observer
	resizeObserver.observe(
		widgetBody.querySelector(`.message[data-message-id='${messageId}']`),
	);
}

/** @param {HTMLElement} messageElement */
function hideMessage(messageElement) {
	releaseMessageGifs(messageElement);
	// immediately remove element from DOM if no animation
	if ((Widget.values.get('exit-animation') ?? 'none') === 'none') {
		messageElement.remove();
		return;
	}

	messageElement.classList.add('exit');

	// automatically remove element after animations finish
	animationsFinished(messageElement).finally(() => {
		messageElement.remove();
	});
}

function handleChatMessageDelete(data) {
	const { message_id } = data;
	Widget.messagesDeleted.add(message_id);
	const messageElement = document
		.getElementById('widget')
		.querySelector(`[data-message-id='${message_id}']`);
	if (messageElement) {
		releaseMessageGifs(messageElement);
		messageElement.remove();
	}
}

function handleChatClear(eventDate) {
	Widget.lastChatClear = eventDate;
	document
		.getElementById('widget')
		.querySelectorAll('.message')
		.forEach(element => {
			releaseMessageGifs(element);
			element.remove();
		});
}

function handleChatClearUserMessages(data, eventDate) {
	const { target_user_id } = data;
	Widget.usersCleared.set(target_user_id, eventDate);
	document
		.getElementById('widget')
		.querySelectorAll(`[data-user-id='${target_user_id}']`)
		.forEach(element => {
			releaseMessageGifs(element);
			element.remove();
		});
}

// Element Builders
// ***************************************************************************

/**
 * @param {string} displayName
 * @param {string} username
 * @param {string[] | null} pronouns
 * @param {{ proxied: boolean }} [options]
 * @returns {DocumentFragment}
 */
function buildUserLabel(
	displayName,
	username,
	pronouns,
	{ proxied = false } = {},
) {
	const userClone = cloneTemplate('user-template');

	if (proxied) {
		userClone
			.querySelector('.user-label')
			.classList.add('user-label-proxied');
	} else if (displayName.toLowerCase() !== username.toLowerCase()) {
		// https://blog.twitch.tv/en/2016/08/22/localized-display-names-e00ee8d3250a/
		userClone
			.querySelector('.user-label')
			.classList.add('user-label-localized');
	}

	userClone.querySelector('.display-name').textContent = displayName;
	userClone.querySelector('.username').textContent = ` (${username})`;

	if (pronouns && pronouns.length > 0) {
		userClone.querySelector('.pronouns').textContent =
			` (${pronouns.join('/')})`;
	}

	return userClone;
}

function buildBadges(badges, platform = 'twitch') {
	if (!Array.isArray(badges)) return [];
	if (platform === 'altstream') {
		const badgeClones = [];
		for (const userBadge of badges) {
			if (!isSafeHttpsImageUrl(userBadge?.image_url)) continue;
			const badgeClone = cloneTemplate('badge-template');
			badgeClone
				.querySelector('.badge')
				.setAttribute('src', userBadge.image_url);
			badgeClones.push(badgeClone);
		}
		return badgeClones;
	}
	return badges.map(userBadge => {
		const badgeVersion = Twitch.badges
			.get(userBadge.set_id)
			?.versions.get(userBadge.id);

		const badgeClone = cloneTemplate('badge-template');

		if (badgeVersion) {
			badgeClone
				.querySelector('.badge')
				.setAttribute('src', badgeVersion.image_url_4x);
		}

		return badgeClone;
	});
}

function isSafeHttpsImageUrl(source, maxLength = 2048) {
	if (typeof source !== 'string' || !source || source.length > maxLength) {
		return false;
	}
	try {
		const url = new URL(source);
		return url.protocol === 'https:' && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** @returns {DocumentFragment[]} */
function buildMessageFragments(
	fragment,
	platform = 'twitch',
	gifBudget = { remaining: 1 },
) {
	switch (fragment.type) {
		case 'gif':
			return [buildGifFragment(fragment, platform, gifBudget)];
		case 'emote':
			return [buildEmoteFragment(fragment, platform)];
		case 'mention':
			return [buildMentionFragment(fragment)];
		case 'cheermote':
			return [buildCheermoteFragment(fragment)];
		case 'text':
		default:
			return buildTextFragments(fragment, platform);
	}
}

function buildGifFragment(fragment, platform, gifBudget) {
	const text =
		typeof fragment.text === 'string' && fragment.text.trim()
			? fragment.text
			: '[GIF]';
	const fallback = buildParsedTextFragment({ type: 'text', text });
	const source = fragment.gif?.url;
	if (
		platform !== 'twitch' ||
		Widget.values.get('use-static-emotes') ||
		gifBudget.remaining <= 0 ||
		typeof source !== 'string' ||
		source.length > 8192
	)
		return fallback;

	try {
		const url = new URL(source);
		if (url.protocol !== 'https:' || url.username || url.password) {
			return fallback;
		}
	} catch {
		return fallback;
	}

	gifBudget.remaining--;
	const wrapper = document.createElement('span');
	wrapper.className = 'gif-fragment';
	const fallbackElement = fallback.querySelector('.text');
	fallbackElement.hidden = true;
	wrapper.append(fallback);
	const image = document.createElement('img');
	image.className = 'chat-gif';
	image.alt = text;
	image.width = 280;
	image.height = 160;
	image.decoding = 'async';
	image.referrerPolicy = 'no-referrer';
	// Preserve the complete provider URL. Fetch only once this message is shown.
	image.dataset.gifSrc = source;
	wrapper.append(image);
	const result = document.createDocumentFragment();
	result.append(wrapper);
	return result;
}

function activateMessageGifs(messageElement) {
	messageElement?.querySelectorAll('.chat-gif').forEach(image => {
		if (Widget.values.get('use-static-emotes')) {
			releaseGifImage(image);
			return;
		}
		const source = image.dataset.gifSrc;
		if (!source) return;
		delete image.dataset.gifSrc;
		function cleanup() {
			clearTimeout(timeout);
			image.removeEventListener('load', cleanup);
			image.removeEventListener('error', onError);
			GIF_IMAGE_CLEANUP.delete(image);
		}
		function onError() {
			releaseGifImage(image);
		}
		const timeout = setTimeout(onError, IMAGE_LOAD_TIMEOUT);
		GIF_IMAGE_CLEANUP.set(image, cleanup);
		image.addEventListener('load', cleanup);
		image.addEventListener('error', onError);
		image.src = source;
	});
}

function releaseGifImage(image) {
	GIF_IMAGE_CLEANUP.get(image)?.();
	const fallback = image.parentElement?.querySelector('.text');
	if (fallback) fallback.hidden = false;
	image.removeAttribute('src');
	image.remove();
}

function releaseMessageGifs(messageElement) {
	messageElement?.querySelectorAll('.chat-gif').forEach(releaseGifImage);
}

function waitForMessageImage(image) {
	// GIFs have a fixed bounded frame and load after insertion. Other images
	// must settle on errors/timeouts as well as success so a message cannot hang.
	if (image.complete || image.classList.contains('chat-gif')) {
		return Promise.resolve();
	}
	return new Promise(resolve => {
		function finish() {
			clearTimeout(timeout);
			image.removeEventListener('load', finish);
			image.removeEventListener('error', finish);
			resolve();
		}
		const timeout = setTimeout(finish, IMAGE_LOAD_TIMEOUT);
		image.addEventListener('load', finish);
		image.addEventListener('error', finish);
	});
}

/**
 * @param {{ type: 'text'; text: string }} textFragment
 * @returns {DocumentFragment[]}
 */
function buildTextFragments(textFragment, platform = 'twitch') {
	const { text } = textFragment;

	const parsedFragments = [];
	const thirdPartyEmotes =
		platform === 'youtube'
			? YouTube.thirdPartyEmotes
			: platform === 'twitch'
				? Twitch.thirdPartyEmotes
				: platform === 'altstream'
					? AltStream.thirdPartyEmotes
					: NO_THIRD_PARTY_EMOTES;

	const thirdPartyEmoteNames = Array.from(thirdPartyEmotes.keys());
	if (thirdPartyEmoteNames.length === 0) {
		return [buildParsedTextFragment({ type: 'text', text })];
	}

	text.split(createEmoteRegex(thirdPartyEmoteNames)).forEach(part => {
		// ignore empty strings that occur due to the split
		if (part === '') return;

		const thirdPartyEmote = thirdPartyEmotes.get(part) ?? {};

		if (thirdPartyEmote.type === 'bttv') {
			const { id, animated } = thirdPartyEmote.data;
			const srcAnimated = buildBttvEmoteImageUrl(id, animated);
			const srcStatic = buildBttvEmoteImageUrl(id, animated, {
				useStatic: true,
			});
			parsedFragments.push({
				type: 'emote',
				text: part,
				srcAnimated,
				srcStatic,
			});
		} else if (thirdPartyEmote.type === 'ffz') {
			const { urls, animated: animatedUrls } = thirdPartyEmote.data;
			const srcAnimated = buildFfzEmoteImageUrl(urls, animatedUrls);
			const srcStatic = buildFfzEmoteImageUrl(urls, animatedUrls, {
				useStatic: true,
			});
			parsedFragments.push({
				type: 'emote',
				text: part,
				srcAnimated,
				srcStatic,
			});
		} else if (thirdPartyEmote.type === 'seventv') {
			const { srcAnimated, srcStatic } = thirdPartyEmote.data;
			parsedFragments.push({
				type: 'emote',
				text: part,
				srcAnimated,
				srcStatic,
			});
		} else if (
			thirdPartyEmote.type === 'youtube' ||
			thirdPartyEmote.type === 'altstream'
		) {
			const { srcAnimated, srcStatic } = thirdPartyEmote.data;
			parsedFragments.push({
				type: 'emote',
				text: part,
				srcAnimated,
				srcStatic,
			});
		} else {
			parsedFragments.push({ type: 'text', text: part });
		}
	});

	return parsedFragments.map(fragment => {
		const fragmentClone =
			fragment.type === 'emote'
				? buildParsedEmoteFragment(fragment)
				: buildParsedTextFragment(fragment);
		return fragmentClone;
	});
}

/**
 * @param {{ type: 'text'; text: string }} parsedTextFragment
 * @returns {DocumentFragment}
 */
function buildParsedTextFragment(parsedTextFragment) {
	const { text } = parsedTextFragment;

	const textClone = cloneTemplate('text-fragment-template');
	textClone.querySelector('.text').textContent = text;

	return textClone;
}

function buildMentionFragment(mentionFragment) {
	const { mention } = mentionFragment;

	const mentionClone = cloneTemplate('mention-fragment-template');
	mentionClone.querySelector('.mention').textContent =
		`@${mention.user_login}`;

	return mentionClone;
}

function buildEmoteFragment(emoteFragment, platform = 'twitch') {
	const { text, emote } = emoteFragment;
	if (platform === 'tiktok') {
		return buildParsedEmoteFragment({
			type: 'emote',
			text,
			srcAnimated: emote.url,
			srcStatic: emote.url,
		});
	}
	if (platform === 'altstream') {
		if (!isSafeHttpsImageUrl(emote?.url)) {
			return buildParsedTextFragment({ type: 'text', text: text ?? '' });
		}
		return buildParsedEmoteFragment({
			type: 'emote',
			text,
			srcAnimated: emote.url,
			srcStatic: emote.url,
		});
	}

	let srcAnimated = buildTwitchEmoteImageUrl(emote.id);
	let srcStatic = buildTwitchEmoteImageUrl(emote.id, { format: 'static' });

	const thirdPartyEmotes =
		platform === 'youtube'
			? YouTube.thirdPartyEmotes
			: platform === 'twitch'
				? Twitch.thirdPartyEmotes
				: platform === 'altstream'
					? AltStream.thirdPartyEmotes
					: NO_THIRD_PARTY_EMOTES;
	const thirdPartyEmote = thirdPartyEmotes.get(text) ?? {};

	// allow third party emotes to override twitch emotes
	if (thirdPartyEmote.type === 'bttv') {
		const { id, animated } = thirdPartyEmote.data;
		srcAnimated = buildBttvEmoteImageUrl(id, animated);
		srcStatic = buildBttvEmoteImageUrl(id, animated, { useStatic: true });
	} else if (thirdPartyEmote.type === 'ffz') {
		const { urls, animated: animatedUrls } = thirdPartyEmote.data;
		srcAnimated = buildFfzEmoteImageUrl(urls, animatedUrls);
		srcStatic = buildFfzEmoteImageUrl(urls, animatedUrls, {
			useStatic: true,
		});
	} else if (thirdPartyEmote.type === 'seventv') {
		srcAnimated = thirdPartyEmote.data.srcAnimated;
		srcStatic = thirdPartyEmote.data.srcStatic;
	} else if (thirdPartyEmote.type === 'youtube') {
		srcAnimated = thirdPartyEmote.data.srcAnimated;
		srcStatic = thirdPartyEmote.data.srcStatic;
	}

	return buildParsedEmoteFragment({
		type: 'emote',
		text,
		srcAnimated,
		srcStatic,
	});
}

/**
 * @param {{
 * 	type: 'emote';
 * 	text: string;
 * 	srcAnimated: string;
 * 	srcStatic: string;
 * }} parsedEmoteFragment
 * @returns {DocumentFragment}
 */
function buildParsedEmoteFragment(parsedEmoteFragment) {
	const { srcAnimated, srcStatic } = parsedEmoteFragment;

	const emoteClone = cloneTemplate('emote-fragment-template');
	emoteClone.querySelector('.emote.animated').src = srcAnimated;
	emoteClone.querySelector('.emote.static').src = srcStatic;

	return emoteClone;
}

function buildCheermoteFragment(cheermoteFragment) {
	const { cheermote } = cheermoteFragment;

	const cheermoteClone = cloneTemplate('cheermote-fragment-template');

	const tier = Twitch.cheermotes
		.get(cheermote.prefix)
		?.tiers.get(cheermote.tier);

	if (tier) {
		cheermoteClone.querySelector('.cheermote.animated').src =
			tier.images.dark.animated['4'];
		cheermoteClone.querySelector('.cheermote.static').src =
			tier.images.dark.static['4'];
		cheermoteClone.querySelector('.cheer-amount').textContent =
			cheermote.bits;
		cheermoteClone
			.querySelector('.cheer-amount')
			.style.setProperty('color', tier.color);
	}

	return cheermoteClone;
}

// Requests
// ***************************************************************************

/**
 * Returns array of pronouns to show, or `null` if they haven't set any.
 *
 * @param {'twitch'} platform
 * @param {string} userId
 * @param {string} username
 * @returns {Promise<string[] | null>}
 */
async function getPronouns(platform, userId, username) {
	return slime2.request('get-pronouns', {
		platform,
		user_id: userId,
		username,
	});
}

/**
 * Returns proxy information for the message, or `null` if this isn't a message
 * sent by a system member.
 *
 * @param {'twitch'} platform
 * @param {string} userId
 * @param {Object[]} [message]
 * @returns {Promise<Object | null>}
 *   https://docs.pluralmind.chat/api/interfaces/ProxiedMessage.html
 */
async function getSystemProxiedMessage(platform, userId, message) {
	if (!message) return null;

	return slime2.request('get-system-proxied-message', {
		platform,
		user_id: userId,
		message,
	});
}

/**
 * Returns ISO string of follow date, or `null` if they aren't following.
 *
 * @param {string} userId
 * @returns {Promise<string | null>}
 */
async function getTwitchFollowDate(userId) {
	return slime2.request('get-twitch-follow-date', {
		account_id: Widget.readAccounts.twitch.id,
		user_id: userId,
	});
}

/**
 * Returns array of Twitch Cheermotes.
 * https://dev.twitch.tv/docs/api/reference/#get-cheermotes
 *
 * @returns {Promise<Object[]>}
 */
async function getTwitchCheermotes(account) {
	return slime2.request('get-twitch-cheermotes', {
		account_id: account.id,
	});
}

/**
 * Returns array of Twitch Global Badges.
 * https://dev.twitch.tv/docs/api/reference/#get-global-chat-badges
 *
 * @returns {Promise<Object[]>}
 */
async function getTwitchGlobalBadges(account) {
	return slime2.request('get-twitch-global-badges', {
		account_id: account.id,
	});
}

/**
 * Returns array of Twitch Channel Chat Badges.
 * https://dev.twitch.tv/docs/api/reference/#get-channel-chat-badges
 *
 * @returns {Promise<Object[]>}
 */
async function getTwitchChannelChatBadges(account) {
	return slime2.request('get-twitch-channel-chat-badges', {
		account_id: account.id,
	});
}

/**
 * Returns BetterTTV Twitch User, or `null` if user hasn't set BTTV emotes.
 * https://betterttv.com/developers/api#user
 *
 * @returns {Promise<Object | null>}
 */
async function getBttvUser(account) {
	return slime2.request('get-betterttv-user', {
		account_id: account.id,
		platform: account.service,
	});
}

/**
 * Returns FrankerFaceZ Twitch Room, or `null` if user hasn't set FFZ emotes.
 * https://api.frankerfacez.com/docs/#/Rooms
 *
 * @returns {Promise<Object | null>}
 */
async function getFfzRoom(account) {
	return slime2.request('get-frankerfacez-room', {
		account_id: account.id,
		platform: account.service,
	});
}

/**
 * Returns 7TV global and channel emotes, or `null` if both API requests fail.
 *
 * @returns {Promise<Object | null>}
 */
async function getSevenTvUser(account) {
	return slime2.request('get-seventv-user', {
		account_id: account.id,
		platform: account.service,
	});
}

/**
 * Returns Slime2's best-effort fallback catalog for native YouTube live-chat
 * emotes. YouTube does not expose this catalog through the supported Data API.
 *
 * @returns {Promise<Object[] | null>}
 */
async function getYouTubeGlobalEmotes(account) {
	return slime2.request('get-youtube-global-emotes', {
		account_id: account.id,
	});
}

/**
 * Returns custom channel emotes uploaded to an AltStream channel.
 *
 * @returns {Promise<Object[] | null>}
 */
async function getAltStreamEmotes(account) {
	return slime2.request('get-altstream-emotes', {
		account_id: account.id,
	});
}

// Helpers
// ***************************************************************************

/** Returns true if user passes the min follow age check */
async function checkFollowAge(userId, eventDate) {
	if (!Widget.values.get('follower-only')) {
		// not in follower only mode, allow everyone
		return true;
	}

	const followDateString = await getTwitchFollowDate(userId);
	if (!followDateString) {
		// user isn't a follower
		return false;
	}

	const followDate = new Date(followDateString);

	// follow age given in hours
	const minFollowTime =
		(Widget.values.get('follow-age') ?? 0) * 60 * 60 * 1000;
	const userFollowTime = eventDate.getTime() - followDate.getTime();

	return userFollowTime > minFollowTime;
}

const BASE_TWITCH_EMOTE_URL = 'https://static-cdn.jtvnw.net/emoticons/v2';
/**
 * Builds Twitch emote image URL given the emote ID.
 *
 * @param {string} id - Emote ID
 * @param {Object} [options={}] - Format options. Default is `{}`
 * @param {'default' | 'static' | 'animated'} [options.format]
 * @param {'dark' | 'light'} [options.theme_mode]
 * @param {'1.0' | '2.0' | '3.0'} [options.size]
 */
function buildTwitchEmoteImageUrl(
	id,
	{ format = 'default', theme_mode = 'dark', size = '3.0' } = {},
) {
	return [BASE_TWITCH_EMOTE_URL, id, format, theme_mode, size].join('/');
}

const BASE_BTTV_EMOTE_URL = 'https://cdn.betterttv.net/emote';
/**
 * Builds BetterTTV emote image URL given the emote ID and animated value
 *
 * @param {string} id - Emote ID
 * @param {boolean} hasAnimatedVariant - If the emote has an animated variant
 * @param {Object} [options] - Format options
 * @param {boolean} [options.useStatic]
 * @param {'1x' | '2x' | '3x'} [options.size]
 */
function buildBttvEmoteImageUrl(
	id,
	hasAnimatedVariant,
	{ useStatic = false, size = '3x' } = {},
) {
	const urlParts = [BASE_BTTV_EMOTE_URL, id];

	// static only works if the emote was animated
	if (hasAnimatedVariant && useStatic) urlParts.push('static');

	urlParts.push(size);
	return urlParts.join('/');
}

/**
 * Builds FrankerFaceZ emote image URL given the possible URLs
 *
 * @param {{ '1': string; '2': string | null; '4': string | null }} urls
 * @param {{ '1': string; '2': string | null; '4': string | null }} [animatedUrls]
 * @param {Object} [options] - Format options
 * @param {boolean} [options.useStatic]
 * @param {'1' | '2' | '4'} [options.size]
 */
function buildFfzEmoteImageUrl(
	urls,
	animatedUrls,
	{ useStatic = false, size = '4' } = {},
) {
	// urls['1'] is guaranteed, the others are not
	let url = urls['1'];

	if (!useStatic) {
		url = animatedUrls?.['1'] || url;
	}

	if (size !== '1') {
		url = urls['2'] || url;
		if (!useStatic) {
			url = animatedUrls?.['2'] || url;
		}

		if (size === '4') {
			url = urls['4'];
			if (!useStatic) {
				url = animatedUrls?.['4'] || url;
			}
		}
	}

	return url;
}

/**
 * Given the ID of an HTML template, returns a copy of its DocumentFragment
 * contents
 *
 * @param {string} id
 * @returns {DocumentFragment}
 */
function cloneTemplate(id) {
	/** @type {HTMLTemplateElement} */
	const element = document.getElementById(id);

	if (!element) {
		throw Error(`Template with id "${id}" not found!`);
	}

	if (element.tagName !== 'TEMPLATE') {
		throw Error(`Element with id "${id}" is not a template!`);
	}

	return document.importNode(element.content, true);
}

/**
 * Adds a class to all top-level children of cloned document fragments.
 *
 * @param {DocumentFragment[]} fragments
 * @param {string} className
 * @returns {DocumentFragment[]}
 */
function fragmentsWithClass(fragments, className) {
	fragments.forEach(fragment => {
		for (const child of fragment.children) {
			child.classList.add(className);
		}
	});

	return fragments;
}

/**
 * Returns a Promise that resolves when all of the animations on this element
 * have finished playing.
 *
 * @param {HTMLElement} element
 */
async function animationsFinished(element) {
	return Promise.allSettled(
		element.getAnimations().map(animation => {
			return animation.finished;
		}),
	);
}

/** Lightens the text color if needed to be accessible on a black background */
function lightTextColor(textColor) {
	return accessibleTextColor(textColor, 'black');
}

/** Darkens the text color if needed to be accessible on a white background */
function darkTextColor(textColor) {
	return accessibleTextColor(textColor, 'white');
}

/**
 * Given a text color and a background color of black or white, modifies the
 * color if needed to be accessible on that background using Color.js
 */
function accessibleTextColor(textColor, backgroundColor) {
	const targetTextColor = backgroundColor === 'black' ? 'white' : 'black';

	let newColor = textColor;

	const potentialColors = Color.steps(textColor, targetTextColor, {
		space: 'hsv',
		outputSpace: 'srgb',
		steps: 9,
	});

	for (const potentialColor of potentialColors) {
		if (
			Math.abs(Color.contrastAPCA(backgroundColor, potentialColor)) > 60
		) {
			newColor = potentialColor;
			break;
		}
	}

	return new Color(newColor).toString({ format: 'hex' });
}

/**
 * When this regex is used in {@link String.prototype.split}, it will result in
 * an array of strings split up by the emote names, with the emote names
 * included. If an emote name is at the beginning or end of the string, then the
 * array will include an empty string at the beginning or end.
 *
 * Examples:
 *
 *     const regex = createEmoteRegex(['emote', 'emote2']);
 *     'aaa emote aaa'.split(regex) === ['aaa ', 'emote', ' aaa'];
 *     'emote emote2'.split(regex) === ['', 'emote', '', 'emote2', ''];
 *     ',emote!'.split(regex) === [',', 'emote', '!'];
 *     'emoteemote2'.split(regex) === ['emoteemote2'];
 */
function createEmoteRegex(emoteNames) {
	// regex escape every emote name, and join with the regex OR character
	const regexPart = emoteNames
		.map(emoteName => {
			return escapeRegExp(emoteName);
		})
		.join('|');

	/**
	 * Explaining this regex so that I know how it works in the future...
	 *
	 * These are all valid to go directly before or after an emote:
	 *
	 * | Regex   | Explanation                        |
	 * | ------- | ---------------------------------- |
	 * | `\s`    | any whitespace character           |
	 * | `^`     | beginning of the string            |
	 * | `$`     | end of the string                  |
	 * | `[.,!]` | period, comma, or exclamation mark |
	 *
	 * These match a group without including it in the result:
	 *
	 * | Regex  | Explanation                                                      |
	 * | ------ | ---------------------------------------------------------------- |
	 * | (?<= ) | Positive lookbehind. Matches a group before the main expression. |
	 * | (?= )  | Positive lookahead. Matches a group after the main expression.   |
	 */
	const regex = String.raw`(?<=\s|[.,!]|^)(${regexPart})(?=\s|[.,!]|$)`;
	return new RegExp(regex, 'g');
}

/**
 * Escapes all characters that have special functionality in regex by inserting
 * a backslash before them
 *
 * Characters escaped: . * + ? ^ $ { } ( ) | [ ] \
 */
function escapeRegExp(string) {
	return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
