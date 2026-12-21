import { ATTACHMENT_TYPES, ChatDataContractError, normalizeMessage, toIsoDate } from '../contracts.js';

/**
 * Raw Telegram message (one element of "messages" in Telegram Desktop's result.json) -> NormalizedMessage.
 *
 * What this step does, in the order of the fields:
 *  - ids become strings (Telegram ids are int64); `from`/`actor` becomes the author;
 *  - the date is `date_unixtime` (exact). The textual `date` is local time without a zone, used only when there
 *    is no unixtime, shifted by `utcOffsetMinutes`;
 *  - the text is flattened from `text_entities` (or from the older `text` array form) into plain text. Links keep
 *    their address in the text ("tài liệu (https://...)"); formatting entities (bold, italic...) are dropped;
 *    phone numbers, e-mails, @mentions, #hashtags, URLs and code are returned as `entities`;
 *  - media become `attachments`; a poll, a contact or a location is also written into the text (they carry
 *    information and have no caption), so cleaning does not throw them away as "empty";
 *  - service messages (group created, member joined, message pinned...) keep their details in `extra.service`;
 *  - everything else worth keeping but not part of the contract goes to `extra` (reactions, sticker emoji,
 *    voice duration, a flag for media that was not included in the export...).
 */
export const DEFAULT_TELEGRAM_OPTIONS = Object.freeze({
	/** Offset of the export's local time from UTC, used only for messages without date_unixtime. */
	utcOffsetMinutes: 0,
	/** 'unixtime' (default, exact) or 'date' (the textual local date + utcOffsetMinutes). */
	dateSource: 'unixtime',
	/** Write the address of a text link into the text. */
	inlineLinks: true,
	renderPolls: true,
	renderContacts: true,
	renderLocations: true,
	keepReactions: true,
	labels: Object.freeze({ poll: 'Poll', contact: 'Contact', location: 'Location' }),
});

const ENTITY_TYPES = {
	link: 'url',
	text_link: 'url',
	phone: 'phone',
	email: 'email',
	mention: 'mention',
	mention_name: 'mention',
	hashtag: 'hashtag',
	bot_command: 'other',
	cashtag: 'other',
	code: 'other',
	pre: 'other',
};

const MEDIA_TYPES = {
	video_file: 'video',
	video_message: 'video',
	animation: 'animation',
	voice_message: 'voice',
	audio_file: 'audio',
	sticker: 'sticker',
};

/** Keys every message has; everything else of a service message is copied into extra.service. */
const SERVICE_BASE_KEYS = new Set(['id', 'type', 'date', 'date_unixtime', 'actor', 'actor_id', 'action', 'text', 'text_entities']);

const NOT_EXPORTED = /^\(File\b/; // "(File not included. Change data exporting settings to download.)"
const NAIVE_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/;
/** Real UTC offsets are within -12h..+14h: a larger gap between date and date_unixtime means one of them is wrong. */
const MAX_PLAUSIBLE_OFFSET_MS = 15 * 3_600_000;

const camel = (key) => key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const isPrimitive = (value) => ['string', 'number', 'boolean'].includes(typeof value);

function pathName(value) {
	return typeof value === 'string' && !NOT_EXPORTED.test(value) ? value : null;
}

/** "2026-12-20T08:02:10" (local, no zone) -> epoch ms, shifted to UTC by the offset. Null when it does not parse. */
export function parseNaiveDate(value, utcOffsetMinutes) {
	const match = typeof value === 'string' ? NAIVE_DATE.exec(value) : null;
	if (!match) return null;
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
	return Date.UTC(year, month - 1, day, hour, minute, second) - utcOffsetMinutes * 60_000;
}

function resolveDate(raw, options, diag) {
	const unix = raw.date_unixtime === undefined || raw.date_unixtime === null ? null : Number(raw.date_unixtime) * 1000;
	const naive = parseNaiveDate(raw.date, 0); // as if UTC, only to compare with the unixtime
	const hasUnix = unix !== null && Number.isFinite(unix);

	if (hasUnix && naive !== null && Math.abs(naive - unix) > MAX_PLAUSIBLE_OFFSET_MS) diag?.count('dateMismatch');

	if (options.dateSource === 'date' || !hasUnix) {
		const local = parseNaiveDate(raw.date, options.utcOffsetMinutes);
		if (local !== null) {
			if (!hasUnix) diag?.count('dateFromLocalText');
			return new Date(local).toISOString();
		}
		if (!hasUnix) return toIsoDate(raw.date); // a full ISO string with a zone, if the exporter wrote one
	}
	return hasUnix ? new Date(unix).toISOString() : null;
}

function flatten(raw, options) {
	let parts;
	if (Array.isArray(raw.text_entities)) parts = raw.text_entities;
	else if (Array.isArray(raw.text)) parts = raw.text.map((part) => (typeof part === 'string' ? { type: 'plain', text: part } : part));
	else if (typeof raw.text === 'string') parts = [{ type: 'plain', text: raw.text }];
	else parts = [];

	let text = '';
	const entities = [];
	for (const part of parts) {
		if (typeof part?.text !== 'string') continue;
		let shown = part.text;
		if (part.type === 'text_link' && options.inlineLinks && typeof part.href === 'string' && !shown.includes(part.href)) {
			shown = `${shown} (${part.href})`;
		}
		text += shown;
		const type = ENTITY_TYPES[part.type];
		if (type) entities.push({ type, text: part.text, href: typeof part.href === 'string' ? part.href : null });
	}
	return { text, entities };
}

function describeAttachments(raw, diag) {
	const attachments = [];
	if (raw.photo !== undefined) {
		attachments.push({
			type: 'photo',
			name: pathName(raw.photo),
			sizeBytes: Number.isInteger(raw.photo_file_size) ? raw.photo_file_size : null,
		});
		if (pathName(raw.photo) === null) diag?.count('mediaNotExported');
	}
	if (raw.file !== undefined || raw.media_type !== undefined) {
		let type = 'document';
		if (raw.media_type !== undefined) {
			type = MEDIA_TYPES[raw.media_type] ?? 'other';
			if (!MEDIA_TYPES[raw.media_type]) diag?.count(`unknownMediaType:${String(raw.media_type).slice(0, 30)}`);
		}
		const path = pathName(raw.file);
		if (raw.file !== undefined && path === null) diag?.count('mediaNotExported');
		attachments.push({
			type: ATTACHMENT_TYPES.includes(type) ? type : 'other',
			name: typeof raw.file_name === 'string' ? raw.file_name : path,
			mimeType: typeof raw.mime_type === 'string' ? raw.mime_type : null,
			sizeBytes: Number.isInteger(raw.file_size) ? raw.file_size : null,
		});
	}
	if (raw.contact_information) attachments.push({ type: 'contact' });
	if (raw.location_information) attachments.push({ type: 'location' });
	if (raw.poll) attachments.push({ type: 'poll' });
	return attachments;
}

function renderExtras(raw, options, rendered) {
	const lines = [];
	const { labels } = options;
	if (raw.poll && options.renderPolls) {
		const answers = Array.isArray(raw.poll.answers) ? raw.poll.answers : [];
		const list = answers
			.filter((answer) => typeof answer?.text === 'string')
			.map((answer) => (Number.isInteger(answer.voters) ? `${answer.text} (${answer.voters})` : answer.text))
			.join('; ');
		lines.push(`[${labels.poll}] ${raw.poll.question ?? ''}${list ? ` — ${list}` : ''}`.trim());
		rendered.push('poll');
	}
	if (raw.contact_information && options.renderContacts) {
		const contact = raw.contact_information;
		const name = [contact.first_name, contact.last_name].filter(Boolean).join(' ');
		lines.push(`[${labels.contact}] ${[name, contact.phone_number].filter(Boolean).join(', ')}`.trim());
		rendered.push('contact');
	}
	if (raw.location_information && options.renderLocations) {
		const { latitude, longitude } = raw.location_information;
		const place = [raw.place_name, raw.address].filter((item) => typeof item === 'string' && item !== '').join(', ');
		lines.push(`[${labels.location}] ${place ? `${place}, ` : ''}${latitude}, ${longitude}`);
		rendered.push('location');
	}
	return lines;
}

function serviceDetails(raw) {
	const details = { action: typeof raw.action === 'string' ? raw.action : 'unknown' };
	for (const [key, value] of Object.entries(raw)) {
		if (SERVICE_BASE_KEYS.has(key) || value === null || value === undefined) continue;
		if (isPrimitive(value)) details[camel(key)] = value;
		else if (Array.isArray(value) && value.length <= 200 && value.every(isPrimitive)) details[camel(key)] = value;
	}
	return details;
}

function messageExtra(raw, options, rendered) {
	const extra = {};
	if (options.keepReactions && Array.isArray(raw.reactions)) {
		const reactions = raw.reactions
			.filter((reaction) => Number.isInteger(reaction?.count))
			.map((reaction) => ({ emoji: reaction.emoji ?? reaction.type ?? null, count: reaction.count }));
		if (reactions.length > 0) extra.reactions = reactions;
	}
	if (typeof raw.sticker_emoji === 'string') extra.stickerEmoji = raw.sticker_emoji;
	if (Number.isFinite(raw.duration_seconds)) extra.durationSeconds = raw.duration_seconds;
	if (typeof raw.via_bot === 'string') extra.viaBot = raw.via_bot;
	if (typeof raw.author === 'string') extra.postAuthor = raw.author; // signature of a channel post
	if (raw.forwarded_from_id !== undefined) extra.forwardedFromId = String(raw.forwarded_from_id);
	if (raw.reply_to_peer_id !== undefined) extra.replyToPeerId = String(raw.reply_to_peer_id);
	if (raw.poll) extra.poll = { question: raw.poll.question ?? null, closed: raw.poll.closed === true, totalVoters: raw.poll.total_voters ?? null };
	if (rendered.length > 0) extra.renderedIntoText = rendered;
	return extra;
}

/**
 * @param {object} raw one Telegram message
 * @param {{ chatId: string, diag?: { count(key: string): void } } & Partial<typeof DEFAULT_TELEGRAM_OPTIONS>} options
 * @throws {ChatDataContractError} when the message cannot satisfy the contract (no id, no usable date...)
 */
export function telegramMessageToNormalized(raw, options) {
	const { chatId, diag, ...rest } = options;
	const settings = { ...DEFAULT_TELEGRAM_OPTIONS, ...rest, labels: { ...DEFAULT_TELEGRAM_OPTIONS.labels, ...rest.labels } };
	if (typeof raw !== 'object' || raw === null) throw new ChatDataContractError('Telegram message must be an object');

	const isService = raw.type === 'service';
	const date = resolveDate(raw, settings, diag);
	if (date === null) throw new ChatDataContractError(`Message ${raw.id ?? '(no id)'} has no usable date`);

	const authorName = isService ? raw.actor : raw.from;
	const authorId = isService ? raw.actor_id : raw.from_id;
	if (typeof authorName !== 'string' || authorName === '') diag?.count('missingAuthorName');

	let text = '';
	let entities = [];
	let attachments = [];
	let extra;
	let replyToId = null;
	let editedAt = null;

	if (isService) {
		extra = { service: serviceDetails(raw) };
	} else {
		const flat = flatten(raw, settings);
		const rendered = [];
		const rendering = renderExtras(raw, settings, rendered);
		text = [flat.text, ...rendering].filter((part) => part !== '').join('\n');
		entities = flat.entities;
		attachments = describeAttachments(raw, diag);
		extra = messageExtra(raw, settings, rendered);
		if (raw.reply_to_message_id !== undefined && raw.reply_to_message_id !== null && raw.reply_to_peer_id === undefined) {
			replyToId = String(raw.reply_to_message_id);
		}
		if (raw.edited_unixtime) editedAt = toIsoDate(Number(raw.edited_unixtime));
		else if (raw.edited) {
			const edited = parseNaiveDate(raw.edited, settings.utcOffsetMinutes);
			editedAt = edited === null ? null : new Date(edited).toISOString();
		}
	}

	return normalizeMessage({
		id: raw.id,
		chatId,
		kind: isService ? 'service' : 'message',
		date,
		editedAt,
		author: {
			id: authorId ?? null,
			name: typeof authorName === 'string' && authorName.trim() !== '' ? authorName : authorId !== undefined && authorId !== null ? 'Deleted Account' : 'Unknown',
		},
		text,
		replyToId,
		forwardedFrom: typeof raw.forwarded_from === 'string' ? raw.forwarded_from : null,
		attachments,
		entities,
		extra: Object.keys(extra).length > 0 ? extra : undefined,
	}, { chatId });
}
