import { RE2JS } from "re2js";

const MAX_PATTERN_LENGTH = 512;
const MAX_INPUT_LENGTH = 64 * 1024;
const MAX_REPEAT_EXPANSION = 128;
export const INVALID_REGEX_MESSAGE =
  "Regular expression is invalid, unsupported, or exceeds the pattern budget.";

function hasBoundedRepeats(pattern: string): boolean {
  let expansion = 1;
  // Ignore escaped characters and bracket expressions before inspecting repeats.
  const tokens = /\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|\{(\d+)(?:,(\d*))?\}/g;
  for (const [, min, max] of pattern.matchAll(tokens)) {
    if (min === undefined) continue;
    const copies = max === "" ? Number(min) + 1 : Number(max ?? min);
    expansion *= Math.max(1, copies);
    if (expansion > MAX_REPEAT_EXPANSION) return false;
  }
  return true;
}

/** Compile the supported RE2 subset and cap work for a single input. */
export function compileSafeRegex(
  pattern: string,
  flags = "",
): ((input: string) => boolean) | null {
  if (pattern.length > MAX_PATTERN_LENGTH || !hasBoundedRepeats(pattern))
    return null;
  try {
    let options = 0;
    if (flags.includes("i")) options |= RE2JS.CASE_INSENSITIVE;
    if (flags.includes("m")) options |= RE2JS.MULTILINE;
    if (flags.includes("s")) options |= RE2JS.DOTALL;
    const expression = flags.includes("y") ? `\\A(?:${pattern})` : pattern;
    const regex = RE2JS.compile(expression, options);
    return (input) => input.length <= MAX_INPUT_LENGTH && regex.test(input);
  } catch {
    return null;
  }
}
