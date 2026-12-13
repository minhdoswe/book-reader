// English → English dictionary card, laid out like a learner's dictionary
// (Cambridge-style): pronunciation, part of speech, numbered meanings grouped
// under guide words, grammar codes, examples, synonyms.
//
// Data: freedictionaryapi.com (Wiktionary, with sub-senses and usage tags).
// Fallback when that service is down: dictionaryapi.dev.

import { pronounce, prepare, onNeuralStatus, neural, unlockAudio } from './pronounce.js';
import { settings } from './settings.js';

const PRIMARY = 'https://freedictionaryapi.com/api/v1/entries/en/';
const FALLBACK = 'https://api.dictionaryapi.dev/api/v2/entries/en/';

export const cambridgeUrl = (q) =>
  `https://dictionary.cambridge.org/dictionary/english/${encodeURIComponent(q.toLowerCase().trim().replace(/\s+/g, '-'))}`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* =====================================================================
   Fetching
   ===================================================================== */

const cache = new Map();
function cached(key, fn) {
  if (!cache.has(key)) {
    const p = fn();
    p.catch(() => cache.delete(key)); // don't cache network failures
    cache.set(key, p);
  }
  return cache.get(key);
}

async function getJson(url) {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Dictionary service error (${res.status})`);
  return res.json();
}

/** Returns a normalised entry, or null if the word isn't in the dictionary. */
function fetchWord(word) {
  return cached(`w:${word}`, async () => {
    try {
      const data = await getJson(PRIMARY + encodeURIComponent(word));
      return data?.entries?.length ? normalisePrimary(data) : null;
    } catch (err) {
      console.warn('primary dictionary failed, using fallback', err);
      const data = await getJson(FALLBACK + encodeURIComponent(word));
      return Array.isArray(data) && data.length ? normaliseFallback(data) : null;
    }
  });
}

/** Human recording URL (from dictionaryapi.dev), used only by the "recordings first" voice option. */
export function recordingUrl(word, lang) {
  return cached(`r:${word}`, async () => {
    const data = await getJson(FALLBACK + encodeURIComponent(word));
    const urls = (Array.isArray(data) ? data : []).flatMap((e) => e.phonetics || []).map((p) => p.audio).filter(Boolean);
    return {
      'en-GB': urls.find((u) => /-uk(-[a-z]+)?\.mp3$/i.test(u)) || '',
      'en-US': urls.find((u) => /-us(-[a-z]+)?\.mp3$/i.test(u)) || '',
    };
  }).then((r) => r[lang] || '', () => '');
}

/* =====================================================================
   Normalising
   Entry: { word, pron: {uk, us}, groups: [{ pos, senses, synonyms, antonyms }] }
   Sense: { def, labels: [], examples: [], sub: [Sense], hidden, formOf }
   ===================================================================== */

// senses a reader rarely needs; tucked away under "more meanings"
const HIDE = /^(obsolete|archaic|dialectal|dialect|rare|nonstandard|proscribed|eye dialect|slur|ethnic|offensive|derogatory|vulgar|nonce word|historical)$/i;
const GRAMMAR = { transitive: 'T', intransitive: 'I', countable: 'C', uncountable: 'U' };
const FORM_OF = /^(.{0,80}?\b(?:plural|past|participle|present|singular|comparative|superlative|spelling|form|contraction|abbreviation|initialism)\b.{0,40}?)\s+of\s+([\p{L}'’-]+(?:\s[\p{L}'’-]+){0,2})\s*[.:;]?$/iu;

function splitLabels(def, tags = []) {
  let text = def.trim();
  const labels = [...tags];
  // "(transitive, informal) To ..." → labels + text
  const m = text.match(/^\(([^)]{1,60})\)\s*/);
  if (m) {
    labels.push(...m[1].split(/,\s*/));
    text = text.slice(m[0].length);
  }
  // drop grammar jargon and near-duplicates ("figurative" + "figuratively")
  const seen = new Set();
  const clean = labels.map((l) => l.trim()).filter((l) => {
    if (!l || NOISE.test(l)) return false;
    const key = l.toLowerCase().replace(/ly$/, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { text, labels: clean };
}
const NOISE = /^(form[- ]of|alt[- ]of|plural|singular|postpositional|postpositive|attributive|predicative|not comparable|comparable|sometimes|usually|often|chiefly|especially|plural normally|with with|used with|also)$/i;

function normaliseSense(s) {
  const { text, labels } = splitLabels(s.definition || '', s.tags);
  const form = text.match(FORM_OF);
  const hidden = labels.some((l) => l.split(/\s+/).some((w) => HIDE.test(w)) || HIDE.test(l));
  return {
    def: text,
    labels,
    examples: (s.examples || [])
      .filter((e) => typeof e === 'string' && e.length < 200 && !/^(near-)?(synonyms?|antonyms?|hypernyms?|hyponyms?|coordinate terms?|see also)\s*:/i.test(e))
      .slice(0, 2),
    sub: (s.subsenses || []).map(normaliseSense),
    hidden,
    formOf: form ? { kind: form[1].trim(), base: form[2].trim() } : null,
    synonyms: s.synonyms || [],
  };
}

function pickPron(list) {
  const ipa = list.filter((p) => (p.type || 'ipa') === 'ipa' && p.text);
  const has = (p, re) => (p.tags || []).some((t) => re.test(t));
  const regional = /Scotland|Northern|Ireland|Southern|Wales|Australia|New Zealand|Canada|Indian|South Africa/i;
  const uk = ipa.find((p) => has(p, /Received Pronunciation|^UK$|^British$|^England$/i) && !has(p, /^(Scotland|Northern England|Northern Ireland)$/i))
    || ipa.find((p) => has(p, /Received Pronunciation|UK|British/i));
  const us = ipa.find((p) => has(p, /General American|^US$|^American$/i));
  const plain = ipa.find((p) => !(p.tags || []).length) || ipa.find((p) => !has(p, regional)) || ipa[0];
  return { uk: (uk || plain)?.text || '', us: (us || plain)?.text || '' };
}

function normalisePrimary(data) {
  const groups = [];
  for (const e of data.entries) {
    const senses = (e.senses || []).map(normaliseSense);
    let g = groups.find((x) => x.pos === e.partOfSpeech);
    if (!g) { g = { pos: e.partOfSpeech, senses: [], synonyms: new Set(), antonyms: new Set() }; groups.push(g); }
    g.senses.push(...senses);
    (e.synonyms || []).forEach((s) => g.synonyms.add(s));
    (e.antonyms || []).forEach((s) => g.antonyms.add(s));
  }
  return {
    word: data.word,
    pron: pickPron(data.entries.flatMap((e) => e.pronunciations || [])),
    groups: groups.map((g) => ({ ...g, synonyms: [...g.synonyms], antonyms: [...g.antonyms] })),
  };
}

function normaliseFallback(data) {
  const groups = [];
  for (const e of data) {
    for (const m of e.meanings || []) {
      let g = groups.find((x) => x.pos === m.partOfSpeech);
      if (!g) { g = { pos: m.partOfSpeech, senses: [], synonyms: new Set(m.synonyms || []), antonyms: new Set(m.antonyms || []) }; groups.push(g); }
      for (const d of m.definitions || []) {
        // dictionaryapi.dev drops sub-senses, leaving bare headings like "(of people)": skip those
        if (/^\([^)]*\)\.?$/.test(d.definition.trim())) continue;
        g.senses.push(normaliseSense({ definition: d.definition, examples: d.example ? [d.example] : [] }));
      }
    }
  }
  const phon = data.flatMap((e) => [e.phonetic, ...(e.phonetics || []).map((p) => p.text)]).filter((t) => t && t.startsWith('/'));
  return {
    word: data[0].word,
    pron: { uk: phon[0] || '', us: phon[0] || '' },
    groups: groups.filter((g) => g.senses.length).map((g) => ({ ...g, synonyms: [...g.synonyms], antonyms: [...g.antonyms] })),
  };
}

/* =====================================================================
   Lookup
   ===================================================================== */

/** Candidate base forms for an inflected word: "studies" → "study", "running" → "run". */
function lemmaCandidates(word) {
  const w = word.toLowerCase();
  const out = [word, w];
  const add = (s) => { if (s.length > 1 && !out.includes(s)) out.push(s); };
  const undouble = (s) => (/([b-df-hj-np-tv-z])\1$/.test(s) ? s.slice(0, -1) : null);
  if (w.endsWith("'s") || w.endsWith('’s')) add(w.slice(0, -2));
  if (w.endsWith('ies')) add(w.slice(0, -3) + 'y');
  if (w.endsWith('ied')) add(w.slice(0, -3) + 'y');
  if (w.endsWith('es')) add(w.slice(0, -2));
  if (w.endsWith('s') && !w.endsWith('ss')) add(w.slice(0, -1));
  if (w.endsWith('ed')) { const b = w.slice(0, -2); add(b); add(w.slice(0, -1)); const u = undouble(b); if (u) add(u); }
  if (w.endsWith('ing')) { const b = w.slice(0, -3); add(b); add(b + 'e'); const u = undouble(b); if (u) add(u); }
  if (w.endsWith('ier')) add(w.slice(0, -3) + 'y');
  if (w.endsWith('iest')) add(w.slice(0, -4) + 'y');
  if (w.endsWith('er')) add(w.slice(0, -2));
  if (w.endsWith('est')) add(w.slice(0, -3));
  if (w.endsWith('ly')) add(w.slice(0, -2));
  return [...new Set(out)];
}

const isFormOnly = (g) => g.senses.every((s) => s.formOf || s.hidden);

/**
 * Look up a word or short phrase.
 * Returns { query, found: false } or
 *         { query, found: true, headword, entry, forms: [{word, kind, base}] }
 * where `forms` explains inflections ("studies" is the plural of "study").
 */
export async function lookup(text) {
  const query = text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/\s+/g, ' ');
  if (!query) return { query: text, found: false };
  const candidates = query.includes(' ') ? [query, query.toLowerCase()] : lemmaCandidates(query);

  for (const c of [...new Set(candidates)]) {
    const entry = await fetchWord(c);
    if (!entry) continue;

    // If the word is only an inflection ("studies", "went"), show the base word's
    // meanings instead, with a note, like learner's dictionaries do.
    const formSenses = entry.groups.flatMap((g) => g.senses.filter((s) => s.formOf));
    const real = entry.groups
      .filter((g) => !isFormOnly(g))
      .map((g) => ({ ...g, senses: g.senses.filter((s) => !s.formOf) })); // inflections go in the note instead
    const realCount = real.reduce((n, g) => n + g.senses.filter((s) => !s.hidden).length, 0);
    // "studies" has one minor meaning of its own; the reader almost certainly wants "study"
    if (formSenses.length && realCount <= 1) {
      const { base, kind } = formSenses[0].formOf;
      const baseEntry = base.toLowerCase() !== c.toLowerCase() ? await fetchWord(base) : null;
      if (baseEntry) {
        return { query, found: true, headword: baseEntry.word, entry: baseEntry, forms: [{ word: entry.word, kind, base: baseEntry.word }] };
      }
    }
    // keep real meanings; list "also the past tense of …" separately
    const forms = formSenses
      .filter((s, i, a) => a.findIndex((x) => x.formOf.base === s.formOf.base) === i)
      .map((s) => ({ word: entry.word, kind: s.formOf.kind, base: s.formOf.base }));
    const shown = { ...entry, groups: real.length ? real : entry.groups };
    return { query, found: true, headword: entry.word, entry: shown, forms: real.length ? forms : [] };
  }
  return { query, found: false };
}

/* =====================================================================
   Rendering
   ===================================================================== */

const MAX_SHOWN = 6; // meanings shown per part of speech before "more meanings"

function labelHtml(labels) {
  const codes = labels.map((l) => GRAMMAR[l.toLowerCase()]).filter(Boolean);
  const words = labels.filter((l) => !GRAMMAR[l.toLowerCase()] && !/^(sometimes|usually|often|chiefly|especially|not comparable)$/i.test(l));
  return (codes.length ? `<span class="gram">[${[...new Set(codes)].join(', ')}]</span> ` : '')
    + (words.length ? `<span class="usage">${esc(words.join(', '))}</span> ` : '');
}

function senseHtml(s) {
  if (s.formOf) {
    return `<div class="def">${labelHtml(s.labels)}${esc(s.formOf.kind)} of <button class="link-word" data-w="${esc(s.formOf.base)}">${esc(s.formOf.base)}</button></div>`;
  }
  return `
    <div class="def">${labelHtml(s.labels)}${esc(s.def)}</div>
    ${s.examples.map((e) => `<div class="example">${esc(e)}</div>`).join('')}`;
}

/** Split a part of speech's senses into ones to show and ones to tuck away. */
function arrange(senses) {
  const items = []; // { guide?, sense }
  for (const s of senses) {
    const isGuide = s.sub.length && /:\s*$/.test(s.def);
    if (isGuide) {
      const guide = s.def.replace(/:\s*$/, '');
      for (const sub of s.sub) items.push({ guide, sense: sub, hidden: s.hidden || sub.hidden });
    } else {
      items.push({ sense: s, hidden: s.hidden });
      for (const sub of s.sub) items.push({ sense: sub, hidden: s.hidden || sub.hidden, nested: true });
    }
  }
  const visible = items.filter((i) => !i.hidden);
  return { shown: visible.slice(0, MAX_SHOWN), more: [...visible.slice(MAX_SHOWN), ...items.filter((i) => i.hidden)] };
}

function listHtml(items, start = 1) {
  let html = '';
  let lastGuide = null;
  let n = start;
  for (const it of items) {
    if (it.guide && it.guide !== lastGuide) html += `<li class="guide">${esc(it.guide)}</li>`;
    lastGuide = it.guide || null;
    html += `<li class="sense${it.nested ? ' nested' : ''}"><span class="num">${n++}</span><div>${senseHtml(it.sense)}</div></li>`;
  }
  return html;
}

function showVoiceStatus(container, msg) {
  const el = container.querySelector('.voice-status');
  if (el) { el.hidden = false; el.textContent = msg; }
}

/** Render the result into `container`. `onLookup(word)` is called when the user clicks a linked word. */
export function renderResult(container, result, onLookup) {
  const { query } = result;

  if (!result.found) {
    const words = query.split(/\s+/).filter((w) => /\p{L}/u.test(w)).slice(0, 8);
    container.innerHTML = `
      <p class="dict-empty">No dictionary entry found for <b>${esc(query)}</b>.</p>
      ${words.length > 1 ? `<p class="dict-sub">Look up a single word:</p>
        <div class="chips">${words.map((w) => `<button class="chip" data-w="${esc(w)}">${esc(w)}</button>`).join('')}</div>` : ''}
      <a class="dict-link" href="${cambridgeUrl(query)}" target="_blank" rel="noopener">Search Cambridge Dictionary ↗</a>`;
    container.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => onLookup(b.dataset.w)));
    return;
  }

  const { headword, entry, forms } = result;
  const formsHtml = forms.length
    ? `<p class="forms">${forms.map((f) => `<b>${esc(f.word)}</b> is the ${esc(f.kind)} of <button class="link-word" data-w="${esc(f.base)}">${esc(f.base)}</button>`).join('<br>')}</p>`
    : '';

  container.innerHTML = `
    ${formsHtml}
    <div class="pron">
      <button class="pron-btn" data-lang="en-GB" title="British pronunciation"><span class="region">UK</span> <span class="spk">🔊</span> <span class="ipa">${esc(entry.pron.uk)}</span></button>
      <button class="pron-btn" data-lang="en-US" title="American pronunciation"><span class="region">US</span> <span class="spk">🔊</span> <span class="ipa">${esc(entry.pron.us)}</span></button>
      <button class="slow-btn" aria-pressed="false" title="Say it slowly">🐢 slow</button>
    </div>
    <div class="voice-status" hidden></div>
    ${entry.groups.map((g) => {
      const { shown, more } = arrange(g.senses);
      const syn = [...new Set([...g.synonyms, ...g.senses.flatMap((s) => s.synonyms)])].filter((s) => typeof s === 'string').slice(0, 8);
      return `
      <section class="pos-block">
        <div class="pos">${esc(g.pos)}</div>
        <ol class="defs">${listHtml(shown)}</ol>
        ${more.length ? `<details class="more"><summary>More meanings (${more.length})</summary><ol class="defs">${listHtml(more, shown.length + 1)}</ol></details>` : ''}
        ${syn.length ? `<div class="thes"><b>Synonyms:</b> ${syn.map((s) => `<button class="link-word" data-w="${esc(s)}">${esc(s)}</button>`).join(', ')}</div>` : ''}
        ${g.antonyms.length ? `<div class="thes"><b>Opposites:</b> ${g.antonyms.slice(0, 6).map((s) => `<button class="link-word" data-w="${esc(s)}">${esc(s)}</button>`).join(', ')}</div>` : ''}
      </section>`;
    }).join('')}
    <a class="dict-link" href="${cambridgeUrl(headword)}" target="_blank" rel="noopener">Open “${esc(headword)}” in Cambridge Dictionary ↗</a>`;

  const slowBtn = container.querySelector('.slow-btn');
  slowBtn.addEventListener('click', () => slowBtn.setAttribute('aria-pressed', slowBtn.getAttribute('aria-pressed') === 'true' ? 'false' : 'true'));
  container.querySelectorAll('.pron-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      unlockAudio(); // must happen inside the click, before anything is awaited
      const lang = b.dataset.lang;
      b.classList.add('busy');
      try {
        // recordings are used if chosen, or while the natural voice is still downloading
        const wantRecording = settings.voice === 'recording' || (settings.voice === 'natural' && neural.state !== 'ready');
        const url = wantRecording ? await recordingUrl(headword, lang) : '';
        await pronounce(headword, lang, { recordingUrl: url, slow: slowBtn.getAttribute('aria-pressed') === 'true' });
      } catch {
        showVoiceStatus(container, 'Could not play the pronunciation. Check your internet connection.');
      } finally {
        b.classList.remove('busy');
      }
    });
  });

  // first-time download progress of the natural voice; pre-generate this word
  const status = container.querySelector('.voice-status');
  const stop = onNeuralStatus((st) => {
    if (!status.isConnected) { queueMicrotask(() => stop()); return; }
    if (st.state === 'loading' && st.total) {
      status.hidden = false;
      status.textContent = `Downloading natural voice (one time only)… ${Math.round((st.loaded / st.total) * 100)}% of ${Math.round(st.total / 1e6)} MB`;
    } else if (st.state === 'error') {
      status.hidden = false;
      status.textContent = 'Natural voice unavailable offline; using recordings / computer voice.';
    } else {
      status.hidden = true;
    }
  });
  prepare(headword);
  container.querySelectorAll('.link-word').forEach((b) => b.addEventListener('click', () => onLookup(b.dataset.w)));
}
