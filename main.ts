// PNG squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
// Strategy: shrink the image before DEFLATE (palette / grey / tRNS colour-type
// reduction), then pick the best filter per row (fixed, minimum-sum, fewest-pairs
// or brute force by real deflate cost), then write the winner with zlib level 9.
// Deterministic: no clock, no randomness, no environment input.
//
// Entry: node /bot/main.ts  (Node 22, TypeScript types stripped natively).
// Reads  /input/<id>/image.png  (MAKEFUN_INPUT_DIR), writes /output/<id>/image.png.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// PNG chunk plumbing (CRC-32, chunk writer, IHDR).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoder: the contest's inputs are stored RGBA, but decode generally
// (colour types 0, 2, 3, 4, 6; filters 0-4) and always return RGBA.
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left: number, above: number, upLeft: number): number {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function unfilterRow(
  filter: number,
  row: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
): void {
  const n = row.length;
  if (filter === 0) return;
  if (filter === 1) {
    for (let x = bpp; x < n; x++) row[x] = (row[x] + row[x - bpp]) & 0xff;
  } else if (filter === 2) {
    if (prev) for (let x = 0; x < n; x++) row[x] = (row[x] + prev[x]) & 0xff;
  } else if (filter === 3) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      row[x] = (row[x] + ((left + up) >> 1)) & 0xff;
    }
  } else if (filter === 4) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      row[x] = (row[x] + paethPredictor(left, up, upLeft)) & 0xff;
    }
  } else {
    throw new Error('unknown filter ' + filter);
  }
}

interface Decoded {
  rgba: Uint8Array;
  width: number;
  height: number;
}

function decodePng(bytes: Uint8Array): Decoded {
  // Signature.
  if (
    bytes.length < 8 ||
    bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71 ||
    bytes[4] !== 13 || bytes[5] !== 10 || bytes[6] !== 26 || bytes[7] !== 10
  ) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: number[] = [];
  let seenIhdr = false;
  let seenIend = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      seenIhdr = true;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      for (let i = 0; i < data.length; i++) idat.push(data[i]);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend) throw new Error('truncated PNG');
  if (bitDepth !== 8) throw new Error('bit depth ' + bitDepth);
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('colour type ' + colourType);
  const raw = inflateSync(Uint8Array.from(idat));
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    unfilterRow(filter, row, prev, ch);
    samples.set(row, y * stride);
    prev = row;
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette.
    if (!plte) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Forward PNG filters (one row) and the per-row cost heuristics.
// ---------------------------------------------------------------------------

function filterRow(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      out[x] = (cur[x] - left) & 0xff;
    }
  } else if (type === 2) {
    if (!prev) {
      out.set(cur);
    } else {
      for (let x = 0; x < n; x++) out[x] = (cur[x] - prev[x]) & 0xff;
    }
  } else if (type === 3) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      out[x] = (cur[x] - paethPredictor(left, up, upLeft)) & 0xff;
    }
  }
}

/** Minimum-sum heuristic (PNG spec 12.8): sum of |signed byte| over a row. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Fewest-distinct-pairs heuristic: distinct adjacent byte pairs in a row. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? at most 256 colours? a single transparent key?
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
  first: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  const firsts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) {
          many = true;
        } else {
          counts.set(c, 1);
          firsts.set(c, i);
        }
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return {
        r: b[0],
        g: b[1],
        b: b[2],
        a: b[3],
        word: c,
        count: counts.get(c)!,
        first: firsts.get(c)!,
      };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. -1 when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Forms: the colour type + samples a form writes, and its PLTE/tRNS chunks.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | 'minsum' | 'pairs' | 'brute')[];
}

const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

/** Palette entries in the order a trial writes them: transparent first, then by `order`. */
function paletteOrder(colours: Colour[], order: string): Colour[] {
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  const filters: Form['filters'] =
    order === 'count' ? [0] : [0, 'minsum', 'pairs', 'brute'];
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters };
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      forms.push(paletteForm(rgba, colours, order));
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Per-row filter selection and the screen.
// ---------------------------------------------------------------------------

/** The zlib setting the screen ranks choices by (the scale's SCREEN). */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The filtered data of `samples` (height rows of width x bpp), each row behind
 * its filter byte, by `choice`: a fixed filter (0-4), 'minsum', 'pairs' or
 * 'brute' (each filter deflated after the 32 KiB written before it, smallest kept).
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | 'minsum' | 'pairs' | 'brute',
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** Bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) +
  (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

interface Candidate {
  form: Form;
  choice: number | 'minsum' | 'pairs' | 'brute';
  data: Uint8Array;
  bytes6: number;
}

/**
 * The screen's winner: try every form x filter choice, rank by zlib level 6
 * (plus PLTE/tRNS overhead), then re-deflate the best few at level 9 (and a
 * couple of neighbouring settings) and keep the smallest file overall.
 * Never writes more than the level-6 screen's winner for its best choice.
 */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  // Keep the best few candidates; each owns its filtered-data buffer. Losers'
  // buffers are recycled as the next choice's scratch (never a kept buffer).
  const kept: Candidate[] = [];
  let spare: Uint8Array | null = null;
  const consider = (form: Form, choice: number | 'minsum' | 'pairs' | 'brute', data: Uint8Array, bytes: number) => {
    const worst = kept.length === 0 ? Infinity : Math.max(...kept.map((k) => k.bytes6));
    if (kept.length < 4 || bytes < worst) {
      kept.push({ form, choice, data, bytes6: bytes });
      kept.sort((a, b) => a.bytes6 - b.bytes6);
      if (kept.length > 4) {
        const dropped = kept.pop()!;
        spare = dropped.data;
      }
    } else {
      spare = data;
    }
  };
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const buf = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      spare = null;
      const data = filtered(form.samples, width, height, form.bpp, choice, buf);
      const zlib = deflateSync(data, SCREEN);
      consider(form, choice, data, zlib.length + chunks);
    }
  }
  // Re-deflate the best four at level 9; keep the smallest file overall.
  kept.sort((a, b) => a.bytes6 - b.bytes6);
  let best: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const c of kept.slice(0, 4)) {
    const chunks = chunkBytes(c.form);
    const settings = [
      { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
      SCREEN,
    ];
    for (const s of settings) {
      const z = deflateSync(c.data, s);
      const total = z.length + chunks;
      if (total < bestBytes) {
        bestBytes = total;
        best = pngOfForm(width, height, c.form, new Uint8Array(z.buffer, z.byteOffset, z.length));
      }
    }
  }
  return best!;
}

// ---------------------------------------------------------------------------
// Main: one pass over /input, one PNG out per instance.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
