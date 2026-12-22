export const UNSUPPORTED_RESPONSES_INPUT_TYPES = new Set(['tool_search_call', 'tool_search_output']);

/**
 * GitHub Copilot's agent host can send OpenAI-hosted tool-search items
 * (`tool_search_call` / `tool_search_output`) in `input` on follow-up turns of
 * `/responses`. Command Code rejects those item types with
 * `400 invalid_request_error` (`param: input`), so the compatibility filter
 * drops only those items and leaves every other item byte-semantically intact.
 *
 * Returns null when no change is needed so the original body can be forwarded
 * untouched.
 */
export function sanitizeResponsesPayload(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return null;
  if (!Array.isArray(parsedBody.input)) return null;
  const kept = [];
  const removed = [];
  for (const item of parsedBody.input) {
    if (item && typeof item === 'object' && !Array.isArray(item) && UNSUPPORTED_RESPONSES_INPUT_TYPES.has(item.type)) {
      removed.push(item.type);
    } else {
      kept.push(item);
    }
  }
  if (removed.length === 0) return null;
  return {
    body: { ...parsedBody, input: kept },
    removed,
    changed: true,
  };
}
