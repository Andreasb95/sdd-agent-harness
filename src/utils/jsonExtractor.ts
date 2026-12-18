/**
 * Extracts a JSON object string from an LLM response.
 * Prefers fenced ```json blocks, then scans balanced `{...}` blocks while respecting string literals.
 */
export function extractJsonString(rawText: string): string {
  const fencedMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fencedMatch) {
    return fencedMatch[1].trim();
  }

  let bestFallback = '';
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (inString) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        const candidate = rawText.slice(start, i + 1);
        try {
          const parsed: unknown = JSON.parse(candidate);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return candidate;
          }
        } catch {
          if (candidate.length > bestFallback.length) {
            bestFallback = candidate;
          }
        }
        start = -1;
      }
    }
  }

  return bestFallback || rawText.trim();
}
