const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g;
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:[ .]|$)/i;
// 120 code points stay within 240 UTF-16 code units, below Windows' 255-unit limit
// even when the name consists entirely of astral characters (for example emoji).
const MAX_FILENAME_CODE_POINTS = 120;

/**
 * Derive a safe, user-visible basename from a URL whose final path segment
 * contains percent-encoding (for example UTF-8 filenames, spaces or symbols).
 * Returns '' when the URL has no concrete encoded filename so aria2's normal
 * URL/Content-Disposition filename handling remains in effect.
 *
 * This is deliberately generic: it does not special-case any site, language or
 * extension. It only decodes RFC 3986 percent escapes in the URL path and
 * normalizes the result for Windows filesystems.
 */
export function decodedUrlFileName(value) {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!url.pathname || url.pathname.endsWith('/')) return '';
  const raw = url.pathname.split('/').filter(Boolean).pop() || '';
  if (!raw || !PERCENT_ESCAPE.test(raw)) return '';

  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Malformed percent escapes must not turn into a guessed filename.
    return '';
  }
  if (!decoded || decoded === raw) return '';

  let name = decoded
    .replace(INVALID_FILENAME_CHARS, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!name || name === '.' || name === '..') return '';
  if (RESERVED_WINDOWS_NAME.test(name)) name = `_${name}`;

  const chars = Array.from(name);
  if (chars.length > MAX_FILENAME_CODE_POINTS) {
    const lastDot = name.lastIndexOf('.');
    const extension = lastDot > 0 ? Array.from(name.slice(lastDot)) : [];
    const safeExtension = extension.length > 0 && extension.length <= 24 ? extension.join('') : '';
    const baseLimit = Math.max(1, MAX_FILENAME_CODE_POINTS - Array.from(safeExtension).length);
    name = chars.slice(0, baseLimit).join('') + safeExtension;
    name = name.replace(/[. ]+$/g, '');
  }
  return name || '';
}

/**
 * Extract a non-empty filename from a server Content-Disposition header.
 * Supports RFC 6266 `filename*` (percent-encoded UTF-8) and plain `filename`.
 * Returned value is used only to decide whether the server filename must win;
 * aria2 itself still parses the original header when no `out` is supplied.
 */
export function contentDispositionFileName(value) {
  const header = String(value ?? '').trim();
  if (!header) return '';
  const extended = /(?:^|;)\s*filename\*\s*=\s*([^;]*)/i.exec(header);
  if (extended) {
    const raw = extended[1].trim().replace(/^"|"$/g, '');
    const match = /^[^']*'[^']*'(.*)$/.exec(raw);
    let decoded = match ? match[1] : raw;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep the raw value for the non-empty check below.
    }
    const name = String(decoded || '').trim();
    if (name) return name;
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/i.exec(header);
  if (plain) {
    const raw = plain[1] !== undefined
      ? plain[1].replace(/\\(.)/g, '$1')
      : String(plain[2] || '').trim();
    if (raw.trim()) return raw.trim();
  }
  return '';
}

/**
 * Add aria2's per-task `out` option only for a concrete decoded URL basename.
 * Server Content-Disposition filenames take priority over the URL-derived
 * name when the caller has observed the response header; explicit `out`
 * options from callers are always preserved.
 */
export function withDecodedUrlFileName(url, options = {}, hints = {}) {
  const current = options && typeof options === 'object' ? options : {};
  if (current.out) return current;
  const meta = hints && typeof hints === 'object' ? hints : {};
  if (contentDispositionFileName(meta.contentDisposition)) return current;
  const out = decodedUrlFileName(url);
  return out ? { ...current, out } : current;
}
