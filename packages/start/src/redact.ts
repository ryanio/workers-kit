/**
 * What counts as a secret by name, shared by the structured logs and the
 * Sentry options, and the rewrite that takes secrets out of URLs.
 */

export const DEFAULT_REDACT = [
  "email",
  "ip",
  "ipAddress",
  "token",
  "authorization",
  "password",
  "secret",
  "cookie",
  "apiKey",
  "privateKey",
  "secretKey",
  "secretAccessKey",
  "jwt",
  "assertion",
  "session",
  "sessionId",
  "signature",
  "credential",
];

/**
 * Splits `accessToken`, `x-auth-token` and `IP_ADDRESS` into lowercase words,
 * each without a plural `s`, so `cookies` matches `cookie` and `secrets`
 * matches `secret`.
 */
export function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((word) =>
      word.length > 2 && word.endsWith("s") && !word.endsWith("ss")
        ? word.slice(0, -1)
        : word,
    );
}

export function endsWith(parts: string[], pattern: string[]): boolean {
  return (
    pattern.length <= parts.length &&
    pattern.every(
      (word, i) => parts[parts.length - pattern.length + i] === word,
    )
  );
}

export function matcher(entries: string[]): (key: string) => boolean {
  const patterns = entries.map(words).filter((w) => w.length > 0);
  return (key) => {
    const parts = words(key);
    return patterns.some((p) => endsWith(parts, p));
  };
}

const PLACEHOLDER = "[redacted]";

/** Query names that hold a credential in a URL, on top of `DEFAULT_REDACT`. */
const secretParam = matcher([
  ...DEFAULT_REDACT,
  "key",
  "apikey",
  "auth",
  "sig",
  "pass",
  "passwd",
  "pwd",
]);

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
/** IPFS content ids: public, and as random to look at as a key. */
const CID = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;
/** Twenty or more lower case letters and digits in a row, with both present. */
const LOWERCASE_KEY =
  /(?:^|[-_])(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{20,}(?:$|[-_])/;
const HEX = /^[\da-f]+$/i;
const RUN = /[A-Z]?[a-z]+|[A-Z]+|\d+/g;

/**
 * Whether text reads as random characters and not as words: a slug or a
 * camelCase name is made of long runs of letters, and a key changes between
 * upper case, lower case and digits every character or two.
 */
function looksRandom(text: string): boolean {
  const runs = text.match(RUN);
  if (!runs) return false;
  return runs.join("").length / runs.length < 3.5;
}

/**
 * Whether a path segment is a key. Right after a version (`/v2/<key>`, where
 * RPC providers put it) any random segment is. Elsewhere it must be longer and
 * mix upper and lower case, because hashes, addresses and database ids sit
 * there. A UUID, a `0x` value and an IPFS content id are never keys.
 */
function isKeySegment(segment: string, afterVersion: boolean): boolean {
  if (/^0x/i.test(segment) && HEX.test(segment.slice(2))) return false;
  if (UUID.test(segment) || CID.test(segment)) return false;
  if (afterVersion) return LOWERCASE_KEY.test(segment) || looksRandom(segment);
  return (
    segment.length >= 24 &&
    /[a-z]/.test(segment) &&
    /[A-Z]/.test(segment) &&
    looksRandom(segment)
  );
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** A query string or fragment, without its `?` or `#`, with the values of secret parameters replaced. */
export function redactQuery(query: string): string {
  return query.replace(
    /(^|[?&#;])([^=?&#;]+)=([^?&#;]+)/g,
    (pair, start: string, name: string, value: string) =>
      value === "[Filtered]" || !secretParam(decoded(name))
        ? pair
        : `${start}${name}=${PLACEHOLDER}`,
  );
}

/** A path, with or without a query and a fragment, with its secrets replaced. */
export function redactPath(path: string): string {
  const cleaned = path
    // Telegram's `/bot<id>:<token>/method`.
    .replace(/(\/bot\d+(?::|%3A))[\w-]+/gi, `$1${PLACEHOLDER}`)
    .replace(
      /((?:\/|%2F)v\d+[a-z\d]*)?(\/|%2F)([\w-]{20,})(?![\w-])/gi,
      (match, version: string | undefined, slash: string, segment: string) =>
        isKeySegment(segment, version !== undefined)
          ? `${version ?? ""}${slash}${PLACEHOLDER}`
          : match,
    );
  const at = cleaned.search(/[?#]/);
  if (at === -1) return cleaned;
  return cleaned.slice(0, at + 1) + redactQuery(cleaned.slice(at + 1));
}

/**
 * Text with the secrets in every URL it holds replaced by `[redacted]`:
 * keys in the path (`/v2/<key>`), the values of query and fragment parameters
 * named like a credential, and a `user:password@`. Text outside a URL, and a
 * URL with no secret in it, come back as they were.
 */
export function redactUrls(text: string): string {
  if (!text.includes("://")) return text;
  return text.replace(
    /([a-z][a-z\d+.-]*:\/\/)([^\s"'<>`/?#\\]*)([^\s"'<>`\\]*)/gi,
    (_, scheme: string, authority: string, rest: string) => {
      const at = authority.lastIndexOf("@");
      const host =
        at === -1 ? authority : `${PLACEHOLDER}${authority.slice(at)}`;
      return scheme + host + redactPath(rest);
    },
  );
}
