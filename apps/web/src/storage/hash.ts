/**
 * Small hashing helper over Web Crypto (available in browsers and modern
 * Node test environments). SHA-256, hex-encoded.
 */
export async function createHash(algorithm: "SHA-256", bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest(algorithm, bytes as unknown as ArrayBuffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // No crypto.subtle (ancient browser): fall back to a length+sample digest.
  // It is weaker, but the transfer engine treats it as a change detector.
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a:${bytes.byteLength}:${h.toString(16)}`;
}
