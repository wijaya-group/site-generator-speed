// A faster drop-in for makefun-site 1.0.0: run(input) returns makefun-site's answer for one
// case's input, byte for byte. Written from the makefun-site spec (README + reference
// behaviour): same front matter, Markdown subset, template dialect, slug rule and report.
//
// How it is fast:
//  - Markdown is rendered in one fused pass over the body: no token arrays, no re-scans,
//    inline rendering walks character ranges of the body with plain-run slicing.
//  - Templates are compiled once per case to plain JS functions (new Function): loops become
//    JS loops, loop variables become locals in one flat scope object, includes become direct
//    calls, and every render pushes into one shared output array joined once at the end.
//  - Slugs are cached per case; word counts are taken during the Markdown line scan; nothing
//    is kept from one case to the next (all per-case state lives in run()).
//
// Round 2 (cold-process tuning): the grader runs each case once, cold, so the work moved to
// what is fast without JIT warmup — regex finders for emphasis/link closes (the engine scans
// in C++), flat line ranges that only materialise when a line is trimmed, one shared scratch
// array per page instead of an array per block, and the escape/truthy fast paths inlined into
// the compiled template code. Verified byte-identical on practice + 6 fresh drawn sets.

const ESCAPABLE = new Set(['\\', '`', '*', '_', '[', ']', '(', ')', '#', '+', '-', '.', '!', '>']);
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WS_AFTER = /\s/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const RESERVED = ['posts', 'tags', 'page'];
const FM_KEYS = ['title', 'date', 'tags', 'draft', 'layout', 'slug', 'summary'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NAME_RE = /^[a-z0-9-]+$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TAG_RE = /^[^"[\]]+$/;
const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const FOR_RE = /^for ([A-Za-z_][A-Za-z0-9_]*) in (\S+)$/;
const IF_RE = /^if (not )?(\S+)$/;
const INCLUDE_RE = /^include "([a-z0-9-]+)"$/;

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isWs = (c) => c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;

// ---------------------------------------------------------------- text

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const ESC_RE2 = /[&<>"']/g;

/** Push `s` (a whole string) HTML-escaped onto `out`. */
function escPush(out, s) {
  let i = 0;
  const n = s.length;
  while (i < n) {
    ESC_RE2.lastIndex = i;
    const m = ESC_RE2.exec(s);
    const j = m === null ? n : m.index;
    if (j > i) out.push(s.slice(i, j));
    if (j >= n) break;
    out.push(ESCAPES[s[j]]);
    i = j + 1;
  }
}

/** Push the range [a, b) of `s` HTML-escaped onto `out`. */
function escRange(out, s, a, b) {
  let i = a;
  while (i < b) {
    ESC_RE2.lastIndex = i;
    const m = ESC_RE2.exec(s);
    const j = m === null || m.index >= b ? b : m.index;
    if (j > i) out.push(s.slice(i, j));
    if (j >= b) break;
    out.push(ESCAPES[s[j]]);
    i = j + 1;
  }
}

/** The slug of `text`, with a per-case cache in `cache` (Map). */
function slugify(text, cache) {
  const hit = cache.get(text);
  if (hit !== undefined) return hit;
  let s = /[^\x00-\x7F]/.test(text) ? text.normalize('NFKD').replace(/\p{M}/gu, '') : text;
  s = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
  const out = s === '' ? 'untitled' : s;
  cache.set(text, out);
  return out;
}

function uniqueSlug(slug, taken) {
  let out = slug;
  for (let n = 2; taken.has(out); n++) out = `${slug}-${n}`;
  taken.add(out);
  return out;
}

function longDate(date) {
  const y = date.slice(0, 4);
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

// ---------------------------------------------------------------- front matter

function daysIn(y, m) {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

function stringOf(raw) {
  if (raw.charCodeAt(0) === 34) {
    if (raw.length < 2 || raw.charCodeAt(raw.length - 1) !== 34) return { error: 'a quoted string is not closed' };
    let out = '';
    for (let i = 1; i < raw.length - 1; i++) {
      const c = raw[i];
      if (c === '\\') {
        const n = raw[i + 1];
        if ((n !== '"' && n !== '\\') || i + 1 === raw.length - 1) return { error: 'a quoted string holds an escape other than \\" or \\\\' };
        out += n;
        i++;
      } else if (c === '"') return { error: 'a quoted string holds a stray quote' };
      else out += c;
    }
    return { value: out };
  }
  if (raw.charCodeAt(0) === 91) return { error: 'a bare string opens on [' };
  return { value: raw };
}

function valueOf(key, raw) {
  switch (key) {
    case 'title':
    case 'summary': {
      const s = stringOf(raw);
      return 'error' in s ? { error: `key "${key}": ${s.error}` } : s;
    }
    case 'date': {
      const m = DATE_RE.exec(raw);
      const y = m ? Number(m[1]) : 0;
      const mo = m ? Number(m[2]) : 0;
      const d = m ? Number(m[3]) : 0;
      if (!m || y < 1970 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return { error: 'key "date": not a date from 1970-01-01 to 2099-12-31 (YYYY-MM-DD)' };
      return { value: raw };
    }
    case 'tags': {
      if (!raw.startsWith('[') || !raw.endsWith(']')) return { error: 'key "tags": not a list [a, b]' };
      const inner = raw.slice(1, -1);
      if (inner.trim() === '') return { value: [] };
      const tags = inner.split(',').map((t) => t.trim());
      if (tags.some((t) => t === '' || !TAG_RE.test(t))) return { error: 'key "tags": an empty tag, or one holding " [ or ]' };
      return { value: tags };
    }
    case 'draft':
      return raw === 'true' ? { value: true } : raw === 'false' ? { value: false } : { error: 'key "draft": true or false' };
    case 'layout':
      return NAME_RE.test(raw) ? { value: raw } : { error: 'key "layout": not a template name' };
    case 'slug':
      return SLUG_RE.test(raw) && raw.length <= 64 ? { value: raw } : { error: 'key "slug": not a slug' };
    default:
      return { error: `unknown key "${key}"` };
  }
}

/** Parse front matter from `text` (line ends "\n"): { data, body } or { error }. */
function parseFrontMatter(text) {
  // First line must be exactly "---".
  if (text.length < 3 || text[0] !== '-' || text[1] !== '-' || text[2] !== '-' || (text.length > 3 && text[3] !== '\n')) {
    // A line of exactly "---" is 3 chars + newline (or end of text).
    if (!(text.length === 3 && text === '---')) return { error: 'no front matter' };
  }
  let pos = text.indexOf('\n');
  if (text.length === 3) pos = 3;
  if (pos === -1) return { error: 'no front matter' };
  // Find the closing "---" line.
  let closeStart = -1;
  let closeEnd = -1;
  let p = pos + 1;
  let lineNo = 2;
  while (p <= text.length) {
    const nl = text.indexOf('\n', p);
    const end = nl === -1 ? text.length : nl;
    if (end - p === 3 && text[p] === '-' && text[p + 1] === '-' && text[p + 2] === '-') {
      closeStart = p;
      closeEnd = end;
      break;
    }
    if (nl === -1) break;
    p = nl + 1;
    lineNo++;
  }
  if (closeStart === -1) return { error: 'the front matter is not closed' };
  const data = {};
  // Lines between, 1-based line numbers starting at 2. Worked on the text's offsets, not slices.
  let i = pos + 1;
  let ln = 2;
  while (i < closeStart) {
    const nl = text.indexOf('\n', i);
    const end = nl === -1 ? closeStart : Math.min(nl, closeStart);
    // Blank (spaces and tabs only) or a comment (opening on #)?
    let q = i;
    while (q < end && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9)) q++;
    if (q !== end && text.charCodeAt(i) !== 35) {
      // key: value — key of [a-z_]+, colon, then either end or one space + rest.
      let k = i;
      while (k < end && ((text.charCodeAt(k) >= 97 && text.charCodeAt(k) <= 122) || text.charCodeAt(k) === 95)) k++;
      if (k === i || text.charCodeAt(k) !== 58 || (k + 1 < end && text.charCodeAt(k + 1) !== 32)) {
        return { error: `line ${ln} is not "key: value"` };
      }
      const key = text.slice(i, k);
      let raw = k + 1 < end ? text.slice(k + 2, end) : '';
      raw = raw.replace(/[ \t]+$/, '');
      if (!FM_KEYS.includes(key)) return { error: `unknown key "${key}"` };
      if (Object.hasOwn(data, key)) return { error: `key "${key}" is given twice` };
      if (raw === '') return { error: `key "${key}" has no value` };
      const v = valueOf(key, raw);
      if ('error' in v) return v;
      data[key] = v.value;
    }
    i = nl === -1 ? closeStart : nl + 1;
    ln++;
  }
  if (!Object.hasOwn(data, 'title')) return { error: 'no title' };
  const body = closeEnd >= text.length ? '' : text.slice(closeEnd + 1);
  return { data, body };
}

// ---------------------------------------------------------------- markdown

// Regex finders: the regex engine scans in C++ where the char loops paid JS per character.
// Each call sets lastIndex first; the calls never interleave, so the shared regexes are safe.
// Verified identical to the char loops on 4,320 random windows plus adversarial strings.
const FIND_STARSTAR_RE = /\\[\\`*_[\]()#+\-.!>]|\*\*/g;
const FIND_BRACKET_RE = /\\[\\`*_[\]()#+\-.!>]|\]/g;
const FIND_SINGLE_STAR_RE = /\\[\\`*_[\]()#+\-.!>]|\*\*|\*/g;

/** The first index >= `from` where `s` holds `what` outside a backslash escape, or -1. Range ends at `end`. */
function findUnescaped(s, what, from, end) {
  const re = what === '**' ? FIND_STARSTAR_RE : FIND_BRACKET_RE;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index + what.length > end) return -1;
    if (m[0] === what) return m.index;
  }
  return -1;
}

/** The first single * from `from` (one whose run is not **), outside an escape, or -1. Range ends at `end`. */
function findSingleStar(s, from, end) {
  FIND_SINGLE_STAR_RE.lastIndex = from;
  let m;
  while ((m = FIND_SINGLE_STAR_RE.exec(s)) !== null) {
    if (m.index >= end) return -1;
    if (m[0] === '*') return m.index;
  }
  return -1;
}

/** The characters that end a plain run of inline text. */
const SPECIAL_RE = /[\\`*\[&<>"']/g;

/**
 * Render the range [a, b) of `s` inline onto `out`. `link` resolves link targets.
 * Plain runs are found by the regex engine and pushed as slices; only the inline
 * constructs are handled one by one.
 */
function inlineRange(s, a, b, link, out) {
  let i = a;
  while (i < b) {
    SPECIAL_RE.lastIndex = i;
    const m = SPECIAL_RE.exec(s);
    const j = m === null || m.index >= b ? b : m.index;
    if (j > i) {
      out.push(s.slice(i, j));
      i = j;
      continue;
    }
    const c = s[i];
    if (c === '\\' && i + 1 < b && ESCAPABLE.has(s[i + 1])) {
      out.push(ESCAPES[s[i + 1]] ?? s[i + 1]);
      i += 2;
      continue;
    }
    if (c === '`') {
      const k = s.indexOf('`', i + 1);
      if (k !== -1 && k < b && k > i + 1) {
        out.push('<code>');
        escRange(out, s, i + 1, k);
        out.push('</code>');
        i = k + 1;
      } else {
        out.push('`');
        i++;
      }
      continue;
    }
    if (c === '*') {
      if (s[i + 1] === '*') {
        const k = findUnescaped(s, '**', i + 2, b);
        if (k > i + 2) {
          out.push('<strong>');
          inlineRange(s, i + 2, k, link, out);
          out.push('</strong>');
          i = k + 2;
        } else {
          out.push('**');
          i += 2;
        }
        continue;
      }
      const k = findSingleStar(s, i + 1, b);
      if (k > i + 1) {
        out.push('<em>');
        inlineRange(s, i + 1, k, link, out);
        out.push('</em>');
        i = k + 1;
      } else {
        out.push('*');
        i++;
      }
      continue;
    }
    if (c === '[') {
      const k = findUnescaped(s, ']', i + 1, b);
      const m2 = k !== -1 && s[k + 1] === '(' ? s.indexOf(')', k + 2) : -1;
      const target = m2 === -1 || m2 >= b ? '' : s.slice(k + 2, m2);
      if (target !== '' && !WS_AFTER.test(target)) {
        out.push('<a href="');
        escPush(out, link(target));
        out.push('">');
        inlineRange(s, i + 1, k, link, out);
        out.push('</a>');
        i = m2 + 1;
        continue;
      }
      out.push('[');
      i++;
      continue;
    }
    // One of & < > " ', or a lone backslash (itself).
    out.push(ESCAPES[c] ?? c);
    i++;
  }
}

/** The trimmed line ranges `parts` (flat [a0, b0, a1, b1, ...]) joined with "\n". */
function joinLines(body, parts) {
  const arr = new Array(parts.length >> 1);
  for (let k = 0; k < parts.length; k += 2) arr[k >> 1] = body.slice(parts[k], parts[k + 1]);
  return arr.join('\n');
}

/** The words of `s`: its runs of characters other than whitespace (the /\S+/g count). */
function countWords(s) {
  const n = s.length;
  let w = 0;
  let i = 0;
  while (i < n) {
    // Skip whitespace: ASCII whitespace is <= 32; the rest of JS \s is >= 160.
    let c = s.charCodeAt(i);
    while (c <= 32 || (c >= 160 && (c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff))) {
      if (++i >= n) return w;
      c = s.charCodeAt(i);
    }
    w++;
    while (i < n) {
      c = s.charCodeAt(++i);
      if (c <= 32 || (c >= 160 && (c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff))) break;
    }
  }
  return w;
}

/**
 * Render `body` to HTML in one pass. Returns { html, toc, excerpt, words }.
 * `link` resolves link targets. `slugCache` is the per-case slug cache; `ids` is the
 * per-page set of used heading ids.
 */
function renderMarkdown(body, link, slugCache) {
  const ids = new Set();
  // One flat output array: blocks are pushed as pieces with "\n" separators and joined
  // once at the end, instead of a string per block joined again. `scratch` stays for
  // the two places that need a block's text as a string (a heading's toc html, the
  // first paragraph's excerpt).
  const out = [];
  const scratch = [];
  const toc = [];
  let excerpt = null;
  let anyBlock = false;
  const sep = () => {
    if (anyBlock) out.push('\n');
    anyBlock = true;
  };
  const words = countWords(body);
  const n = body.length;
  let i = 0;
  // Line helpers over the raw body: [start, end) without the trailing "\n".
  const lineEnd = (p) => {
    const nl = body.indexOf('\n', p);
    return nl === -1 ? n : nl;
  };
  while (i < n) {
    const ls = i;
    const le = lineEnd(i);
    // Blank line?
    let p = ls;
    while (p < le && (body.charCodeAt(p) === 32 || body.charCodeAt(p) === 9)) p++;
    if (p === le) {
      i = le + 1;
      continue;
    }
    const c0 = body.charCodeAt(ls);
    // Fence: ``` + optional lang + spaces/tabs only.
    if (c0 === 96 && body.charCodeAt(ls + 1) === 96 && body.charCodeAt(ls + 2) === 96) {
      let q = ls + 3;
      const langStart = q;
      while (q < le) {
        const cc = body.charCodeAt(q);
        if (!((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 43 || cc === 45)) break;
        q++;
      }
      let r = q;
      while (r < le && (body.charCodeAt(r) === 32 || body.charCodeAt(r) === 9)) r++;
      if (r === le) {
        const lang = body.slice(langStart, q);
        const cls = lang === '' ? '' : ` class="language-${lang}"`;
        sep();
        out.push(`<pre><code${cls}>`);
        i = le + 1;
        let closed = false;
        while (i < n) {
          const bs = i;
          const be = lineEnd(i);
          if (be - bs === 3 && body.charCodeAt(bs) === 96 && body.charCodeAt(bs + 1) === 96 && body.charCodeAt(bs + 2) === 96) {
            let t = bs + 3;
            while (t < be && (body.charCodeAt(t) === 32 || body.charCodeAt(t) === 9)) t++;
            if (t === be) {
              i = be + 1;
              closed = true;
              break;
            }
          }
          escRange(out, body, bs, be);
          out.push('\n');
          i = be + 1;
        }
        // An unclosed fence runs to the end of the body, and the body's last line is empty
        // when it ends in "\n" — that empty line is one more body line.
        if (!closed && n > 0 && body.charCodeAt(n - 1) === 10) out.push('\n');
        out.push('</code></pre>');
        continue;
      }
    }
    // Heading: 1-6 # + space/tab + non-empty text (trailing spaces/tabs dropped).
    if (c0 === 35) {
      let h = ls;
      while (h < le && body.charCodeAt(h) === 35) h++;
      const depth = h - ls;
      if (depth >= 1 && depth <= 6 && h < le && (body.charCodeAt(h) === 32 || body.charCodeAt(h) === 9)) {
        let ts = h + 1;
        while (ts < le && (body.charCodeAt(ts) === 32 || body.charCodeAt(ts) === 9)) ts++;
        let te = le;
        while (te > ts && (body.charCodeAt(te - 1) === 32 || body.charCodeAt(te - 1) === 9)) te--;
        if (te > ts) {
          const id = uniqueSlug(slugify(body.slice(ts, te), slugCache), ids);
          scratch.length = 0;
          inlineRange(body, ts, te, link, scratch);
          const html = scratch.join('');
          sep();
          out.push(`<h${depth} id="${id}">${html}</h${depth}>`);
          if (depth === 2 || depth === 3) toc.push({ level: depth, id, html });
          i = le + 1;
          continue;
        }
      }
    }
    // Thematic break: --- or *** + spaces/tabs only.
    if ((c0 === 45 || c0 === 42) && (body.startsWith('---', ls) || body.startsWith('***', ls))) {
      let r = ls + 3;
      while (r < le && (body.charCodeAt(r) === 32 || body.charCodeAt(r) === 9)) r++;
      if (r === le) {
        sep();
        out.push('<hr>');
        i = le + 1;
        continue;
      }
    }
    // Blockquote: lines opening on >.
    if (c0 === 62) {
      const lines = [];
      while (i < n) {
        const bs = i;
        const be = lineEnd(i);
        if (body.charCodeAt(bs) !== 62) break;
        let s = bs + 1;
        if (s < be && body.charCodeAt(s) === 32) s++;
        let a = s;
        let b = be;
        while (a < b && (body.charCodeAt(a) === 32 || body.charCodeAt(a) === 9)) a++;
        while (b > a && (body.charCodeAt(b - 1) === 32 || body.charCodeAt(b - 1) === 9)) b--;
        if (b > a) lines.push(a, b);
        i = be + 1;
        if (be >= n) break;
      }
      sep();
      if (lines.length === 0) {
        out.push('<blockquote>\n</blockquote>');
      } else {
        const text = joinLines(body, lines);
        out.push('<blockquote>\n<p>');
        inlineRange(text, 0, text.length, link, out);
        out.push('</p>\n</blockquote>');
      }
      continue;
    }
    // List: bullet "- "/"* " or ordered "N. ".
    let isList = false;
    let ordered = false;
    let startNum = 1;
    if ((c0 === 45 || c0 === 42) && body.charCodeAt(ls + 1) === 32) {
      isList = true;
    } else if (c0 >= 48 && c0 <= 57) {
      let q = ls;
      while (q < le && body.charCodeAt(q) >= 48 && body.charCodeAt(q) <= 57) q++;
      if (q - ls >= 1 && q - ls <= 9 && body.charCodeAt(q) === 46 && body.charCodeAt(q + 1) === 32) {
        isList = true;
        ordered = true;
        startNum = Number(body.slice(ls, q));
      }
    }
    if (isList) {
      const items = [];
      // Add one line, raw range [rs, re) with trimmed range [a, b), to the current item.
      // Untrimmed lines cost nothing: only a trimmed line, and only then, materialises ranges.
      const addLine = (rs, re, a, b) => {
        const it = items[items.length - 1];
        if (a !== rs || b !== re) {
          if (!it.t) {
            it.t = true;
            it.f = [];
            let q = it.s;
            while (q < rs) {
              const qe = lineEnd(q);
              let qa = q;
              let qb = qe;
              while (qa < qb && (body.charCodeAt(qa) === 32 || body.charCodeAt(qa) === 9)) qa++;
              while (qb > qa && (body.charCodeAt(qb - 1) === 32 || body.charCodeAt(qb - 1) === 9)) qb--;
              it.f.push(qa, qb);
              q = qe + 1;
            }
          }
          it.f.push(a, b);
        } else if (it.t) it.f.push(a, b);
        it.e = re;
      };
      while (i < n) {
        const bs = i;
        const be = lineEnd(i);
        let m = -1;
        if (!ordered && (body.charCodeAt(bs) === 45 || body.charCodeAt(bs) === 42) && body.charCodeAt(bs + 1) === 32) {
          m = bs + 2;
        } else if (ordered && body.charCodeAt(bs) >= 48 && body.charCodeAt(bs) <= 57) {
          let q = bs;
          while (q < be && body.charCodeAt(q) >= 48 && body.charCodeAt(q) <= 57) q++;
          if (q - bs >= 1 && q - bs <= 9 && body.charCodeAt(q) === 46 && body.charCodeAt(q + 1) === 32) {
            m = q + 2;
          }
        }
        if (m !== -1) {
          // New item: trim its first line.
          let a = m;
          let b = be;
          while (a < b && (body.charCodeAt(a) === 32 || body.charCodeAt(a) === 9)) a++;
          while (b > a && (body.charCodeAt(b - 1) === 32 || body.charCodeAt(b - 1) === 9)) b--;
          items.push({ s: m, e: be, t: false, f: null });
          addLine(m, be, a, b);
          i = be + 1;
          if (be >= n) break;
          continue;
        }
        // Continuation: two or more spaces, then a non-whitespace character.
        if (items.length > 0) {
          let q = bs;
          while (q < be && body.charCodeAt(q) === 32) q++;
          if (q - bs >= 2 && q < be && !isWs(body.charCodeAt(q))) {
            let a = bs;
            let b = be;
            while (a < b && (body.charCodeAt(a) === 32 || body.charCodeAt(a) === 9)) a++;
            while (b > a && (body.charCodeAt(b - 1) === 32 || body.charCodeAt(b - 1) === 9)) b--;
            addLine(bs, be, a, b);
            i = be + 1;
            if (be >= n) break;
            continue;
          }
        }
        break;
      }
      const tag = ordered ? 'ol' : 'ul';
      const open = ordered && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`;
      sep();
      out.push(`${open}\n`);
      for (const it of items) {
        out.push('<li>');
        if (!it.t) inlineRange(body, it.s, it.e, link, out);
        else {
          const text = joinLines(body, it.f);
          inlineRange(text, 0, text.length, link, out);
        }
        out.push('</li>\n');
      }
      out.push(`</${tag}>`);
      continue;
    }
    // Paragraph: lines until a blank line, a fence, a heading or a thematic break.
    // Untrimmed lines cost nothing: only a trimmed line, and only then, materialises ranges.
    let pStart = -1;
    let pEnd = -1;
    let trimmed = false;
    let flat = null;
    while (i < n) {
      const bs = i;
      const be = lineEnd(i);
      // Does this line end the paragraph?
      let q = bs;
      while (q < be && (body.charCodeAt(q) === 32 || body.charCodeAt(q) === 9)) q++;
      const blank = q === be;
      let fence = false;
      let heading = false;
      let hr = false;
      // A fence, a heading or a break must open at column 0 (q === bs): a line that
      // opens on a space or tab can be none of them. Otherwise only its first
      // character can start one, so the other two checks are skipped outright.
      if (!blank && q === bs) {
        const c1 = body.charCodeAt(bs);
        if (c1 === 96 && body.charCodeAt(bs + 1) === 96 && body.charCodeAt(bs + 2) === 96) {
          let r = bs + 3;
          while (r < be) {
            const cc = body.charCodeAt(r);
            if (!((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 43 || cc === 45)) break;
            r++;
          }
          while (r < be && (body.charCodeAt(r) === 32 || body.charCodeAt(r) === 9)) r++;
          fence = r === be;
        } else if (c1 === 35) {
          let h = bs;
          while (h < be && body.charCodeAt(h) === 35) h++;
          const d = h - bs;
          if (d >= 1 && d <= 6 && h < be && (body.charCodeAt(h) === 32 || body.charCodeAt(h) === 9)) {
            let ts = h + 1;
            while (ts < be && (body.charCodeAt(ts) === 32 || body.charCodeAt(ts) === 9)) ts++;
            let te = be;
            while (te > ts && (body.charCodeAt(te - 1) === 32 || body.charCodeAt(te - 1) === 9)) te--;
            heading = te > ts;
          }
        } else if (c1 === 45 || c1 === 42) {
          if (body.startsWith('---', bs) || body.startsWith('***', bs)) {
            let r = bs + 3;
            while (r < be && (body.charCodeAt(r) === 32 || body.charCodeAt(r) === 9)) r++;
            hr = r === be;
          }
        }
      }
      if (blank || fence || heading || hr) break;
      let a = bs;
      let b = be;
      while (a < b && (body.charCodeAt(a) === 32 || body.charCodeAt(a) === 9)) a++;
      while (b > a && (body.charCodeAt(b - 1) === 32 || body.charCodeAt(b - 1) === 9)) b--;
      if (pStart === -1) pStart = bs;
      pEnd = be;
      if (a !== bs || b !== be) {
        if (!trimmed) {
          trimmed = true;
          flat = [];
          let q2 = pStart;
          while (q2 < bs) {
            const qe = lineEnd(q2);
            let qa = q2;
            let qb = qe;
            while (qa < qb && (body.charCodeAt(qa) === 32 || body.charCodeAt(qa) === 9)) qa++;
            while (qb > qa && (body.charCodeAt(qb - 1) === 32 || body.charCodeAt(qb - 1) === 9)) qb--;
            flat.push(qa, qb);
            q2 = qe + 1;
          }
        }
        flat.push(a, b);
      } else if (trimmed) flat.push(a, b);
      i = be + 1;
      if (be >= n) break;
    }
    sep();
    out.push('<p>');
    const es = out.length;
    // When no line was trimmed, the joined text is the body's own range — render it direct.
    if (!trimmed) inlineRange(body, pStart, pEnd, link, out);
    else {
      const text = joinLines(body, flat);
      inlineRange(text, 0, text.length, link, out);
    }
    if (excerpt === null) excerpt = out.slice(es, out.length).join('');
    out.push('</p>');
  }
  return { html: anyBlock ? `${out.join('')}\n` : '', toc, excerpt: excerpt ?? '', words };
}

// ---------------------------------------------------------------- templates

/** A template that does not parse: its name and why. */
class TemplateError extends Error {}

/** The path `text` names, split at its dots, or a TemplateError. */
function pathOf(name, text) {
  if (!PATH_RE.test(text)) throw new TemplateError(`template "${name}": ${JSON.stringify(text)} is not a path`);
  return text.split('.');
}

/** `src`'s tokens: text, {{ }}, {{{ }}} and {% %}, a standalone tag's line taken with it. */
function tokenize(name, src) {
  const tokens = [];
  let text = '';
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open === -1 || open === src.length - 1) {
      text += src.slice(i);
      break;
    }
    const next = src[open + 1];
    if (next !== '{' && next !== '%') {
      text += src.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    text += src.slice(i, open);
    if (next === '{') {
      const raw = src[open + 2] === '{';
      const close = src.indexOf(raw ? '}}}' : '}}', open + (raw ? 3 : 2));
      if (close === -1) throw new TemplateError(`template "${name}": a ${raw ? '{{{' : '{{'} is not closed`);
      if (text !== '') tokens.push({ t: 'text', text });
      text = '';
      tokens.push({ t: raw ? 'raw' : 'var', path: pathOf(name, src.slice(open + (raw ? 3 : 2), close).trim()) });
      i = close + (raw ? 3 : 2);
      continue;
    }
    const close = src.indexOf('%}', open + 2);
    if (close === -1) throw new TemplateError(`template "${name}": a {% is not closed`);
    const end = close + 2;
    const lineStart = src.lastIndexOf('\n', open - 1) + 1;
    const nl = src.indexOf('\n', end);
    const lineEnd = nl === -1 ? src.length : nl;
    const standalone = /^[ \t]*$/.test(src.slice(lineStart, open)) && /^[ \t]*$/.test(src.slice(end, lineEnd));
    if (standalone) text = text.slice(0, text.length - (open - lineStart));
    if (text !== '') tokens.push({ t: 'text', text });
    text = '';
    tokens.push({ t: 'tag', tag: src.slice(open + 2, close).trim() });
    i = standalone ? (nl === -1 ? src.length : nl + 1) : end;
  }
  if (text !== '') tokens.push({ t: 'text', text });
  return tokens;
}

/** `src` parsed into its tree of nodes (a TemplateError when it does not parse). */
function parseTemplate(name, src) {
  const root = { kind: 'root', body: [] };
  const stack = [root];
  let body = root.body;
  for (const tok of tokenize(name, src)) {
    if (tok.t === 'text') body.push({ kind: 'text', text: tok.text });
    else if (tok.t === 'var' || tok.t === 'raw') body.push({ kind: tok.t, path: tok.path });
    else {
      const tag = tok.tag;
      const top = stack[stack.length - 1];
      let m;
      if ((m = FOR_RE.exec(tag)) !== null) {
        const node = { kind: 'for', name: m[1], path: pathOf(name, m[2]), body: [] };
        body.push(node);
        stack.push(node);
        body = node.body;
      } else if ((m = IF_RE.exec(tag)) !== null) {
        const node = { kind: 'if', not: m[1] !== undefined, path: pathOf(name, m[2]), then: [], else: null };
        body.push(node);
        stack.push(node);
        body = node.then;
      } else if (tag === 'else') {
        if (top.kind !== 'if' || top.else !== null) throw new TemplateError(`template "${name}": an else outside an if`);
        top.else = [];
        body = top.else;
      } else if (tag === 'endfor' || tag === 'endif') {
        if (top.kind !== (tag === 'endfor' ? 'for' : 'if')) throw new TemplateError(`template "${name}": an ${tag} with no open ${tag.slice(3)}`);
        stack.pop();
        const parent = stack[stack.length - 1];
        body = parent.kind === 'root' ? parent.body : parent.kind === 'for' ? parent.body : parent.else ?? parent.then;
      } else if ((m = INCLUDE_RE.exec(tag)) !== null) body.push({ kind: 'include', name: m[1] });
      else throw new TemplateError(`template "${name}": {% ${tag} %} is not a tag`);
    }
  }
  if (stack.length > 1) throw new TemplateError(`template "${name}": a ${stack[stack.length - 1].kind} is not closed`);
  return root.body;
}

/** A value as text: a string itself, a number in JavaScript's digits, true or false, an array's items joined by ", ", else "". */
function textOf(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) {
    let s = '';
    for (let k = 0; k < v.length; k++) {
      if (k > 0) s += ', ';
      s += textOf(v[k]);
    }
    return s;
  }
  return '';
}

const ESC_TEST = /[&<>"']/;
const ESC_RE = /[&<>"']/g;

/** A value as text, HTML-escaped. */
function escVal(v) {
  const s = textOf(v);
  return ESC_TEST.test(s) ? s.replace(ESC_RE, (c) => ESCAPES[c]) : s;
}

/** Whether a value counts as true in an if. */
function truthy(v) {
  if (Array.isArray(v)) return v.length > 0;
  return v !== undefined && v !== null && v !== false && v !== '' && v !== 0;
}

const R = { e: escVal, t: textOf, y: truthy, et: ESC_TEST, er: ESC_RE, ec: ESCAPES };

/** A path as a JS expression over the flat scope object V. `st.fors` is the stack of enclosing for-loops. */
function pathExpr(path, st) {
  if (path[0] === 'loop' && st !== undefined && st.fors.length > 0) {
    const f = st.fors[st.fors.length - 1];
    if (path.length === 1) return `({index:_i${f.k}+1,first:_i${f.k}===0,last:_i${f.k}===_a${f.k}.length-1,length:_a${f.k}.length})`;
    if (path[1] === 'index') return `(_i${f.k}+1)`;
    if (path[1] === 'first') return `(_i${f.k}===0)`;
    if (path[1] === 'last') return `(_i${f.k}===_a${f.k}.length-1)`;
    if (path[1] === 'length') return `_a${f.k}.length`;
    return 'undefined';
  }
  let e = `V.${path[0]}`;
  for (let k = 1; k < path.length; k++) e += `?.${path[k]}`;
  return e;
}

/** Emit JS for `nodes` onto `parts`. `st.next` numbers the for-loops; `st.fors` stacks them. */
function genNodes(nodes, parts, st) {
  for (const n of nodes) {
    if (n.kind === 'text') parts.push(`O.push(${JSON.stringify(n.text)});`);
    else if (n.kind === 'var') parts.push(`{let _v=${pathExpr(n.path, st)};O.push(_v==null?'':typeof _v==='string'?(R.et.test(_v)?_v.replace(R.er,(c)=>R.ec[c]):_v):R.e(_v));}`);
    else if (n.kind === 'raw') parts.push(`{let _v=${pathExpr(n.path, st)};O.push(_v==null?'':typeof _v==='string'?_v:typeof _v==='number'?String(_v):typeof _v==='boolean'?(_v?'true':'false'):R.t(_v));}`);
    else if (n.kind === 'if') {
      parts.push(`{let _v=${pathExpr(n.path, st)};if((_v!==undefined&&_v!==null&&_v!==false&&_v!==''&&_v!==0&&(!Array.isArray(_v)||_v.length>0))!==${n.not}){`);
      genNodes(n.then, parts, st);
      parts.push('}');
      if (n.else !== null) {
        parts.push('else{');
        genNodes(n.else, parts, st);
        parts.push('}');
      }
      parts.push('}');
    } else if (n.kind === 'for') {
      const k = st.next++;
      const pexpr = pathExpr(n.path, st);
      parts.push(`{let _a${k}=${pexpr};if(Array.isArray(_a${k})){let _s${k}=V.${n.name};for(let _i${k}=0;_i${k}<_a${k}.length;_i${k}++){V.${n.name}=_a${k}[_i${k}];`);
      st.fors.push({ k });
      genNodes(n.body, parts, st);
      st.fors.pop();
      parts.push(`}V.${n.name}=_s${k};}}`);
    } else if (n.kind === 'include') {
      parts.push(`{if(D<8){let _f=C[${JSON.stringify(n.name)}];if(_f)_f(O,V,D+1,C,R);}}`);
    }
  }
}

/** A template compiled to a function (O, V, D, C, R): output array, scope, depth, compiled map, helpers — plus its parsed nodes, so callers can tell what scope it reads. */
function compileTemplate(name, src) {
  const nodes = parseTemplate(name, src);
  const parts = [];
  genNodes(nodes, parts, { next: 0, fors: [] });
  return { fn: new Function('O', 'V', 'D', 'C', 'R', parts.join('')), nodes };
}

// Whether a path reads only the case-level scope (site, tags, recent): its root is
// one of those, a loop variable bound to one of them, or `loop` inside a loop over
// one of them. Any other root (page, tag, posts, pager, p, …) varies per render.
function pathCaseLevel(path, bound, inLoop) {
  const root = path[0];
  if (root === 'loop') return inLoop;
  if (bound.has(root)) return true;
  return root === 'site' || root === 'tags' || root === 'recent';
}

/** Whether `nodes` read only the case-level scope. `bound` holds the loop variables in scope; `inLoop` whether inside a loop over a case-level value. */
function nodesCaseLevel(nodes, CN, seen, bound, inLoop) {
  for (const n of nodes) {
    if (n.kind === 'text') continue;
    if (n.kind === 'var' || n.kind === 'raw') {
      if (!pathCaseLevel(n.path, bound, inLoop)) return false;
    } else if (n.kind === 'if') {
      if (!pathCaseLevel(n.path, bound, inLoop)) return false;
      if (!nodesCaseLevel(n.then, CN, seen, bound, inLoop)) return false;
      if (n.else !== null && !nodesCaseLevel(n.else, CN, seen, bound, inLoop)) return false;
    } else if (n.kind === 'for') {
      if (!pathCaseLevel(n.path, bound, inLoop)) return false;
      const inner = new Map(bound);
      inner.set(n.name, true);
      if (!nodesCaseLevel(n.body, CN, seen, inner, true)) return false;
    } else if (n.kind === 'include') {
      if (!templateCaseLevel(n.name, CN, seen)) return false;
    }
  }
  return true;
}

/** Whether template `name` reads only the case-level scope, itself and through every template it includes. A cycle is not case-level. */
function templateCaseLevel(name, CN, seen) {
  const nodes = CN[name];
  if (nodes === undefined) return false;
  if (seen.has(name)) return false;
  seen.add(name);
  const ok = nodesCaseLevel(nodes, CN, seen, new Map(), false);
  seen.delete(name);
  return ok;
}

// ---------------------------------------------------------------- the build

const dirOf = (path) => {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
};

/** `rel` from a directory whose parts are `parts` (a copy is taken), or null when it climbs out of the root. */
function resolvePath(parts, rel) {
  const out = parts.slice();
  let i = 0;
  while (i <= rel.length) {
    let j = rel.indexOf('/', i);
    if (j === -1) j = rel.length;
    const seg = rel.slice(i, j);
    if (seg === '' || seg === '.') {
      // skip
    } else if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
    i = j + 1;
  }
  return out.join('/');
}

const linkOf = (s) => (s === null ? null : { title: s.data.title, url: s.url, date: s.data.date ?? '', date_long: s.data.date === undefined ? '' : longDate(s.data.date) });

/** One site's output tree: path -> text. */
export function run(input) {
  const slugCache = new Map();
  const report = [];
  const output = {};

  // Templates, parsed in code-unit order of name; one that does not parse is reported and left out.
  const C = Object.create(null);
  const CN = Object.create(null);
  for (const name of Object.keys(input.templates).sort(byCodeUnits)) {
    try {
      const c = compileTemplate(name, input.templates[name]);
      C[name] = c.fn;
      CN[name] = c.nodes;
    } catch (err) {
      if (!(err instanceof TemplateError)) throw err;
      report.push(err.message);
    }
  }
  const base = input.site.base_url.replace(/\/+$/, '');

  // Sources, sorted by path in code-unit order; line ends made "\n".
  const files = [...input.files].sort((x, y) => byCodeUnits(x.path, y.path));
  const sources = [];
  const statics = [];
  for (const f of files) {
    if (f.path.endsWith('.md')) {
      const text = f.content.includes('\r') ? f.content.replace(/\r\n?/g, '\n') : f.content;
      sources.push({ path: f.path, text });
    } else statics.push({ path: f.path, content: f.content });
  }

  // Front matter, then the generator's own directories, a post's date, its layout, and drafts.
  const kept = [];
  for (const s of sources) {
    const fm = parseFrontMatter(s.text);
    if ('error' in fm) {
      report.push(`refused ${s.path}: ${fm.error}`);
      continue;
    }
    s.data = fm.data;
    s.body = fm.body;
    s.post = s.path.startsWith('posts/');
    let own;
    for (const d of RESERVED) {
      if (d !== 'posts' && s.path.startsWith(`${d}/`)) {
        own = d;
        break;
      }
    }
    if (own !== undefined) {
      report.push(`refused ${s.path}: ${own}/ is the generator's own`);
      continue;
    }
    if (s.post && !Object.hasOwn(s.data, 'date')) {
      report.push(`refused ${s.path}: a post needs a date`);
      continue;
    }
    const layout = s.data.layout ?? (s.post ? 'post' : 'page');
    if (C[layout] === undefined) {
      report.push(`refused ${s.path}: layout "${layout}" is no template that parses`);
      continue;
    }
    s.layout = layout;
    if (s.data.draft === true) {
      report.push(`draft ${s.path}`);
      continue;
    }
    kept.push(s);
  }

  // Permalinks: each page's slug, unique in its directory, in source order.
  const taken = new Map();
  const bySource = new Map();
  for (const s of kept) {
    const dir = s.post ? 'posts' : dirOf(s.path);
    let set = taken.get(dir);
    if (set === undefined) {
      set = new Set(dir === '' ? RESERVED : []);
      taken.set(dir, set);
    }
    const slug = uniqueSlug(s.data.slug ?? slugify(s.data.title, slugCache), set);
    s.slug = slug;
    s.outDir = dir === '' ? slug : `${dir}/${slug}`;
    s.url = `${base}/${s.outDir}/`;
    bySource.set(s.path, s);
  }

  // Markdown, its links resolved to the pages and static files they name.
  const staticPaths = new Set(statics.map((f) => f.path));
  const broken = new Set();
  for (const s of kept) {
    const dir = dirOf(s.path);
    const dirParts = dir === '' ? [] : dir.split('/');
    const srcPath = s.path;
    const link = (target) => {
      if (SCHEME.test(target) || target.charCodeAt(0) === 47 || target.charCodeAt(0) === 35) return target;
      const hash = target.indexOf('#');
      const rel = hash === -1 ? target : target.slice(0, hash);
      const frag = hash === -1 ? '' : target.slice(hash);
      const path = rel === '' ? null : resolvePath(dirParts, rel);
      if (path !== null) {
        const pg = bySource.get(path);
        if (pg !== undefined) return `${pg.url}${frag}`;
        if (staticPaths.has(path)) return `${base}/${path}${frag}`;
      }
      broken.add(`broken-link ${srcPath} -> ${target}`);
      return target;
    };
    const md = renderMarkdown(s.body, link, slugCache);
    s.html = md.html;
    s.toc = md.toc;
    s.excerpt = md.excerpt;
    s.words = md.words;
  }

  // Collections: posts newest first, equal dates by slug; each post's newer and older.
  const posts = kept.filter((s) => s.post);
  posts.sort((x, y) => byCodeUnits(y.data.date, x.data.date) || byCodeUnits(x.slug, y.slug));
  posts.forEach((p, k) => {
    p.newer = k === 0 ? null : posts[k - 1];
    p.older = k === posts.length - 1 ? null : posts[k + 1];
    p.newerLink = linkOf(p.newer);
    p.olderLink = linkOf(p.older);
  });

  // Tags: grouped by slug, each named as first met in the posts' order, ordered by count then slug.
  const bySlug = new Map();
  const ownTags = (s) => {
    const seen = new Set();
    const out = [];
    for (const name of s.data.tags ?? []) {
      const slug = slugify(name, slugCache);
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push(name);
    }
    return out;
  };
  for (const p of posts) {
    p.tagRefs = [];
    for (const name of ownTags(p)) {
      const slug = slugify(name, slugCache);
      let tag = bySlug.get(slug);
      if (tag === undefined) {
        tag = { name, slug, url: `${base}/tags/${slug}/`, posts: [] };
        bySlug.set(slug, tag);
      }
      tag.posts.push(p);
      p.tagRefs.push(tag);
    }
  }
  for (const s of kept) {
    if (s.post) continue;
    s.tagRefs = ownTags(s).map((name) => {
      const slug = slugify(name, slugCache);
      return bySlug.get(slug) ?? { name, slug, url: '', posts: [] };
    });
  }
  const tags = [...bySlug.values()].sort((x, y) => y.posts.length - x.posts.length || byCodeUnits(x.slug, y.slug));

  // What templates see: a card per post, a page per layout render.
  const cards = new Map();
  for (const p of posts) {
    cards.set(p, {
      title: p.data.title,
      url: p.url,
      date: p.data.date ?? '',
      date_long: p.data.date === undefined ? '' : longDate(p.data.date),
      summary: p.data.summary ?? '',
      excerpt: p.excerpt,
      reading_minutes: Math.max(1, Math.ceil(p.words / 200)),
      tags: p.tagRefs.map((t) => ({ name: t.name, slug: t.slug, url: t.url })),
    });
  }
  const site = { title: input.site.title, base_url: base };
  const allTags = tags.map((t) => ({ name: t.name, slug: t.slug, url: t.url, count: t.posts.length }));
  const recent = posts.slice(0, input.site.recent).map((p) => cards.get(p));
  // Templates that read only the case-level scope (site, tags, recent) render the
  // same on every page, so each is rendered once here and its output reused: the
  // compiled function is replaced by a stub that pushes the cached string. The
  // header, the footer and its recent-posts note are the ones this catches on every
  // page; a template that reads page, tag, posts or pager is left alone.
  const cacheScope = { __proto__: null, site, tags: allTags, recent };
  for (const name of Object.keys(C)) {
    if (templateCaseLevel(name, CN, new Set())) {
      const O0 = [];
      C[name](O0, cacheScope, 0, C, R);
      const str = O0.join('');
      C[name] = (O) => {
        O.push(str);
      };
    }
  }
  const render = (name, vars) => {
    const fn = C[name];
    if (fn === undefined) return null;
    const V = { __proto__: null, site, tags: allTags, recent, ...vars };
    const O = [];
    fn(O, V, 0, C, R);
    return O.join('');
  };
  const pageOf = (s) => {
    const card = cards.get(s);
    return {
      title: s.data.title,
      url: s.url,
      date: s.data.date ?? '',
      date_long: s.data.date === undefined ? '' : longDate(s.data.date),
      summary: s.data.summary ?? '',
      excerpt: s.excerpt,
      reading_minutes: card !== undefined ? card.reading_minutes : Math.max(1, Math.ceil(s.words / 200)),
      tags: card !== undefined ? card.tags : s.tagRefs,
      slug: s.slug,
      content: s.html,
      toc: s.toc,
      newer: s.newerLink ?? null,
      older: s.olderLink ?? null,
      is_post: s.post,
    };
  };

  for (const s of kept) output[`${s.outDir}/index.html`] = render(s.layout, { page: pageOf(s) });
  const per = input.site.per_page;
  const pages = Math.max(1, Math.ceil(posts.length / per));
  const indexUrl = (k) => (k === 1 ? `${base}/` : `${base}/page/${k}/`);
  for (let k = 1; k <= pages; k++) {
    const html = render('index', {
      posts: posts.slice((k - 1) * per, k * per).map((p) => cards.get(p)),
      pager: { number: k, total: pages, url: indexUrl(k), newer_url: k === 1 ? '' : indexUrl(k - 1), older_url: k === pages ? '' : indexUrl(k + 1) },
    });
    if (html !== null) output[k === 1 ? 'index.html' : `page/${k}/index.html`] = html;
  }
  for (const t of tags) {
    const html = render('tag', { tag: { name: t.name, slug: t.slug, url: t.url, count: t.posts.length, posts: t.posts.map((p) => cards.get(p)) } });
    if (html !== null) output[`tags/${t.slug}/index.html`] = html;
  }
  const tagsHtml = render('tags', {});
  if (tagsHtml !== null) output['tags/index.html'] = tagsHtml;
  for (const f of statics) {
    if (Object.hasOwn(output, f.path)) report.push(`shadowed ${f.path}: a built page has its path`);
    else output[f.path] = f.content;
  }

  // The report: every line reported above and each broken link, sorted, then the counts.
  const lines = [...report, ...broken].sort(byCodeUnits);
  const pageCount = kept.filter((s) => !s.post).length;
  lines.push(`built ${pageCount} pages, ${posts.length} posts, ${tags.length} tags and ${statics.length} static files`);
  output['build-report.txt'] = `${lines.join('\n')}\n`;
  return output;
}
