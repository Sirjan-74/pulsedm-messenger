'use strict';

/**
 * Safe URL detection for message text.
 *
 * splitLinks() returns an ordered list of parts:
 *   { type: 'text', value }  — literal text (never HTML)
 *   { type: 'url',  value, href } — a detected link; href is always
 *                                   http(s):// or https://www.… (never
 *                                   javascript: or other schemes)
 *
 * Callers must build DOM nodes from these parts (createTextNode /
 * createElement('a') + textContent) — never innerHTML — so message text
 * can never inject markup.
 */

// http(s):// or www. followed by non-space characters. The scheme prefix is
// mandatory, so javascript:, data:, vbscript: etc. can never match.
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;

// Trailing punctuation is usually sentence structure, not part of the URL.
const TRAILING_PUNCT = /[.,!?;:)\]}'"]+$/;

export function normalizeHref(raw) {
  const url = String(raw);
  if (/^www\./i.test(url)) return `https://${url}`;
  return url;
}

export function splitLinks(text) {
  const parts = [];
  const src = text == null ? '' : String(text);
  if (!src) return parts;

  let last = 0;
  URL_RE.lastIndex = 0;
  let match;
  while ((match = URL_RE.exec(src)) !== null) {
    const full = match[0];
    if (match.index > last) {
      parts.push({ type: 'text', value: src.slice(last, match.index) });
    }

    let url = full;
    let trailing = '';
    const punct = url.match(TRAILING_PUNCT);
    if (punct) {
      trailing = punct[0];
      url = url.slice(0, -trailing.length);
    }
    // Require something after the scheme/dot so "https://" alone or "www."
    // stay plain text.
    const body = url.replace(/^(?:https?:\/\/|www\.)/i, '');
    if (body.length > 0) {
      parts.push({ type: 'url', value: url, href: normalizeHref(url) });
    } else if (url) {
      parts.push({ type: 'text', value: url });
    }
    if (trailing) {
      parts.push({ type: 'text', value: trailing });
    }
    last = match.index + full.length;
  }

  if (last < src.length) {
    parts.push({ type: 'text', value: src.slice(last) });
  }
  return parts;
}
