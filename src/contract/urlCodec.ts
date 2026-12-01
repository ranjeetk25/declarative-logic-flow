import pako from "pako";
import type { LogicDocument } from "../core/types";
import { parseLogicDocument } from "../schema";

const BASE64_URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_ENCODED_LENGTH = 512 * 1024;
const MAX_INFLATED_BYTES = 2 * 1024 * 1024;

const BASE64_STD_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const std =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < std.length; i++) {
    table[std.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Pure Uint8Array -> URL-safe base64 encoder (`+` -> `-`, `/` -> `_`, no `=` padding).
 * Works identically across browser, Bun, and Node without relying on Node `Buffer`.
 */
function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  const out: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;

    const c0 = b0 >> 2;
    const c1 = ((b0 & 0x03) << 4) | (b1 >> 4);
    const c2 = ((b1 & 0x0f) << 2) | (b2 >> 6);
    const c3 = b2 & 0x3f;

    out.push(BASE64_URL_ALPHABET[c0] ?? "");
    out.push(BASE64_URL_ALPHABET[c1] ?? "");
    if (hasB1) {
      out.push(BASE64_URL_ALPHABET[c2] ?? "");
    }
    if (hasB2) {
      out.push(BASE64_URL_ALPHABET[c3] ?? "");
    }
  }
  return out.join("");
}

/**
 * Pure URL-safe/standard base64 -> Uint8Array decoder.
 * Restores standard base64 characters and validates length and alphabet.
 */
function base64UrlToUint8Array(encoded: string): Uint8Array {
  if (encoded.length === 0) {
    throw new Error("Empty base64 payload.");
  }

  // Restore standard base64 alphabet and strip any existing padding before normalizing.
  const stdUnpadded = encoded
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/=+$/, "");

  if (stdUnpadded.length === 0 || stdUnpadded.length % 4 === 1) {
    throw new Error("Malformed base64url payload length.");
  }

  const remainder = stdUnpadded.length % 4;
  const padded =
    remainder === 0 ? stdUnpadded : stdUnpadded + "=".repeat(4 - remainder);

  const paddingCount = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  const outputLength = (padded.length / 4) * 3 - paddingCount;
  const bytes = new Uint8Array(outputLength);

  let outIdx = 0;
  for (let i = 0; i < padded.length; i += 4) {
    const ch0 = padded.charCodeAt(i);
    const ch1 = padded.charCodeAt(i + 1);
    const ch2 = padded.charCodeAt(i + 2);
    const ch3 = padded.charCodeAt(i + 3);

    const v0 = ch0 < 128 ? (BASE64_STD_LOOKUP[ch0] ?? -1) : -1;
    const v1 = ch1 < 128 ? (BASE64_STD_LOOKUP[ch1] ?? -1) : -1;
    const isPad2 = ch2 === 61; // '='
    const isPad3 = ch3 === 61; // '='
    const v2 = isPad2 ? 0 : ch2 < 128 ? (BASE64_STD_LOOKUP[ch2] ?? -1) : -1;
    const v3 = isPad3 ? 0 : ch3 < 128 ? (BASE64_STD_LOOKUP[ch3] ?? -1) : -1;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 || (isPad2 && !isPad3)) {
      throw new Error("Invalid character in base64url payload.");
    }

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outputLength) bytes[outIdx++] = (triple >> 16) & 0xff;
    if (!isPad2 && outIdx < outputLength)
      bytes[outIdx++] = (triple >> 8) & 0xff;
    if (!isPad3 && outIdx < outputLength) bytes[outIdx++] = triple & 0xff;
  }

  return bytes;
}

function extractPakoPayload(urlOrHash: string): string {
  const trimmed = urlOrHash.trim();
  if (!trimmed) {
    throw new Error("Cannot decode empty flow URL or hash.");
  }

  let fragment: string;
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx !== -1) {
    fragment = trimmed.slice(hashIdx + 1);
  } else {
    fragment = trimmed;
  }

  if (!fragment.startsWith("pako:")) {
    throw new Error(
      'Expected flow hash fragment to start with "#pako:" or "pako:".',
    );
  }

  const payload = fragment.slice("pako:".length);
  if (!payload) {
    throw new Error("Flow hash payload after pako: is empty.");
  }
  return payload;
}

/**
 * Serialize and compress a `LogicDocument` into a shareable `#pako:<base64url>` URL.
 * Strips any existing `#...` fragment on `baseUrl`.
 */
export function encodeFlowHashUrl(baseUrl: string, doc: LogicDocument): string {
  const hashIdx = baseUrl.indexOf("#");
  const cleanBase = hashIdx === -1 ? baseUrl : baseUrl.slice(0, hashIdx);
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  if (bytes.byteLength > MAX_INFLATED_BYTES)
    throw new Error("Flow document exceeds 2 MiB.");
  const compressed = pako.deflate(bytes);
  const encoded = uint8ArrayToBase64Url(compressed);
  if (encoded.length > MAX_ENCODED_LENGTH)
    throw new Error("Encoded flow payload exceeds 512 KiB.");
  return `${cleanBase}#pako:${encoded}`;
}

/**
 * Decode and schema-validate a `LogicDocument` from a `#pako:<base64url>` URL or fragment.
 */
export function decodeFlowHashUrl(urlOrHash: string): LogicDocument {
  const payload = extractPakoPayload(urlOrHash);
  if (payload.length > MAX_ENCODED_LENGTH)
    throw new Error("Encoded flow payload exceeds 512 KiB.");
  const bytes = base64UrlToUint8Array(payload);

  let inflated: string;
  try {
    const inflater = new pako.Inflate({ chunkSize: 16 * 1024 });
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    let total = 0;
    inflater.onData = (chunk) => {
      total += chunk.byteLength;
      if (total > MAX_INFLATED_BYTES)
        throw new Error("Inflated flow payload exceeds 2 MiB.");
      const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      chunks.push(decoder.decode(data, { stream: true }));
    };
    if (!inflater.push(bytes, true) || inflater.err)
      throw new Error(inflater.msg || "Invalid compressed flow payload.");
    chunks.push(decoder.decode());
    inflated = chunks.join("");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to decompress flow payload: ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(inflated);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse decompressed flow JSON: ${detail}`);
  }

  try {
    return parseLogicDocument(parsed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Decoded flow document failed schema validation: ${detail}`,
    );
  }
}
