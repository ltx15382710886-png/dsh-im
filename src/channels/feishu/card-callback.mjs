/**
 * The one parser for Feishu card callback values.
 *
 * The SDK forwards `action.value` and `action.form_value` either as a plain
 * object or as the JSON text of one, and the v2 payload sends a literal `null`
 * for an empty form value. Everything downstream of the raw boundary reads the
 * parsed shape from here, so the standalone bridge, the repair probe and the
 * read-only consumer cannot drift apart.
 */

const ABSENT = Object.freeze({ kind: 'absent' });
const NULL = Object.freeze({ kind: 'null' });
const INVALID = Object.freeze({ kind: 'invalid' });

/** @returns {{kind: 'absent'|'null'|'invalid'|'object', value?: object}} */
export function parseCallbackObject(value) {
  if (value === undefined) return ABSENT;
  if (value === null) return NULL;
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return INVALID;
    }
  }
  // A JSON string of `null`, an array or a scalar is not a callback object.
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return INVALID;
  return Object.freeze({ kind: 'object', value: candidate });
}

/** Normalize a single-select value without corrupting valid commas in an id/path. */
export function callbackSingleOption(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const selected = callbackSingleOption(entry);
      if (selected !== null) return selected;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    if ('value' in value) return callbackSingleOption(value.value);
    if ('option' in value) return callbackSingleOption(value.option);
    return null;
  }
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source) return null;
  if (source.startsWith('[') || source.startsWith('{') || source.startsWith('"')) {
    try {
      const parsed = JSON.parse(source);
      if (parsed !== value) return callbackSingleOption(parsed);
    } catch { /* plain value below */ }
  }
  return source;
}

/** Normalize multi-select values across current and legacy SDK shapes. */
export function callbackMultiOptionValues(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => callbackMultiOptionValues(entry));
  if (value && typeof value === 'object') {
    if ('value' in value) return callbackMultiOptionValues(value.value);
    if ('option' in value) return callbackMultiOptionValues(value.option);
    return [];
  }
  if (typeof value !== 'string') return [];
  const source = value.trim();
  if (!source) return [];
  if (source.startsWith('[') || source.startsWith('{') || source.startsWith('"')) {
    try {
      const parsed = JSON.parse(source);
      if (parsed !== value) return callbackMultiOptionValues(parsed);
    } catch { /* plain value below */ }
  }
  return source.split(',').map((entry) => entry.trim()).filter(Boolean);
}