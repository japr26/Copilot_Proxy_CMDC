import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NATIVE_SESSION_HEADERS,
  SESSION_HEADER,
  deriveSessionId,
  extractConversationSeed,
  findBodySessionHint,
  findNativeSessionHeader,
  isValidSessionValue,
  normalizeContent,
  resolveSession,
} from '../src/session-id.mjs';

const DERIVED_PATTERN = /^copilot-[0-9a-f]{32}$/;
const FALLBACK_PATTERN = /^copilot-fallback-[0-9a-f-]{36}$/;

test('isValidSessionValue accepts printable ASCII up to 256 chars and rejects invalid values', () => {
  assert.equal(isValidSessionValue('conv-123'), true);
  assert.equal(isValidSessionValue('a'.repeat(256)), true);
  assert.equal(isValidSessionValue('id with spaces'), true);
  assert.equal(isValidSessionValue(''), false);
  assert.equal(isValidSessionValue('   '), false);
  assert.equal(isValidSessionValue('a'.repeat(257)), false);
  assert.equal(isValidSessionValue('null'), false);
  assert.equal(isValidSessionValue('undefined'), false);
  assert.equal(isValidSessionValue('line\nbreak'), false);
  assert.equal(isValidSessionValue('non-ascii-á'), false);
  assert.equal(isValidSessionValue(123), false);
  assert.equal(isValidSessionValue(null), false);
});

test('findNativeSessionHeader recognizes every documented Command Code fallback header', () => {
  for (const header of NATIVE_SESSION_HEADERS) {
    const found = findNativeSessionHeader({ [header]: `native-${header}` });
    assert.deepEqual(found, { name: header, value: `native-${header}` });
  }
  assert.equal(findNativeSessionHeader({ 'x-session-id': '  trimmed-id  ' }).value, 'trimmed-id');
  assert.equal(findNativeSessionHeader({ 'x-session-id': 'null' }), null);
  assert.equal(findNativeSessionHeader({ 'x-session-id': '   ' }), null);
  assert.equal(findNativeSessionHeader({ 'X-Session-Id': 'mixed-case' }).name, 'x-session-id');
  assert.equal(findNativeSessionHeader({ 'x-other': 'value' }), null);
});

test('findBodySessionHint picks valid body hints and ignores invalid ones', () => {
  assert.deepEqual(findBodySessionHint({ prompt_cache_key: 'conv-abc' }), { field: 'prompt_cache_key', value: 'conv-abc' });
  assert.deepEqual(findBodySessionHint({ session_id: 'conv-1' }), { field: 'session_id', value: 'conv-1' });
  assert.deepEqual(findBodySessionHint({ metadata: { sessionId: 'conv-2' } }), {
    field: 'metadata.sessionId',
    value: 'conv-2',
  });
  assert.equal(findBodySessionHint({ prompt_cache_key: 'null' }), null);
  assert.equal(findBodySessionHint({ prompt_cache_key: 'a'.repeat(257) }), null);
  assert.equal(findBodySessionHint({ metadata: { session_id: '' } }), null);
  assert.equal(findBodySessionHint(null), null);
  assert.equal(findBodySessionHint([]), null);
});

test('normalizeContent extracts text from strings and content blocks deterministically', () => {
  assert.equal(normalizeContent('hola'), 'hola');
  assert.equal(normalizeContent([{ type: 'text', text: 'hola' }]), 'hola');
  assert.equal(normalizeContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(
    normalizeContent([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      { type: 'text', text: 'describe' },
    ]),
    '{"image_url":{"url":"data:image/png;base64,AAA"},"type":"image_url"}\ndescribe',
  );
  assert.equal(normalizeContent({ b: 1, a: 2 }), normalizeContent({ a: 2, b: 1 }));
  assert.equal(normalizeContent(undefined), '');
});

test('deriveSessionId for Chat Completions is stable across growing history and system prompt drift', () => {
  const systemA = 'Eres Copilot. Entorno: repo X.';
  const systemB = `${systemA} Modo: Agente. Herramientas: shell, read.`;
  const turn1 = {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: systemA },
      { role: 'user', content: 'explica el bug' },
    ],
  };
  const turn2 = {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: systemB },
      { role: 'user', content: 'explica el bug' },
      { role: 'assistant', content: 'claro' },
      { role: 'user', content: 'ahora corrigelo' },
    ],
  };
  const first = deriveSessionId(turn1, { endpoint: '/chat/completions' });
  const second = deriveSessionId(turn2, { endpoint: '/chat/completions' });
  assert.match(first.sessionId, DERIVED_PATTERN);
  assert.equal(first.source, 'derived-chat');
  assert.equal(first.sessionId, second.sessionId);

  const turn1Blocks = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'explica el bug' }] }],
  };
  assert.equal(deriveSessionId(turn1Blocks, { endpoint: '/chat/completions' }).sessionId, first.sessionId);

  const otherUser = deriveSessionId(
    { messages: [{ role: 'system', content: systemA }, { role: 'user', content: 'otra pregunta' }] },
    { endpoint: '/chat/completions' },
  );
  assert.notEqual(otherUser.sessionId, first.sessionId);
  assert.match(otherUser.sessionId, DERIVED_PATTERN);
});

test('deriveSessionId for Responses API is stable when input grows, ignores instructions, and hashes only the first user message', () => {
  const instructionsA = 'Eres Copilot en modo Ask.';
  const instructionsB = 'Eres Copilot en modo Agente con herramientas.';
  const developer = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructionsA }] };
  const user1 = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'explica el bug' }] };
  const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'claro' }] };
  const user2 = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ahora corrigelo' }] };

  const first = deriveSessionId({ model: 'gpt-6.3-astra', instructions: instructionsA, input: [developer, user1] }, { endpoint: '/responses' });
  const second = deriveSessionId(
    { model: 'gpt-6.3-astra', instructions: instructionsB, input: [developer, user1, assistant, user2] },
    { endpoint: '/responses' },
  );
  assert.equal(first.source, 'derived-responses');
  assert.match(first.sessionId, DERIVED_PATTERN);
  assert.equal(first.sessionId, second.sessionId);

  const stringInput = deriveSessionId({ instructions: instructionsB, input: 'explica el bug' }, { endpoint: '/responses' });
  assert.equal(stringInput.sessionId, first.sessionId);

  const otherUser = deriveSessionId(
    { instructions: instructionsA, input: [developer, { role: 'user', content: [{ type: 'input_text', text: 'otra cosa' }] }] },
    { endpoint: '/responses' },
  );
  assert.notEqual(otherUser.sessionId, first.sessionId);
});

test('deriveSessionId for Messages API is stable across system prompt changes and content blocks', () => {
  const first = deriveSessionId(
    {
      model: 'claude-sonnet-4-6',
      system: 'Proyecto A: reglas alpha',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hola' }],
    },
    { endpoint: '/messages' },
  );
  const second = deriveSessionId(
    {
      model: 'claude-sonnet-4-6',
      system: [{ type: 'text', text: 'Proyecto B: reglas beta completamente distintas' }],
      max_tokens: 10,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hola' }] },
        { role: 'assistant', content: 'respuesta' },
        { role: 'user', content: 'sigue' },
      ],
    },
    { endpoint: '/messages' },
  );
  assert.equal(first.source, 'derived-messages');
  assert.match(first.sessionId, DERIVED_PATTERN);
  assert.equal(first.sessionId, second.sessionId);

  const other = deriveSessionId(
    { system: 'Proyecto A', messages: [{ role: 'user', content: 'otra cosa' }] },
    { endpoint: '/messages' },
  );
  assert.notEqual(other.sessionId, first.sessionId);
});

test('extractConversationSeed returns null when no user message can be found', () => {
  assert.equal(extractConversationSeed({ messages: [{ role: 'system', content: 'sys' }] }, '/chat/completions'), null);
  assert.equal(
    extractConversationSeed({ input: [{ type: 'function_call_output', call_id: '1', output: 'ok' }] }, '/responses'),
    null,
  );
  assert.equal(extractConversationSeed({ messages: [] }, '/messages'), null);
  assert.equal(extractConversationSeed(null, '/responses'), null);
});

test('salt switches SHA-256 to keyed HMAC without breaking stability', () => {
  const body = { messages: [{ role: 'user', content: 'hola' }] };
  const plain = deriveSessionId(body, { endpoint: '/chat/completions' });
  const saltedA = deriveSessionId(body, { endpoint: '/chat/completions', salt: 'salt-a' });
  const saltedB = deriveSessionId(body, { endpoint: '/chat/completions', salt: 'salt-b' });
  assert.equal(deriveSessionId(body, { endpoint: '/chat/completions', salt: 'salt-a' }).sessionId, saltedA.sessionId);
  assert.notEqual(saltedA.sessionId, plain.sessionId);
  assert.notEqual(saltedA.sessionId, saltedB.sessionId);
  assert.match(saltedA.sessionId, DERIVED_PATTERN);
});

test('resolveSession prefers valid native headers over everything else', () => {
  const parsedBody = { prompt_cache_key: 'body-hint', messages: [{ role: 'user', content: 'hola' }] };
  const result = resolveSession({
    headers: { 'x-session-id': 'native-opencode' },
    parsedBody,
    endpoint: '/chat/completions',
    isInference: true,
  });
  assert.deepEqual(result, {
    inject: false,
    source: 'native-header',
    headerName: 'x-session-id',
    sessionId: 'native-opencode',
  });
});

test('resolveSession uses a valid body hint, otherwise derives, and falls back to a random UUID only when nothing is derivable', () => {
  const hinted = resolveSession({
    headers: {},
    parsedBody: { prompt_cache_key: 'conv-123', messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/responses',
    isInference: true,
  });
  assert.equal(hinted.inject, true);
  assert.equal(hinted.sessionId, 'conv-123');
  assert.equal(hinted.source, 'body-hint:prompt_cache_key');

  const hintDisabled = resolveSession({
    headers: {},
    parsedBody: { prompt_cache_key: 'conv-123', messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/chat/completions',
    isInference: true,
    useBodyHints: false,
  });
  assert.equal(hintDisabled.inject, true);
  assert.match(hintDisabled.sessionId, DERIVED_PATTERN);
  assert.equal(hintDisabled.source, 'derived-chat');

  const invalidHint = resolveSession({
    headers: {},
    parsedBody: { prompt_cache_key: 'null', messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/chat/completions',
    isInference: true,
  });
  assert.equal(invalidHint.inject, true);
  assert.match(invalidHint.sessionId, DERIVED_PATTERN);
  assert.equal(invalidHint.source, 'derived-chat');

  const nativeWins = resolveSession({
    headers: { [SESSION_HEADER]: 'native-uuid' },
    parsedBody: { prompt_cache_key: 'conv-123', messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/responses',
    isInference: true,
  });
  assert.equal(nativeWins.inject, false);
  assert.equal(nativeWins.sessionId, 'native-uuid');

  const invalidNative = resolveSession({
    headers: { [SESSION_HEADER]: 'null' },
    parsedBody: { messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/chat/completions',
    isInference: true,
  });
  assert.equal(invalidNative.inject, true);
  assert.match(invalidNative.sessionId, DERIVED_PATTERN);

  const fallbackA = resolveSession({ headers: {}, parsedBody: null, endpoint: '/chat/completions', isInference: true });
  const fallbackB = resolveSession({ headers: {}, parsedBody: null, endpoint: '/chat/completions', isInference: true });
  assert.equal(fallbackA.inject, true);
  assert.equal(fallbackA.source, 'fallback-random');
  assert.match(fallbackA.sessionId, FALLBACK_PATTERN);
  assert.notEqual(fallbackA.sessionId, fallbackB.sessionId);
});

test('resolveSession does not inject on non-inference endpoints', () => {
  const result = resolveSession({
    headers: {},
    parsedBody: { messages: [{ role: 'user', content: 'hola' }] },
    endpoint: '/systemone',
    isInference: false,
  });
  assert.deepEqual(result, { inject: false, source: 'not-required', sessionId: null });
});
