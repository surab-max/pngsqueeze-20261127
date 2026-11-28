// pngsqueeze: lossless PNG optimizer for the make.fun png-squeeze bounty.
// Pure Node built-ins, deterministic (all budgets by fixed work, never the clock).
// Pipeline per image: decode stored RGBA PNG -> analyse -> candidate forms
// (palette / grey / RGB / RGBA, tRNS key) -> per-row minsum filter choice,
// screened by zlib level 6 -> re-encode the winner with a greedy-lazy LZ77
// + dynamic-Huffman DEFLATE written here (zlib level 9 kept when smaller).
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------- CRC-32 / Adler-32 / PNG assembly ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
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
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------- PNG decode (to RGBA) ----------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- Analysis / forms ----------
type Colour = { rgba: number[]; word: number; count: number };
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
type Form = { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null };
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- Filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
// Filtered raw data for one form under one strategy: 'minsum' (per-row best
// signed sum), 'pairs' (per-row fewest distinct adjacent byte pairs),
// 'brute' (per-row best by actual deflate size of the row after the 32 KiB
// written before it, as the kit's scale compressor does), or a fixed filter
// type 0..4.
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | 'minsum' | 'pairs' | 'brute'): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    } else if (choice === 'minsum' || choice === 'pairs') {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        let cost: number;
        if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
        else {
          const row = trial[t].subarray(1);
          const stamp = y * 5 + t + 1;
          let n = 0;
          for (let i = 1; i < row.length; i++) {
            const pair = (row[i - 1] << 8) | row[i];
            if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
          }
          cost = n;
        }
        if (cost < best) { best = cost; type = t; }
      }
      raw[at] = type;
      raw.set(trial[type].subarray(1), at + 1);
    } else {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        trial[t][0] = t;
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
      raw[at] = type;
      raw.set(trial[type].subarray(1), at + 1);
    }
  }
  return raw;
}

// ---------- DEFLATE: greedy-lazy LZ77 + dynamic/fixed Huffman ----------
// Length codes (RFC 1951): symbol 257+i, base length, extra bits.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCode(len: number): [number, number, number] {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return [257 + lo, len - LEN_BASE[lo], LEN_EXTRA[lo]];
}
function distCode(d: number): [number, number, number] {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return [lo, d - DIST_BASE[lo], DIST_EXTRA[lo]];
}

class BitWriter {
  out: number[] = [];
  bitBuf = 0;
  bitCnt = 0;
  write(bits: number, len: number): void {
    this.bitBuf |= (bits & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) { this.out.push(this.bitBuf & 0xff); this.bitBuf >>>= 8; this.bitCnt -= 8; }
  }
  finish(): Uint8Array {
    if (this.bitCnt > 0) this.out.push(this.bitBuf & 0xff);
    this.bitBuf = 0; this.bitCnt = 0;
    return Uint8Array.from(this.out);
  }
}

// Length-limited Huffman code lengths from frequencies (zlib-style tree +
// overflow fix, lengths reassigned by frequency). Returns lengths array.
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const len = new Uint8Array(n);
  let count = 0, only = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { count++; only = i; }
  if (count === 0) return len;
  if (count === 1) { len[only] = 1; return len; }
  // Min-heap of tree nodes by weight.
  const weight: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const sym: number[] = [];
  const heap: number[] = [];
  const less = (a: number, b: number): boolean => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const push = (node: number): void => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (less(heap[p], heap[i])) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) {
    const id = weight.length;
    weight.push(freq[i]); left.push(-1); right.push(-1); sym.push(i); push(id);
  }
  while (heap.length > 1) {
    const a = pop(), b = pop();
    const id = weight.length;
    weight.push(weight[a] + weight[b]); left.push(a); right.push(b); sym.push(-1); push(id);
  }
  const root = heap[0];
  const depth = new Int16Array(weight.length);
  const stack = [root];
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  while (stack.length) {
    const node = stack.pop() as number;
    if (sym[node] >= 0) {
      let d = depth[node];
      if (d > maxBits) { d = maxBits; overflow++; }
      len[sym[node]] = d;
      blCount[d]++;
    } else {
      depth[left[node]] = depth[node] + 1;
      depth[right[node]] = depth[node] + 1;
      stack.push(left[node]); stack.push(right[node]);
    }
  }
  if (overflow > 0) {
    while (overflow > 0) {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    // Reassign lengths by frequency: least frequent gets the longest.
    const order: number[] = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[a] - freq[b] || a - b);
    let k = 0;
    for (let d = maxBits; d >= 1; d--) {
      for (let j = 0; j < blCount[d]; j++) len[order[k++]] = d;
    }
  }
  return len;
}
// Canonical Huffman codes from lengths. Returns codes array (0 for unused).
function canonicalCodes(len: Uint8Array): Uint32Array {
  const maxBits = Math.max(0, ...len);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < len.length; i++) if (len[i] > 0) blCount[len[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) if (len[i] > 0) codes[i] = nextCode[len[i]]++;
  return codes;
}
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
// Validate a length set: max length, Kraft sum == 1 (for >= 2 symbols).
function validLengths(len: Uint8Array, maxBits: number): boolean {
  let used = 0, sum = 0;
  for (let i = 0; i < len.length; i++) if (len[i] > 0) { used++; if (len[i] > maxBits) return false; sum += 1 << (maxBits - len[i]); }
  if (used < 2) return false;
  return sum === (1 << maxBits);
}
const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Cost tables for profit-based match selection (fixed-Huffman bit costs).
const LEN_SYM = new Uint16Array(259);
const LEN_EBITS = new Uint8Array(259);
for (let l = 3; l <= 258; l++) { const [s, , b] = lenCode(l); LEN_SYM[l] = s; LEN_EBITS[l] = b; }
const DIST_SYM = new Uint16Array(32769);
const DIST_EBITS = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) { const [s, , b] = distCode(d); DIST_SYM[d] = s; DIST_EBITS[d] = b; }
// Average bits a literal costs under the dynamic Huffman code (tuned by sweep).
const LIT_COST = 6;
type CostModel = { litLen: Uint8Array; distLen: Uint8Array; litCost: number };
const matchProfit = (len: number, dist: number, m: CostModel | null): number => {
  if (m === null) return len * LIT_COST - (FIXED_LIT_LEN[LEN_SYM[len]] + LEN_EBITS[len] + 5 + DIST_EBITS[dist]);
  return len * m.litCost - (m.litLen[LEN_SYM[len]] + LEN_EBITS[len] + m.distLen[DIST_SYM[dist]] + DIST_EBITS[dist]);
};

// LZ77 token stream (greedy with lazy matching).
type Tokens = { count: number; sym: Uint16Array; lextra: Uint16Array; dsym: Uint8Array; dextra: Uint16Array; mlen: Uint16Array };
const MAX_CHAIN = 4096;
function parseLZ(data: Uint8Array, model: CostModel | null, maxChain: number = MAX_CHAIN, lazy: boolean = true): Tokens {
  const n = data.length;
  const sym = new Uint16Array(n + 1);
  const lextra = new Uint16Array(n + 1);
  const dsym = new Uint8Array(n + 1);
  const dextra = new Uint16Array(n + 1);
  const mlen = new Uint16Array(n + 1);
  let count = 0;
  if (n === 0) return { count, sym, lextra, dsym, dextra, mlen };
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (i: number): number => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
  const insert = (i: number): void => {
    if (i + 2 >= n) return;
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  };
  const matchLen = (cand: number, pos: number, maxLen: number): number => {
    let l = 0;
    while (l < maxLen && data[cand + l] === data[pos + l]) l++;
    return l;
  };
  const search = (pos: number): [number, number, number] => {
    const maxLen = Math.min(258, n - pos);
    if (maxLen < 3 || pos + 2 >= n) return [0, 0, 0];
    let bestLen = 0, bestDist = 0, bestProfit = 0;
    let cand = prev[pos];
    let chain = maxChain;
    const floor = pos - 32768;
    while (cand >= floor && cand >= 0 && chain-- > 0) {
      // A candidate shorter than bestLen-5 cannot win on profit: 5 literals
      // are worth more than any distance-code saving (at most ~25 bits).
      const need = bestLen > 5 ? bestLen - 5 : 0;
      if (need > 0 && (cand + need >= n || data[cand + need] !== data[pos + need])) { cand = prev[cand]; continue; }
      const l = matchLen(cand, pos, maxLen);
      if (l >= 3) {
        const p = matchProfit(l, pos - cand, model);
        if (p > bestProfit || (p === bestProfit && l > bestLen)) {
          bestLen = l; bestDist = pos - cand; bestProfit = p;
          if (l >= maxLen) break;
          // A good-enough match (32+) is worth taking near, not hunting
          // the whole chain for a longer far one.
          if (l >= 32) chain = Math.min(chain, maxChain >> 2);
        }
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist, bestProfit];
  };
  const emitLit = (pos: number): void => {
    sym[count] = data[pos]; lextra[count] = 0; dsym[count] = 0; dextra[count] = 0; mlen[count] = 1; count++;
  };
  const emitMatch = (len: number, dist: number): void => {
    const [ls, le, lb] = lenCode(len);
    const [ds, de, db] = distCode(dist);
    sym[count] = ls; lextra[count] = le; dsym[count] = ds; dextra[count] = de; mlen[count] = len;
    void lb; void db;
    count++;
  };
  insert(0);
  let pos = 0;
  while (pos < n) {
    if (pos + 2 >= n) { while (pos < n) { emitLit(pos); pos++; } break; }
    const [len, dist, profit] = search(pos);
    if (len >= 3 && profit > 0) {
      let take = true;
      const didLookahead = lazy && pos + 3 < n;
      if (didLookahead) {
        insert(pos + 1);
        const [, , profit2] = search(pos + 1);
        if (profit2 > profit) take = false;
      }
      if (!take) { emitLit(pos); pos++; continue; }
      emitMatch(len, dist);
      const end = pos + len;
      for (let k = pos + (didLookahead ? 2 : 1); k < end; k++) insert(k);
      pos = end;
      if (pos + 2 < n) insert(pos);
    } else {
      emitLit(pos);
      pos++;
      if (pos + 2 < n) insert(pos);
    }
  }
  return { count, sym, lextra, dsym, dextra, mlen };
}

// Encode one block of tokens [a, b) with dynamic or fixed Huffman, whichever
// is smaller. `last` sets BFINAL. Writes into w; returns bit count used.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function encodeBlock(tok: Tokens, a: number, b: number, last: boolean, w: BitWriter): void {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = a; i < b; i++) {
    litFreq[tok.sym[i]]++;
    if (tok.mlen[i] > 1) distFreq[tok.dsym[i]]++;
  }
  litFreq[256]++;
  // Dynamic lengths.
  let litLen = buildLengths(litFreq, 15);
  let distLen = buildLengths(distFreq, 15);
  // Ensure the distance table is usable: at least two codes.
  let dUsed = 0;
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) dUsed++;
  if (dUsed === 0) { distLen[0] = 1; distLen[1] = 1; }
  else if (dUsed === 1) {
    for (let i = 0; i < 30; i++) if (distLen[i] === 0) { distLen[i] = 1; break; }
  }
  const dynOk = validLengths(litLen, 15) && validLengths(distLen, 15);
  // Trim trailing zero lengths (HLIT >= 257, HDIST >= 1).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // Code-length-code sequence for the dynamic header.
  const seqLen = hlit + hdist;
  const seq = new Uint8Array(seqLen);
  for (let i = 0; i < hlit; i++) seq[i] = litLen[i];
  for (let i = 0; i < hdist; i++) seq[hlit + i] = distLen[i];
  // RLE the sequence into CL symbols.
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  const clExtraBits: number[] = [];
  let i = 0;
  while (i < seqLen) {
    const v = seq[i];
    let run = 1;
    while (i + run < seqLen && seq[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); clSyms.push(18); clExtra.push(take - 11); clExtraBits.push(7); run -= take; }
      if (run >= 3) { clSyms.push(17); clExtra.push(run - 3); clExtraBits.push(3); run = 0; }
      while (run > 0) { clSyms.push(0); clExtra.push(0); clExtraBits.push(0); run--; }
    } else {
      clSyms.push(v); clExtra.push(0); clExtraBits.push(0); run--;
      while (run >= 3) { const take = Math.min(run, 6); clSyms.push(16); clExtra.push(take - 3); clExtraBits.push(2); run -= take; }
      while (run > 0) { clSyms.push(v); clExtra.push(0); clExtraBits.push(0); run--; }
    }
    i += total;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Bit costs.
  const fixedBits = (() => {
    let bits = 3;
    for (let k = a; k < b; k++) {
      bits += FIXED_LIT_LEN[tok.sym[k]];
      if (tok.mlen[k] > 1) {
        const [, , lb] = lenCode(tok.mlen[k]);
        bits += lb + 5 + DIST_EXTRA[tok.dsym[k]];
      }
    }
    bits += 7; // EOB
    return bits;
  })();
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  const clCode = canonicalCodes(clLen);
  for (let k = 0; k < clSyms.length; k++) dynBits += clLen[clSyms[k]] + clExtraBits[k];
  if (dynOk) {
    for (let k = a; k < b; k++) {
      dynBits += litLen[tok.sym[k]];
      if (tok.mlen[k] > 1) {
        const [, , lb] = lenCode(tok.mlen[k]);
        dynBits += lb + distLen[tok.dsym[k]] + DIST_EXTRA[tok.dsym[k]];
      }
    }
    dynBits += litLen[256];
  }
  const useDyn = dynOk && dynBits < fixedBits;
  if (useDyn) {
    const litCode = canonicalCodes(litLen);
    const distCodeArr = canonicalCodes(distLen);
    w.write(last ? 1 : 0, 1);
    w.write(2, 2); // dynamic
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < clSyms.length; k++) {
      w.write(reverseBits(clCode[clSyms[k]], clLen[clSyms[k]]), clLen[clSyms[k]]);
      if (clExtraBits[k] > 0) w.write(clExtra[k], clExtraBits[k]);
    }
    for (let k = a; k < b; k++) {
      const s = tok.sym[k];
      w.write(reverseBits(litCode[s], litLen[s]), litLen[s]);
      if (tok.mlen[k] > 1) {
        const [, le, lb] = lenCode(tok.mlen[k]);
        if (lb > 0) w.write(le, lb);
        const ds = tok.dsym[k];
        w.write(reverseBits(distCodeArr[ds], distLen[ds]), distLen[ds]);
        const db = DIST_EXTRA[ds];
        if (db > 0) w.write(tok.dextra[k], db);
      }
    }
    w.write(reverseBits(litCode[256], litLen[256]), litLen[256]);
  } else {
    const litCode = canonicalCodes(FIXED_LIT_LEN);
    const distCodeArr = canonicalCodes(FIXED_DIST_LEN);
    w.write(last ? 1 : 0, 1);
    w.write(1, 2); // fixed
    for (let k = a; k < b; k++) {
      const s = tok.sym[k];
      w.write(reverseBits(litCode[s], FIXED_LIT_LEN[s]), FIXED_LIT_LEN[s]);
      if (tok.mlen[k] > 1) {
        const [, le, lb] = lenCode(tok.mlen[k]);
        if (lb > 0) w.write(le, lb);
        const ds = tok.dsym[k];
        w.write(reverseBits(distCodeArr[ds], 5), 5);
        const db = DIST_EXTRA[ds];
        if (db > 0) w.write(tok.dextra[k], db);
      }
    }
    w.write(reverseBits(litCode[256], 7), 7);
  }
}

// Full DEFLATE of raw bytes, split into blocks of at most BLOCK_IN input bytes.
// The match-profit model uses this image's own average literal cost: the
// order-0 entropy of its filtered bytes (cheap, one histogram pass).
const BLOCK_IN = 200000;
function myDeflate(raw: Uint8Array): Uint8Array {
  const hist = new Uint32Array(256);
  for (let i = 0; i < raw.length; i++) hist[raw[i]]++;
  let h0 = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i] > 0) { const p = hist[i] / raw.length; h0 -= p * Math.log2(p); }
  }
  const litCost = Math.min(8, Math.max(4, h0));
  const tok = parseLZ(raw, { litLen: FIXED_LIT_LEN, distLen: FIXED_DIST_LEN, litCost });
  const w = new BitWriter();
  // Block boundaries by input bytes consumed.
  let a = 0, consumed = 0;
  for (let k = 0; k < tok.count; k++) {
    consumed += tok.mlen[k];
    if (consumed >= BLOCK_IN && k + 1 < tok.count) {
      encodeBlock(tok, a, k + 1, false, w);
      a = k + 1;
      consumed = 0;
    }
  }
  encodeBlock(tok, a, tok.count, true, w);
  return w.finish();
}
function zlibStream(raw: Uint8Array): Uint8Array {
  const deflated = myDeflate(raw);
  const z9 = deflateSync(raw, { level: 9, memLevel: 9 });
  const mine = new Uint8Array(2 + deflated.length + 4);
  mine[0] = 0x78; mine[1] = 0x9c;
  mine.set(deflated, 2);
  new DataView(mine.buffer).setUint32(2 + deflated.length, adler32(raw));
  return mine.length <= z9.length ? mine : z9;
}

// ---------- Per-image pipeline ----------
const SCREEN = { level: 6, memLevel: 8 };
function encodeImage(rgba: Uint8Array): Uint8Array {
  const forms = formsOf(rgba);
  let best: { form: Form; raw: Uint8Array; bytes: number } | null = null;
  for (const form of forms) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const strategies: (number | 'minsum' | 'brute')[] = form.colourType === 3 ? [0, 'minsum'] : ['minsum', 'brute', 4, 0];
    for (const strat of strategies) {
      const raw = filtered(form.samples, W, H, form.bpp, strat);
      const bytes = deflateSync(raw, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    }
  }
  const { form, raw } = best as { form: Form; raw: Uint8Array; bytes: number };
  const idat = zlibStream(raw);
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba));
}
