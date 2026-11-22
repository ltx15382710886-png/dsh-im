import assert from 'node:assert/strict';
import test from 'node:test';
import { isExternalCardAction, normalizeExternalCard, normalizeExternalText, ExclusiveInboundConsumers } from '../../../src/channels/feishu/external-consumer.mjs';

const fingerprint = 'a'.repeat(64);
function event() {
  return {
    event_id: 'event-1', app_id: 'app',
    sender: { sender_type: 'user', sender_id: { open_id: 'actor' } },
    message: { message_id: 'message', chat_id: 'conversation', chat_type: 'group',
      message_type: 'text', content: JSON.stringify({ text: '@_user_1 hello' }),
      mentions: [{ id: { open_id: 'bot-open-id' }, key: '@_user_1', name: 'Platform Bot' }],
      create_time: '1790787600000', thread_id: 'thread', root_id: 'root', parent_id: 'parent' },
  };
}
function normalized(value = event()) {
  return normalizeExternalText(value, { botId: 'bot', appId: 'app', botOpenId: 'bot-open-id', fingerprint });
}

test('normalized authenticated text retains causal identities without raw payload or secrets', () => {
  const input = event();
  input.secret = 'private-material';
  const evidence = normalized(input);
  assert.equal(evidence.version, 2);
  assert.equal(evidence.kind, 'text');
  assert.deepEqual(evidence.reply, { messageId: 'message', conversationId: 'conversation', actorId: 'actor',
    threadId: 'thread', rootId: 'root', parentId: 'parent' });
  assert.equal(evidence.replay.gapPossible, true);
  assert.equal(Object.isFrozen(evidence.reply), true);
  assert.equal(JSON.stringify(evidence).includes('private-material'), false);
  input.message.chat_id = 'other';
  assert.equal(evidence.conversation.id, 'conversation');
  assert.throws(() => normalized({ ...input, app_id: 'other' }), { code: 'account-changed' });
  assert.equal(normalized({ ...input, sender: { sender_type: 'bot' } }), null);
  assert.equal(evidence.conversation.kind, 'group');
  assert.equal(evidence.mentionedAccount, true);
  assert.deepEqual(evidence.mentions, [{ id: 'bot-open-id', key: '@_user_1', name: 'Platform Bot' }]);
  assert.equal(Object.isFrozen(evidence.mentions[0]), true);
  assert.equal(normalized({ ...input, message: { ...input.message, chat_type: 'unknown' } }), null);
});

test('exclusive registration waits for durable acceptance and disposal never substitutes another consumer', async () => {
  const consumers = new ExclusiveInboundConsumers();
  let commit;
  const committed = new Promise(resolve => { commit = resolve; });
  let calls = 0;
  const dispose = consumers.register('bot', { fingerprint, onEvent: async () => {
    calls++; await committed; return { accepted: true };
  } });
  assert.throws(() => consumers.register('bot', { fingerprint, onEvent() {} }), { code: 'consumer-conflict' });
  let acknowledged = false;
  const pending = consumers.accept('bot', normalized()).then(() => { acknowledged = true; });
  await Promise.resolve();
  assert.equal(acknowledged, false);
  commit(); await pending;
  assert.equal(calls, 1);
  dispose(); dispose();
  await assert.rejects(consumers.accept('bot', normalized()), { code: 'consumer-unavailable' });
});

test('consumer loss during commit rejects acknowledgement even when a new registration appears', async () => {
  const consumers = new ExclusiveInboundConsumers();
  let commit;
  const committed = new Promise(resolve => { commit = resolve; });
  const dispose = consumers.register('bot', { fingerprint, onEvent: async () => {
    await committed; return { accepted: true };
  } });
  const pending = consumers.accept('bot', normalized());
  dispose();
  consumers.register('bot', { fingerprint, onEvent: async () => ({ accepted: true }) });
  commit();
  await assert.rejects(pending, { code: 'consumer-unavailable' });
  consumers.close();
});

test('fingerprint mismatch, uncommitted result and canceled registrations fail closed', async () => {
  const consumers = new ExclusiveInboundConsumers();
  const controller = new AbortController();
  let calls = 0;
  consumers.register('bot', { fingerprint, signal: controller.signal, onEvent: async () => {
    calls++; return { accepted: false };
  } });
  await assert.rejects(consumers.accept('bot', { ...normalized(), fingerprint: 'b'.repeat(64) }), { code: 'account-changed' });
  assert.equal(calls, 0);
  await assert.rejects(consumers.accept('bot', normalized()), { code: 'ingress-not-accepted' });
  controller.abort();
  await assert.rejects(consumers.accept('bot', normalized()), { code: 'consumer-unavailable' });
});


test('ordinary group text and another Bot mention retain context without implying attention for this account', () => {
  const input = event();
  input.message.mentions = [{ id: { open_id: 'other-bot' }, key: '@_user_2' }];
  const otherMention = normalized(input);
  assert.equal(otherMention.mentionedAccount, false);
  assert.deepEqual(otherMention.mentions, [{ id: 'other-bot', key: '@_user_2' }]);
  input.message.mentions = [];
  input.message.content = JSON.stringify({ text: 'ordinary team context' });
  assert.equal(normalized(input).mentionedAccount, false);
  assert.equal(normalized(input).text, 'ordinary team context');
  input.message.chat_type = 'p2p';
  assert.equal(normalized(input).conversation.kind, 'dm');
});

test('group evidence requires authenticated account identity and valid mention and timestamp fields', () => {
  assert.throws(() => normalizeExternalText(event(), { botId: 'bot', appId: 'app', fingerprint }), { code: 'account-unverified' });
  const input = event();
  input.message.mentions = [{ id: { open_id: 'bot-open-id' }, key: '' }];
  assert.throws(() => normalized(input), { code: 'invalid-inbound' });
  input.message.mentions = [];
  input.message.create_time = '9e99';
  assert.throws(() => normalized(input), { code: 'invalid-inbound' });
});

// The socket delivers card callbacks flat, and Feishu reports the instant in
// microseconds on the flat payload and in milliseconds on a v2 header.
const CARD_MICROSECONDS = '1790787600000000';
const CARD_MILLISECONDS = '1790787600000';
const CARD_AT = new Date(1790787600000).toISOString();

function cardEvent() {
  return {
    event_id: 'card-event-1', app_id: 'app',
    create_time: CARD_MICROSECONDS,
    operator: { open_id: 'actor', user_id: 'on_actor' },
    token: 'card-callback-token',
    action: {
      tag: 'select_static', option: 'week', options: ['mon', 'tue'], input_value: 'typed',
      form_value: { reason: 'trip', days: ['mon', 'tue'] }, value: { action: 'submit' },
    },
    context: { open_message_id: 'card-message', open_chat_id: 'card-chat' },
    host: 'im_message',
  };
}
function normalizedCard(value = cardEvent()) {
  return normalizeExternalCard(value, { botId: 'bot', appId: 'app', fingerprint });
}

test('card actions travel as a discriminated event that keeps the button payload', () => {
  const evidence = normalizedCard();
  assert.equal(evidence.version, 2);
  assert.equal(evidence.kind, 'card_action');
  assert.equal(evidence.channel, 'feishu');
  assert.equal(evidence.botId, 'bot');
  assert.equal(evidence.eventId, 'card-event-1');
  assert.equal(evidence.messageId, 'card-message');
  assert.equal(evidence.at, CARD_AT);
  assert.deepEqual(evidence.actor, { kind: 'user', id: 'actor' });
  assert.deepEqual(evidence.conversation, { kind: 'unknown', id: 'card-chat' });
  assert.deepEqual(evidence.reply, { messageId: 'card-message', conversationId: 'card-chat', actorId: 'actor' });
  assert.equal(evidence.card.action, 'select_static');
  assert.deepEqual(evidence.card.value, { action: 'submit' });
  assert.deepEqual(evidence.card.formValue, { reason: 'trip', days: ['mon', 'tue'] });
  assert.equal(evidence.card.inputValue, 'typed');
  assert.equal(evidence.card.option, 'week');
  assert.deepEqual(evidence.card.options, ['mon', 'tue']);
  assert.equal(evidence.replay.gapPossible, true);
  assert.equal(JSON.stringify(evidence).includes('card-callback-token'), false);
  assert.equal(JSON.stringify(evidence).includes('on_actor'), false);
});

test('card value and form value accept the JSON text the SDK forwards', () => {
  const input = cardEvent();
  input.action.value = JSON.stringify({ action: 'submit', page: 2 });
  input.action.form_value = JSON.stringify({ reason: 'trip', tags: ['a', 'b'] });
  const evidence = normalizedCard(input);
  assert.deepEqual(evidence.card.value, { action: 'submit', page: 2 });
  assert.deepEqual(evidence.card.formValue, { reason: 'trip', tags: ['a', 'b'] });
  assert.equal(typeof evidence.card.value, 'object');
  assert.equal(typeof evidence.card.formValue, 'object');
  // A JSON string of something that is not a JSON object is still refused.
  for (const invalid of ['[]', '"text"', '42', 'null', '{bad', '', '   ']) {
    assert.throws(() => normalizedCard({ ...cardEvent(), action: { ...cardEvent().action, value: invalid } }),
      { code: 'invalid-inbound' }, invalid);
  }
  for (const invalid of [42, true, ['a'], 'null', '""']) {
    assert.throws(() => normalizedCard({ ...cardEvent(), action: { ...cardEvent().action, form_value: invalid } }),
      { code: 'invalid-inbound' }, String(invalid));
  }
});

test('an empty v2 form value stays null instead of becoming a refusal', () => {
  const input = cardEvent();
  input.action.value = null;
  input.action.form_value = null;
  const evidence = normalizedCard(input);
  assert.equal(evidence.card.value, null);
  assert.equal(evidence.card.formValue, null);
  assert.equal('value' in evidence.card, true);
  // The literal null is allowed; the string form of it is malformed text.
  assert.throws(
    () => normalizedCard({ ...cardEvent(), action: { ...cardEvent().action, value: 'null' } }),
    { code: 'invalid-inbound' },
  );
  assert.throws(
    () => normalizedCard({ ...cardEvent(), action: { ...cardEvent().action, form_value: '"null"' } }),
    { code: 'invalid-inbound' },
  );
});

test('card selects follow the standalone scalar and multi-select semantics', () => {
  const csv = cardEvent();
  csv.action.options = 'session-a,session-b';
  assert.deepEqual(normalizedCard(csv).card.options, ['session-a', 'session-b']);
  assert.equal(Object.isFrozen(normalizedCard(csv).card.options), true);

  const empty = cardEvent();
  empty.action.options = '';
  assert.deepEqual(normalizedCard(empty).card.options, []);

  const wrapped = cardEvent();
  wrapped.action.option = { value: 'a' };
  assert.equal(normalizedCard(wrapped).card.option, 'a');

  const nested = cardEvent();
  nested.action.options = [{ value: 'x' }, { option: 'y' }, ['z']];
  assert.deepEqual(normalizedCard(nested).card.options, ['x', 'y', 'z']);

  // A scalar id keeps its own commas; only multi-select text is split.
  const commaId = cardEvent();
  commaId.action.option = 'workspace:team,one';
  assert.equal(normalizedCard(commaId).card.option, 'workspace:team,one');
});

test('card identity accepts the flat and legacy shapes the standalone bridge reads', () => {
  const flat = cardEvent();
  flat.operator = { operator_id: { user_id: 'legacy-actor' } };
  flat.open_message_id = 'flat-message';
  flat.chat_id = 'flat-chat';
  flat.uuid = 'flat-event';
  delete flat.context;
  delete flat.event_id;
  const flatEvidence = normalizedCard(flat);
  assert.equal(flatEvidence.actor.id, 'legacy-actor');
  assert.equal(flatEvidence.messageId, 'flat-message');
  assert.equal(flatEvidence.conversation.id, 'flat-chat');
  assert.equal(flatEvidence.eventId, 'flat-event');

  const topLevel = cardEvent();
  topLevel.operator = { operator_id: { open_id: 'nested-actor' } };
  delete topLevel.context;
  topLevel.message_id = 'top-message';
  topLevel.open_chat_id = 'top-chat';
  delete topLevel.event_id;
  topLevel.header = { uuid: 'header-uuid' };
  const topEvidence = normalizedCard(topLevel);
  assert.equal(topEvidence.actor.id, 'nested-actor');
  assert.equal(topEvidence.messageId, 'top-message');
  assert.equal(topEvidence.conversation.id, 'top-chat');
  assert.equal(topEvidence.eventId, 'header-uuid');

  const bare = cardEvent();
  bare.operator = { user_id: 'user-only' };
  bare.open_id = 'top-actor';
  assert.equal(normalizedCard(bare).actor.id, 'user-only');
  assert.equal(normalizedCard({ ...cardEvent(), operator: { user_id: 'top-fallback' }, open_id: 'ignored' }).actor.id,
    'top-fallback');
});

test('card time accepts microseconds and milliseconds and refuses anything else', () => {
  const header = cardEvent();
  delete header.create_time;
  header.header = { create_time: CARD_MILLISECONDS };
  assert.equal(normalizedCard(header).at, CARD_AT);
  const flatMilliseconds = { ...cardEvent(), create_time: CARD_MILLISECONDS };
  assert.equal(normalizedCard(flatMilliseconds).at, CARD_AT);
  for (const missing of [undefined, null, '', '   ', 'yesterday', 0, -1, Number.NaN, Infinity, true, {}]) {
    const input = { ...cardEvent(), create_time: missing };
    assert.throws(() => normalizedCard(input), { code: 'invalid-inbound' }, String(missing));
  }
  const noTime = cardEvent();
  delete noTime.create_time;
  assert.throws(() => normalizedCard(noTime), { code: 'invalid-inbound' });
});

test('card selects keep the scalar choice and the multi-select array apart', () => {
  const multi = cardEvent();
  delete multi.action.option;
  multi.action.tag = 'multi_select_static';
  assert.deepEqual(normalizedCard(multi).card.options, ['mon', 'tue']);
  assert.equal('option' in normalizedCard(multi).card, false);
  const single = cardEvent();
  delete single.action.options;
  single.action.option = 'thu';
  assert.equal(normalizedCard(single).card.option, 'thu');
  assert.equal('options' in normalizedCard(single).card, false);
  const form = cardEvent();
  form.action = { name: 'reason', form_value: { reason: 'trip' } };
  assert.equal(normalizedCard(form).card.action, 'reason');
});

test('card action and input text survive beyond identifier length without becoming unbounded', () => {
  const input = cardEvent();
  input.action.tag = 'a'.repeat(600);
  input.action.input_value = 'b'.repeat(600);
  const evidence = normalizedCard(input);
  assert.equal(evidence.card.action.length, 600);
  assert.equal(evidence.card.inputValue.length, 600);
  input.action.tag = 'a'.repeat(16001);
  assert.throws(() => normalizedCard(input), { code: 'invalid-inbound' });
  input.action.tag = 'valid';
  input.action.input_value = 'b'.repeat(16001);
  assert.throws(() => normalizedCard(input), { code: 'invalid-inbound' });
  input.action.input_value = { value: 'not free text' };
  assert.throws(() => normalizedCard(input), { code: 'invalid-inbound' });
});

test('card evidence is deep frozen so a journal reader cannot rewrite nested values', () => {
  const input = cardEvent();
  input.action.form_value = { reason: 'trip', days: ['mon', 'tue'], nested: { deep: ['x'] } };
  const evidence = normalizedCard(input);
  assert.equal(Object.isFrozen(evidence), true);
  assert.equal(Object.isFrozen(evidence.card), true);
  assert.equal(Object.isFrozen(evidence.card.options), true);
  assert.equal(Object.isFrozen(evidence.card.formValue), true);
  assert.equal(Object.isFrozen(evidence.card.formValue.days), true);
  assert.equal(Object.isFrozen(evidence.card.formValue.nested), true);
  assert.equal(Object.isFrozen(evidence.card.formValue.nested.deep), true);
  assert.equal(Object.isFrozen(evidence.reply), true);
  assert.throws(() => { evidence.card.options.push('wed'); }, TypeError);
  assert.throws(() => { evidence.card.formValue.nested.deep.push('y'); }, TypeError);
  assert.throws(() => { evidence.card.formValue.reason = 'changed'; }, TypeError);
  // The evidence must not alias the caller's payload.
  input.action.form_value.nested.deep.push('mutated-after');
  assert.deepEqual(evidence.card.formValue.nested.deep, ['x']);
});

test('card evidence falls back to header identity and refuses another account', () => {
  const wrapped = cardEvent();
  delete wrapped.event_id;
  delete wrapped.app_id;
  delete wrapped.create_time;
  wrapped.header = { event_id: 'header-event', app_id: 'app', create_time: CARD_MILLISECONDS };
  const evidence = normalizedCard(wrapped);
  assert.equal(evidence.eventId, 'header-event');
  assert.equal(evidence.at, CARD_AT);
  assert.throws(() => normalizedCard({ ...cardEvent(), app_id: 'other' }), { code: 'account-changed' });
  assert.throws(
    () => normalizeExternalCard(cardEvent(), { botId: 'bot', appId: 'app', fingerprint: 'nope' }),
    { code: 'invalid-inbound' },
  );
});

test('a card event without a complete identity never becomes a partial accepted event', () => {
  for (const remove of [
    (value) => delete value.operator,
    (value) => { delete value.operator.open_id; delete value.operator.user_id; },
    (value) => delete value.context.open_message_id,
    (value) => delete value.context.open_chat_id,
    (value) => delete value.event_id,
    (value) => { value.action = undefined; },
    (value) => { value.action = 'button'; },
  ]) {
    const input = cardEvent();
    remove(input);
    let produced;
    assert.throws(() => { produced = normalizedCard(input); }, { code: 'invalid-inbound' });
    assert.equal(produced, undefined);
  }
});

test('ingress classifies the two event shapes without consulting a channel handler', () => {
  assert.equal(isExternalCardAction(cardEvent()), true);
  assert.equal(isExternalCardAction({ operator: { open_id: 'actor' } }), true);
  assert.equal(isExternalCardAction(event()), false);
  assert.equal(isExternalCardAction(undefined), false);
  assert.equal(isExternalCardAction([]), false);
  assert.equal(isExternalCardAction({ message: { message_id: 'm' }, action: {} }), false);
  assert.equal(normalized().kind, 'text');
  assert.equal(normalized().version, 2);
});
