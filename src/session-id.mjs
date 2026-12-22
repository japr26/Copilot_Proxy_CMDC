import crypto from 'node:crypto';

export const SESSION_HEADER = 'CommandCode-Session-Id';

// Headers the Command Code Provider API accepts as session affinity, in its documented fallback order.
export const NATIVE_SESSION_HEADERS = [
  'commandcode-session-id',
  'x-claude-code-session-id',
  'session-id',
  'session_id',
  'x-session-affinity',
  'x-deepseek-harness-session-id',
  'agent-session-id',
  'x-session-id',
];

const NATIVE_SESSION_HEADER_SET = new Set(NATIVE_SESSION_HEADERS);
const BODY_SESSION_FIELDS = ['prompt_cache_key', 'session_id', 'sessionId', 'conversation_id', 'conversationId'];
const METADATA_SESSION_FIELDS = ['session_id', 'sessionId', 'conversation_id', 'conversationId'];
const HASH_DOMAIN = 'commandcode-copilot-session-proxy:v2';
const FALLBACK_PREFIX = 'copilot-fallback-';

export function isValidSessionValue(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) return false;
  if (value === 'null' || value === 'undefined') return false;
  if (value.trim().length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function findNativeSessionHeader(headers = {}) {
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (!NATIVE_SESSION_HEADER_SET.has(lowerName)) continue;
    if (typeof value !== 'string') continue;
    const candidate = lowerName === 'commandcode-session-id' ? value : value.trim();
    if (!isValidSessionValue(candidate)) continue;
    return { name: lowerName, value: candidate };
  }
  return null;
}

export function findBodySessionHint(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return null;
  for (const field of BODY_SESSION_FIELDS) {
    if (isValidSessionValue(parsedBody[field])) return { field, value: parsedBody[field] };
  }
  if (parsedBody.metadata && typeof parsedBody.metadata === 'object' && !Array.isArray(parsedBody.metadata)) {
    for (const field of METADATA_SESSION_FIELDS) {
      const value = parsedBody.metadata[field];
      if (isValidSessionValue(value)) return { field: `metadata.${field}`, value };
    }
  }
  return null;
}

function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return stableStringify(part);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return stableStringify(content);
}

function extractFromMessages(parsedBody) {
  if (!Array.isArray(parsedBody?.messages)) return null;
  const firstUser = parsedBody.messages.find((message) => message && typeof message === 'object' && message.role === 'user');
  if (!firstUser) return null;
  const text = normalizeContent(firstUser.content);
  return text.trim().length > 0 ? text : null;
}

function extractFromResponses(parsedBody) {
  const input = parsedBody?.input;
  if (typeof input === 'string') return input.trim().length > 0 ? input : null;
  if (!Array.isArray(input)) return null;
  const firstUser = input.find((item) => item && typeof item === 'object' && item.role === 'user');
  if (!firstUser) return null;
  const content = firstUser.content !== undefined ? firstUser.content : firstUser.text;
  const text = normalizeContent(content);
  return text.trim().length > 0 ? text : null;
}

export function extractConversationSeed(parsedBody, endpoint) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return null;
  if (endpoint === '/responses') {
    const text = extractFromResponses(parsedBody);
    return text === null ? null : { format: 'responses', text };
  }
  if (endpoint === '/messages') {
    const text = extractFromMessages(parsedBody);
    return text === null ? null : { format: 'messages', text };
  }
  if (endpoint === '/chat/completions') {
    const text = extractFromMessages(parsedBody);
    return text === null ? null : { format: 'chat', text };
  }
  // Unknown endpoint: infer from the body shape so direct callers still work.
  if (parsedBody.input !== undefined || parsedBody.instructions !== undefined) {
    const text = extractFromResponses(parsedBody);
    return text === null ? null : { format: 'responses', text };
  }
  const text = extractFromMessages(parsedBody);
  return text === null ? null : { format: 'chat', text };
}

function hashSeed(format, text, salt) {
  const material = `${HASH_DOMAIN}|${format}|usr:${text}`;
  if (salt) return crypto.createHmac('sha256', salt).update(material).digest('hex');
  return crypto.createHash('sha256').update(material).digest('hex');
}

export function deriveSessionId(parsedBody, { endpoint, salt = '' } = {}) {
  const seed = extractConversationSeed(parsedBody, endpoint);
  if (!seed) return null;
  const digest = hashSeed(seed.format, seed.text, salt);
  return { sessionId: `copilot-${digest.slice(0, 32)}`, source: `derived-${seed.format}` };
}

export function resolveSession({
  headers = {},
  parsedBody = null,
  endpoint,
  isInference = false,
  salt = '',
  useBodyHints = true,
} = {}) {
  const native = findNativeSessionHeader(headers);
  if (native) {
    return { inject: false, source: 'native-header', headerName: native.name, sessionId: native.value };
  }
  if (!isInference) {
    return { inject: false, source: 'not-required', sessionId: null };
  }
  const hint = useBodyHints ? findBodySessionHint(parsedBody) : null;
  if (hint) {
    return { inject: true, source: `body-hint:${hint.field}`, sessionId: hint.value };
  }
  const derived = deriveSessionId(parsedBody, { endpoint, salt });
  if (derived) return { inject: true, ...derived };
  return { inject: true, source: 'fallback-random', sessionId: `${FALLBACK_PREFIX}${crypto.randomUUID()}` };
}
