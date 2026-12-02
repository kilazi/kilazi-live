'use strict';
// Text-side guards for speech-to-text output. Speech models invent text on
// silence and noise, repeat their prompt back, and sometimes answer in the
// wrong script. Everything here is pure and offline, so it is easy to test.

// Phrases speech models produce on near-silence. Matched after normalising
// case, spaces and trailing punctuation, so "Thanks for watching." and
// "thanks for watching!" are the same entry.
const EXACT = [
  'you', 'thank you', 'thanks', 'thanks for watching', 'thank you for watching',
  'bye', 'bye bye', 'bye-bye', 'okay', 'ok', 'mm-hmm', 'uh', 'um', 'hmm', 'so', 'the', 'and',
  'music', '[music]', '(music)', '♪', '♪♪', '[blank_audio]', '[silence]',
  'please subscribe', 'subscribe', 'gracias', 'suscríbete', 'gracias por ver el video',
];

// Silence output is often a whole invented video outro, so exact matches are
// not enough. A chunk that contains one of these is dropped.
const PATTERNS = [
  /thanks? (you )?for watching/i,
  /see you (in|on) the next (video|one)/i,
  /see you next time/i,
  /(don'?t forget to |please )?(like and )?subscribe/i,
  /subtitles? (by|realizados)/i,
  /subtítulos realizados/i,
  /amara\.org/i,
  /castingwords/i,
  /transcription by/i,
  /gracias por ver/i,
];

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…,\s]+$/u, '').trim();
const EXACT_N = new Set(EXACT.map(norm));

// "Thank you. Thank you. Thank you." is a loop, not speech.
function isParroted(t) {
  const parts = t.split(/[.!?]+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 3) return false;
  const uniq = new Set(parts);
  return uniq.size === 1 || (uniq.size <= 2 && parts.length >= 4);
}

function isJunk(text) {
  const t = norm(text);
  if (t.length < 2) return true;
  if (EXACT_N.has(t)) return true;
  if (/^[\s.,!?¿¡…\-–—]+$/.test(t)) return true;
  if (PATTERNS.some((re) => re.test(t))) return true;
  return isParroted(t);
}

// The model sometimes returns its own prompt (the vocabulary list) as the text.
function isPromptEcho(text, prompt) {
  if (!prompt) return false;
  const t = norm(text), p = norm(prompt);
  return !!t && t.split(' ').length > 2 && p.includes(t);
}

// whisper-1 with verbose_json returns per-segment confidence. Drop only the
// segments that are both likely silence and low confidence; keep the rest.
// Responses without segments (the gpt-4o transcribe models) pass through.
function speechText(data) {
  const segs = data && data.segments;
  if (!Array.isArray(segs) || !segs.length) return String((data && data.text) || '');
  const silent = (s) => Number.isFinite(s.no_speech_prob) && s.no_speech_prob > 0.6
    && Number.isFinite(s.avg_logprob) && s.avg_logprob < -1;
  if (!segs.some(silent)) return String(data.text || '');
  return segs.filter((s) => !silent(s)).map((s) => s.text || '').join(' ').trim();
}

// More than a fifth of the letters in Cyrillic, Hebrew, Arabic, CJK or Hangul.
// Used only when the user picked a Latin-script language: then such output is
// a wrong-language guess, not what was said.
const NON_LATIN = /[Ѐ-ԯ֐-׿؀-ۿ一-鿿぀-ヿ가-힯]/gu;
const LATIN_LANGS = new Set(['en', 'es', 'pt', 'fr', 'de', 'it', 'nl', 'pl', 'ro', 'ca', 'sv', 'da', 'no', 'fi', 'tr', 'id', 'vi', 'cs']);
function mostlyNonLatin(t) {
  const letters = (String(t).match(/\p{L}/gu) || []).length;
  if (!letters) return false;
  return (String(t).match(NON_LATIN) || []).length / letters > 0.2;
}
function wrongScript(text, lang) {
  return !!lang && LATIN_LANGS.has(lang) && mostlyNonLatin(text);
}

// The vocabulary goes to the model as its prompt. It is the only prompt:
// earlier transcript text is never fed back, because one invented line would
// then steer every chunk after it. Capped well under the model's prompt limit.
const PROMPT_MAX = 300;
function vocabList(...sources) {
  const seen = new Set(), out = [];
  for (const s of sources) {
    for (const w of String(s || '').split(/[,\n]/)) {
      const x = w.trim().slice(0, 60);
      if (x && !seen.has(x.toLowerCase())) { seen.add(x.toLowerCase()); out.push(x); }
    }
  }
  return out;
}
function vocabPrompt(words) {
  let p = '';
  for (const w of words) {
    const next = p ? `${p}, ${w}` : w;
    if (next.length > PROMPT_MAX) break;
    p = next;
  }
  return p;
}

// Known mis-hearings, one per line or comma: "heard = meant". Applied to every
// line as whole words, longest first, so "acme corp" wins over "acme".
function parseFixes(...sources) {
  const out = {};
  for (const s of sources) {
    for (const part of String(s || '').split(/[\n;]/)) {
      const m = part.match(/^\s*(.+?)\s*(?:=>|=|->)\s*(.+?)\s*$/);
      if (m && m[1] !== m[2]) out[m[1].slice(0, 80)] = m[2].slice(0, 80);
    }
  }
  return out;
}
function applyFixes(text, fixes) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = String(text || '');
  const applied = [];
  for (const [heard, meant] of Object.entries(fixes || {}).sort((a, b) => b[0].length - a[0].length)) {
    const rx = new RegExp(`(^|[^\\p{L}\\p{N}])${esc(heard)}(?![\\p{L}\\p{N}])`, 'giu');
    const next = out.replace(rx, (m, pre) => pre + meant);
    if (next !== out) applied.push({ from: heard, to: meant });
    out = next;
  }
  return { text: out, applied };
}

// A translation that repeats the source words is a copy, and one several
// times longer than the source is a model padding a fragment into a sentence.
// Both are dropped rather than shown as if they were said.
function keepTranslation(source, translation) {
  const tr = String(translation || '').trim().replace(/^["'“]|["'”]$/g, '').trim();
  if (!tr || isJunk(tr)) return '';
  if (tr.length > Math.max(60, String(source).length * 3)) return '';
  const tok = (s) => new Set(String(s).toLowerCase().match(/[\p{L}\p{N}']+/gu) || []);
  const A = tok(source), B = tok(tr);
  if (A.size && B.size) {
    let both = 0; for (const x of A) if (B.has(x)) both++;
    if (both / Math.min(A.size, B.size) >= 0.7) return '';
  }
  return tr;
}

module.exports = {
  isJunk, isPromptEcho, speechText, mostlyNonLatin, wrongScript,
  vocabList, vocabPrompt, parseFixes, applyFixes, keepTranslation, PROMPT_MAX,
};
