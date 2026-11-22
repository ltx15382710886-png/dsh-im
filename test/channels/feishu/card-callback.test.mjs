import assert from 'node:assert/strict';
import test from 'node:test';
import {
  callbackMultiOptionValues,
  callbackSingleOption,
  parseCallbackObject,
} from '../../../src/channels/feishu/card-callback.mjs';

test('the shared parser is the only card-value contract the three call sites read', () => {
  assert.equal(parseCallbackObject(undefined).kind, 'absent');
  assert.equal(parseCallbackObject(null).kind, 'null');
  assert.deepEqual(parseCallbackObject({ action: 'x' }), { kind: 'object', value: { action: 'x' } });
  const parsed = parseCallbackObject('{"action":"x","nonce":"n"}');
  assert.equal(parsed.kind, 'object');
  assert.deepEqual(parsed.value, { action: 'x', nonce: 'n' });
  // Malformed text, a JSON string of null, arrays and scalars are not objects.
  for (const invalid of ['', '   ', '{bad', 'null', '[]', '"text"', '42', 42, true, ['a']]) {
    assert.equal(parseCallbackObject(invalid).kind, 'invalid', String(invalid));
  }
});

test('select helpers keep the standalone scalar and multi-select semantics', () => {
  assert.equal(callbackSingleOption({ value: 'a' }), 'a');
  assert.equal(callbackSingleOption('workspace:team,one'), 'workspace:team,one');
  assert.equal(callbackSingleOption(['b', 'a']), 'b');
  assert.equal(callbackSingleOption(''), null);
  assert.equal(callbackSingleOption({}), null);
  assert.deepEqual(callbackMultiOptionValues('session-a,session-b'), ['session-a', 'session-b']);
  assert.deepEqual(callbackMultiOptionValues(''), []);
  assert.deepEqual(callbackMultiOptionValues([{ value: 'x' }, { option: 'y' }, ['z']]), ['x', 'y', 'z']);
  assert.deepEqual(callbackMultiOptionValues('["p","q"]'), ['p', 'q']);
});