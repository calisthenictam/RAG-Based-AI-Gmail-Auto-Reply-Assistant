// Small text helpers shared by the Gmail code, the pipeline and the tests.

/** Remove quoted history and signatures so only the sender's new text is left. */
export function extractNewText(body) {
  if (!body) return '';
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    // "On Mon, 1 Jan 2026 at 10:00, Someone <a@b.com> wrote:" (may wrap over two lines)
    if (/^On .+wrote:\s*$/i.test(trimmed)) break;
    if (/^On .+/i.test(trimmed) && /wrote:\s*$/i.test((lines[i + 1] || '').trim())) break;
    // Outlook-style separators
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    if (/^_{10,}$/.test(trimmed)) break;
    if (/^From:\s.+/i.test(trimmed) && lines.slice(i + 1, i + 4).some((l) => /^(Sent|Date):\s/i.test(l.trim()))) break;
    // Signature delimiter
    if (line === '-- ' || trimmed === '--') break;
    // Quoted lines
    if (trimmed.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Parse "Name <a@b.com>" (or a bare address) into { name, address }. */
export function parseAddress(value) {
  if (!value) return { name: '', address: '' };
  const v = String(value).trim();
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<\s*([^>\s]+@[^>\s]+)\s*>\s*$/);
  if (m) return { name: m[1].trim(), address: m[2].trim().toLowerCase() };
  const bare = v.match(/([^\s<>,;"]+@[^\s<>,;"]+)/);
  return { name: '', address: bare ? bare[1].toLowerCase() : '' };
}

/** Split a To/Cc header into a list of lowercase addresses. */
export function parseAddressList(value) {
  if (!value) return [];
  const found = String(value).match(/[^\s<>,;"]+@[^\s<>,;"]+/g) || [];
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

export function isValidEmail(address) {
  return /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[^\s@<>(),;:"\[\]]+$/.test(address || '');
}

/** Very small HTML-to-text fallback for emails that have no text/plain part. */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---- base64 helpers that work in both Workers and Node ----

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function utf8ToBase64(text) {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64UrlEncode(text) {
  return utf8ToBase64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(data) {
  let b64 = String(data || '').replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return new TextDecoder().decode(base64ToBytes(b64));
}

/** Remove CR/LF so user-controlled text can never inject extra email headers. */
export function headerSafe(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

/** RFC 2047 encode a header value if it contains non-ASCII characters. */
export function encodeHeaderWord(value) {
  const v = headerSafe(value);
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(v) ? v : `=?UTF-8?B?${utf8ToBase64(v)}?=`;
}
