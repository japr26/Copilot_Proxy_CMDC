import test from 'node:test';
import assert from 'node:assert/strict';
import { UNSUPPORTED_RESPONSES_INPUT_TYPES, sanitizeResponsesPayload } from '../src/compat.mjs';

const baseItems = [
  { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'system' }] },
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hola' }] },
  { type: 'function_call', name: 'view', arguments: '{}', call_id: 'call_1' },
  { type: 'tool_search_call', execution: 'client', call_id: 'call_2', status: 'completed', arguments: { query: 'mssql' } },
  { type: 'function_call_output', call_id: 'call_1', output: 'resultado' },
  { type: 'tool_search_output', execution: 'client', call_id: 'call_2', status: 'completed', tools: [] },
];

test('UNSUPPORTED_RESPONSES_INPUT_TYPES contains only the observed VS Code hosted tool-search items', () => {
  assert.deepEqual([...UNSUPPORTED_RESPONSES_INPUT_TYPES].sort(), ['tool_search_call', 'tool_search_output']);
});

test('sanitizeResponsesPayload drops only tool_search_call and tool_search_output items', () => {
  const payload = { model: 'deepseek/deepseek-v4.1-flash', stream: true, input: structuredClone(baseItems) };
  const result = sanitizeResponsesPayload(payload);
  assert.ok(result);
  assert.equal(result.changed, true);
  assert.deepEqual(result.removed, ['tool_search_call', 'tool_search_output']);
  assert.deepEqual(
    result.body.input.map((item) => item.type),
    ['message', 'message', 'function_call', 'function_call_output'],
  );
  assert.deepEqual(result.body.input[0], baseItems[0]);
  assert.deepEqual(result.body.input[2], baseItems[2]);
  assert.deepEqual(result.body.input[3], baseItems[4]);
  assert.equal(result.body.model, payload.model);
  assert.equal(result.body.stream, true);
  // Input array of the original payload is not mutated.
  assert.equal(payload.input.length, 6);
});

test('sanitizeResponsesPayload returns null when no item needs removal', () => {
  const payload = { model: 'm', input: baseItems.filter((item) => !item.type.startsWith('tool_search')) };
  assert.equal(sanitizeResponsesPayload(payload), null);
});

test('sanitizeResponsesPayload leaves non-array inputs and malformed bodies untouched', () => {
  assert.equal(sanitizeResponsesPayload(null), null);
  assert.equal(sanitizeResponsesPayload(undefined), null);
  assert.equal(sanitizeResponsesPayload([]), null);
  assert.equal(sanitizeResponsesPayload({ input: 'hola' }), null);
  assert.equal(sanitizeResponsesPayload({ input: [null, 'text', 42, { type: 'message' }] }), null);
  assert.equal(sanitizeResponsesPayload({ messages: [{ role: 'user', content: 'hola' }] }), null);
});

test('sanitizeResponsesPayload keeps every unrelated item even when it looks unusual', () => {
  const items = [
    { type: 'message', role: 'user', content: [] },
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' },
    { type: 'custom_tool_call', call_id: 'c1', name: 'tool', input: 'x' },
    { type: 'custom_tool_call_output', call_id: 'c1', output: 'y' },
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'z' }] },
    { type: 'web_search_call', id: 'ws1', status: 'completed' },
    { type: 'tool_search_call', call_id: 'c3' },
  ];
  const result = sanitizeResponsesPayload({ input: items });
  assert.ok(result);
  assert.deepEqual(result.removed, ['tool_search_call']);
  assert.equal(result.body.input.length, 6);
  assert.deepEqual(result.body.input.slice(0, 6), items.filter((item) => item.type !== 'tool_search_call'));
});
