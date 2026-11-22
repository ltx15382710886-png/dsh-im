import { callbackMultiOptionValues, callbackSingleOption, parseCallbackObject } from './card-callback.mjs';

function refusal(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

function optionalCardText(value) {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 16000) throw refusal('invalid-inbound');
  return value;
}

/** A card payload is copied and frozen all the way down: a journal reader owns nothing. */
function snapshot(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot));
  if (value && typeof value === 'object') {
    return Object.freeze(Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, snapshot(entry)]),
    ));
  }
  return value;
}

function present(key, value) {
  return value === undefined ? {} : { [key]: snapshot(value) };
}

const providerRedelivery = Object.freeze({
  kind: 'provider-redelivery', resumeCursor: false, gapPossible: true,
});

/** The first field that holds a usable identifier, in legacy-first order. */
function firstIdentifier(...values) {
  for (const value of values) {
    const found = identifier(value);
    if (found !== undefined) return found;
  }
  return undefined;
}

// 1e14 milliseconds is the year 5138, and 1e14 microseconds is 1973, so the two
// scales never overlap for a real event.
const MICROSECOND_FLOOR = 1e14;

/**
 * Card callbacks report `create_time` in microseconds and v2 event headers in
 * milliseconds. Both are normalised here; a payload without a usable instant is
 * refused instead of being stamped with the receipt time.
 */
function eventTimestamp(event) {
  const raw = event?.create_time ?? event?.header?.create_time;
  const numeric = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0)
    throw refusal('invalid-inbound');
  const milliseconds = numeric >= MICROSECOND_FLOOR ? numeric / 1000 : numeric;
  const timestamp = new Date(milliseconds);
  if (!Number.isFinite(timestamp.getTime())) throw refusal('invalid-inbound');
  return timestamp.toISOString();
}

/**
 * A card value is a plain object, the JSON text of one, or the v2 payload's
 * literal null. Parsing happens here, at the raw boundary, so nothing
 * downstream sees the string form; malformed text fails closed.
 */
function cardObject(key, value) {
  const parsed = parseCallbackObject(value);
  if (parsed.kind === 'absent') return {};
  if (parsed.kind === 'invalid') throw refusal('invalid-inbound');
  return { [key]: snapshot(parsed.kind === 'object' ? parsed.value : null) };
}

/**
 * Card callbacks carry no message or sender envelope, so the two ingress event
 * classes are told apart by their shape rather than by the socket handler that
 * delivered them.
 */
export function isExternalCardAction(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  return event.message === undefined && (event.action !== undefined || event.operator !== undefined);
}

export function normalizeExternalText(event, { botId, appId, botOpenId, fingerprint }) {
  const message = event?.message;
  const actorId = identifier(event?.sender?.sender_id?.open_id);
  const messageId = identifier(message?.message_id);
  const conversationId = identifier(message?.chat_id);
  const eventId = identifier(event?.event_id ?? event?.header?.event_id);
  const eventApp = event?.app_id ?? event?.header?.app_id;
  if (eventApp !== undefined && eventApp !== appId) throw refusal('account-changed');
  if (event?.sender?.sender_type === 'app' || event?.sender?.sender_type === 'bot') return null;
  if (event?.sender?.sender_type !== 'user'
    || !['p2p', 'group'].includes(message?.chat_type) || message?.message_type !== 'text') return null;
  if (message.chat_type === 'group' && !identifier(botOpenId)) throw refusal('account-unverified');
  if (message.mentions !== undefined && (!Array.isArray(message.mentions) || message.mentions.length > 100))
    throw refusal('invalid-inbound');
  const mentions = Object.freeze((message.mentions ?? []).map(mention => {
    const id = identifier(mention?.id?.open_id ?? mention?.open_id);
    const key = identifier(mention?.key);
    if (!id || !key) throw refusal('invalid-inbound');
    return Object.freeze({ id, key, ...(identifier(mention.name) ? { name: mention.name } : {}) });
  }));
  if (!actorId || !messageId || !conversationId || !eventId
    || !/^[a-f0-9]{64}$/.test(fingerprint ?? '')) throw refusal('invalid-inbound');
  let text;
  try { text = JSON.parse(message.content)?.text; } catch { throw refusal('invalid-inbound'); }
  if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw refusal('invalid-inbound');
  const milliseconds = Number(message.create_time);
  const timestamp = new Date(milliseconds);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || !Number.isFinite(timestamp.getTime()))
    throw refusal('invalid-inbound');
  const route = Object.freeze({
    messageId, conversationId, actorId,
    ...(identifier(message.thread_id) ? { threadId: message.thread_id } : {}),
    ...(identifier(message.root_id) ? { rootId: message.root_id } : {}),
    ...(identifier(message.parent_id) ? { parentId: message.parent_id } : {}),
  });
  return Object.freeze({
    version: 2, kind: 'text', channel: 'feishu', botId, fingerprint, eventId, messageId,
    actor: Object.freeze({ kind: 'user', id: actorId,
      ...(identifier(event.sender.sender_name) ? { name: event.sender.sender_name } : {}) }),
    conversation: Object.freeze({ kind: message.chat_type === 'group' ? 'group' : 'dm', id: conversationId }),
    mentions, mentionedAccount: mentions.some(mention => mention.id === botOpenId),
    at: timestamp.toISOString(), text, reply: route,
    replay: providerRedelivery,
  });
}

/**
 * A card action names its message and chat in `context`, with flat top-level
 * aliases for the legacy payload. Nothing else from the raw payload is copied,
 * so the evidence keeps the button's value, form fields and select choices
 * without the token or the tenant keys.
 */
export function normalizeExternalCard(event, { botId, appId, fingerprint }) {
  const eventApp = event?.app_id ?? event?.header?.app_id;
  if (eventApp !== undefined && eventApp !== appId) throw refusal('account-changed');
  const actorId = firstIdentifier(
    event?.operator?.open_id,
    event?.operator?.user_id,
    event?.operator?.operator_id?.open_id,
    event?.operator?.operator_id?.user_id,
    event?.open_id,
    event?.user_id,
  );
  const messageId = firstIdentifier(
    event?.context?.open_message_id, event?.open_message_id, event?.message_id);
  const conversationId = firstIdentifier(
    event?.context?.open_chat_id, event?.open_chat_id, event?.chat_id);
  const eventId = firstIdentifier(
    event?.event_id, event?.header?.event_id, event?.uuid, event?.header?.uuid);
  if (!actorId || !messageId || !conversationId || !eventId
    || !/^[a-f0-9]{64}$/.test(fingerprint ?? '')) throw refusal('invalid-inbound');
  const action = event?.action;
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw refusal('invalid-inbound');
  const at = eventTimestamp(event);
  return Object.freeze({
    version: 2, kind: 'card_action', channel: 'feishu', botId, fingerprint, eventId, messageId,
    actor: Object.freeze({ kind: 'user', id: actorId }),
    // A card callback never states whether its chat is a direct message.
    conversation: Object.freeze({ kind: 'unknown', id: conversationId }),
    at,
    card: Object.freeze({
      // The form field name when the card has one, otherwise the component kind.
      ...present('action', optionalCardText(action.name) ?? optionalCardText(action.tag)),
      ...cardObject('value', action.value),
      ...cardObject('formValue', action.form_value),
      ...present('inputValue', optionalCardText(action.input_value)),
      // Selects keep the standalone bridge's scalar/array semantics.
      ...(action.option === undefined ? {} : { option: callbackSingleOption(action.option) }),
      ...(action.options === undefined
        ? {}
        : { options: snapshot(callbackMultiOptionValues(action.options)) }),
    }),
    reply: Object.freeze({ messageId, conversationId, actorId }),
    replay: providerRedelivery,
  });
}

export class ExclusiveInboundConsumers {
  #entries = new Map();

  register(botId, { fingerprint, onEvent, signal }) {
    if (this.#entries.has(botId)) throw refusal('consumer-conflict');
    if (!/^[a-f0-9]{64}$/.test(fingerprint ?? '') || typeof onEvent !== 'function')
      throw refusal('bad-request');
    signal?.throwIfAborted();
    const controller = new AbortController();
    const entry = { fingerprint, onEvent, controller, dispose: undefined };
    const dispose = () => {
      if (this.#entries.get(botId) === entry) this.#entries.delete(botId);
      controller.abort(refusal('consumer-unavailable'));
      signal?.removeEventListener('abort', dispose);
    };
    entry.dispose = dispose;
    this.#entries.set(botId, entry);
    signal?.addEventListener('abort', dispose, { once: true });
    return dispose;
  }

  async accept(botId, evidence, signal) {
    const entry = this.#entries.get(botId);
    if (!entry) throw refusal('consumer-unavailable');
    if (entry.fingerprint !== evidence.fingerprint) throw refusal('account-changed');
    const deliverySignal = signal
      ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
    deliverySignal.throwIfAborted();
    let abort;
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(deliverySignal.reason);
      deliverySignal.addEventListener('abort', abort, { once: true });
      if (deliverySignal.aborted) abort();
    });
    let result;
    try {
      result = await Promise.race([entry.onEvent(evidence, { signal: deliverySignal }), interrupted]);
    } finally {
      deliverySignal.removeEventListener('abort', abort);
    }
    deliverySignal.throwIfAborted();
    if (this.#entries.get(botId) !== entry) throw refusal('consumer-unavailable');
    if (result?.accepted !== true) throw refusal('ingress-not-accepted');
    return { accepted: true };
  }

  signalFor(botId, fingerprint) {
    const entry = this.#entries.get(botId);
    if (!entry) throw refusal('consumer-unavailable');
    if (entry.fingerprint !== fingerprint) throw refusal('account-changed');
    return entry.controller.signal;
  }

  remove(botId) {
    const entry = this.#entries.get(botId);
    entry?.dispose();
  }

  close() {
    for (const botId of this.#entries.keys()) this.remove(botId);
  }
}
