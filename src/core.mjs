// Pure logic with no DOM or PDF library access, so it runs under node --test.

/** @typedef {{ id: string, src: string, index: number, rot: number }} PageRef */

export const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

export function normRot(deg) {
  return ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
}

// ---------- page list model ----------

export function rotatePages(pages, ids, delta) {
  const set = new Set(ids);
  return pages.map((p) => (set.has(p.id) ? { ...p, rot: normRot(p.rot + delta) } : p));
}

export function deletePages(pages, ids) {
  const set = new Set(ids);
  return pages.filter((p) => !set.has(p.id));
}

/** Each selected page gets a copy right after it. Returns the new list and the new ids. */
export function duplicatePages(pages, ids, makeId) {
  const set = new Set(ids);
  const out = [];
  const added = [];
  for (const p of pages) {
    out.push(p);
    if (set.has(p.id)) {
      const copy = { ...p, id: makeId() };
      out.push(copy);
      added.push(copy.id);
    }
  }
  return { pages: out, added };
}

/**
 * Moves the pages in `ids` (kept in their current order) so they sit at
 * `insertAt`, an index into the original list (0 = front, length = end).
 */
export function movePages(pages, ids, insertAt) {
  const set = new Set(ids);
  const moving = pages.filter((p) => set.has(p.id));
  if (!moving.length) return pages;
  let at = Math.max(0, Math.min(insertAt, pages.length));
  const before = pages.slice(0, at).filter((p) => set.has(p.id)).length;
  const rest = pages.filter((p) => !set.has(p.id));
  at -= before;
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

export function rangeIds(pages, fromId, toId) {
  const a = pages.findIndex((p) => p.id === fromId);
  const b = pages.findIndex((p) => p.id === toId);
  if (a < 0 || b < 0) return b < 0 ? [] : [toId];
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return pages.slice(lo, hi + 1).map((p) => p.id);
}

/** Undo stack of snapshots. */
export function createHistory(limit = 40) {
  const stack = [];
  return {
    push(state) {
      stack.push(state);
      if (stack.length > limit) stack.shift();
    },
    pop() {
      return stack.pop();
    },
    get size() {
      return stack.length;
    },
    clear() {
      stack.length = 0;
    },
  };
}

// ---------- ranges and splitting ----------

/**
 * Parses "1-3, 5, 8-10" (1-based) into groups of 0-based indices.
 * "7-" runs to the last page and "-3" starts at page 1. Descending ranges
 * such as "5-3" keep their order.
 */
export function parseRanges(text, count) {
  const parts = String(text)
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return { error: "Enter pages, like 1-3, 5" };
  const groups = [];
  for (const part of parts) {
    const m = /^(\d+)?\s*(?:[-\u2013]\s*(\d+)?)?$/.exec(part);
    if (!m || (m[1] === undefined && m[2] === undefined)) return { error: `"${part}" is not a page or range` };
    const isRange = /[-\u2013]/.test(part);
    const a = m[1] === undefined ? 1 : Number(m[1]);
    const b = isRange ? (m[2] === undefined ? count : Number(m[2])) : a;
    for (const n of [a, b]) {
      if (n < 1 || n > count) return { error: `Page ${n} is out of range (1-${count})` };
    }
    const group = [];
    const step = a <= b ? 1 : -1;
    for (let n = a; n !== b + step; n += step) group.push(n - 1);
    groups.push(group);
  }
  return { groups };
}

export function chunk(count, size) {
  const n = Math.max(1, Math.floor(size));
  const groups = [];
  for (let i = 0; i < count; i += n) {
    groups.push(Array.from({ length: Math.min(n, count - i) }, (_, k) => i + k));
  }
  return groups;
}

/** "1-3" style label for a group of 0-based indices. */
export function groupLabel(group) {
  if (group.length === 1) return String(group[0] + 1);
  const contiguous = group.every((v, i) => i === 0 || v === group[i - 1] + 1);
  return contiguous ? `${group[0] + 1}-${group[group.length - 1] + 1}` : `${group[0] + 1}-etc`;
}

// ---------- page numbers ----------

export const NUMBER_FORMATS = {
  n: (n) => `${n}`,
  nOfN: (n, t) => `${n} of ${t}`,
  pageN: (n) => `Page ${n}`,
  pageNOfN: (n, t) => `Page ${n} of ${t}`,
};

/** One label per page, or null where no number is drawn. */
export function pageNumberLabels(count, { start = 1, format = "n", skipFirst = false } = {}) {
  const fmt = NUMBER_FORMATS[format] || NUMBER_FORMATS.n;
  const first = skipFirst ? 1 : 0;
  const total = start + Math.max(0, count - first) - 1;
  return Array.from({ length: count }, (_, i) => (i < first ? null : fmt(start + i - first, total)));
}

/**
 * Text origin in visual coordinates (origin bottom-left of the page as seen).
 * `pos` is "top-left" ... "bottom-right".
 */
export function anchorPosition(pos, vw, vh, textW, size, margin) {
  const [v, h] = String(pos).split("-");
  const x = h === "left" ? margin : h === "right" ? vw - margin - textW : (vw - textW) / 2;
  const y = v === "top" ? vh - margin - size * 0.75 : margin;
  return { x, y };
}

// ---------- coordinates ----------

/** Size of the page as displayed, given its crop box and /Rotate. */
export function visualSize(rot, box) {
  const r = normRot(rot);
  return r === 90 || r === 270 ? { w: box.height, h: box.width } : { w: box.width, h: box.height };
}

/**
 * Maps a point in visual space (as displayed, origin bottom-left) to PDF user
 * space for a page with the given /Rotate and crop box. Content drawn at the
 * result with rotation `rot` degrees appears upright.
 */
export function visualToPage(rot, box, vx, vy) {
  const W = box.width;
  const H = box.height;
  let x;
  let y;
  switch (normRot(rot)) {
    case 90:
      x = W - vy;
      y = vx;
      break;
    case 180:
      x = W - vx;
      y = H - vy;
      break;
    case 270:
      x = vy;
      y = H - vx;
      break;
    default:
      x = vx;
      y = vy;
  }
  return { x: x + (box.x || 0), y: y + (box.y || 0) };
}

/** Origin for text of width w and height h centered on (cx, cy) and rotated by deg. */
export function centeredOrigin(cx, cy, w, h, deg) {
  const t = (deg * Math.PI) / 180;
  const dx = w / 2;
  const dy = h / 2;
  return {
    x: cx - (dx * Math.cos(t) - dy * Math.sin(t)),
    y: cy - (dx * Math.sin(t) + dy * Math.cos(t)),
  };
}

/**
 * Converts an overlay placed in a preview (fractions of the visual page,
 * origin top-left) to a visual-space rectangle with a bottom-left origin.
 */
export function overlayRect(o, vw, vh) {
  const w = o.w * vw;
  const h = o.h * vh;
  return { x: o.x * vw, y: vh - o.y * vh - h, w, h };
}

// ---------- images to PDF ----------

/**
 * Page size and image placement in points. Image pixels map to points at
 * 96 dpi, and a "fit" page is capped at 842 pt on its long side.
 */
export function fitImage(imgW, imgH, { size = "fit", orientation = "auto", margin = 0 } = {}) {
  const m = Math.max(0, margin);
  if (size === "fit") {
    let w = imgW * 0.75;
    let h = imgH * 0.75;
    const k = Math.min(1, 842 / Math.max(w, h));
    w *= k;
    h *= k;
    return { pageW: w + 2 * m, pageH: h + 2 * m, x: m, y: m, w, h };
  }
  let [pw, ph] = PAGE_SIZES[size] || PAGE_SIZES.a4;
  const landscape = orientation === "landscape" || (orientation === "auto" && imgW > imgH);
  if (landscape) [pw, ph] = [ph, pw];
  const aw = Math.max(1, pw - 2 * m);
  const ah = Math.max(1, ph - 2 * m);
  const k = Math.min(aw / imgW, ah / imgH);
  const w = imgW * k;
  const h = imgH * k;
  return { pageW: pw, pageH: ph, x: (pw - w) / 2, y: (ph - h) / 2, w, h };
}

/** EXIF orientation (1-8) of a JPEG, or 1 when absent. */
export function jpegOrientation(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) return 1;
    const marker = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) {
      const t = i + 10;
      const le = b[t] === 0x49;
      const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
      const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24 : b[o] * 2 ** 24 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]));
      const ifd = t + u32(t + 4);
      const n = u16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 10 > b.length) return 1;
        if (u16(e) === 0x0112) return u16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) return 1;
    i += 2 + len;
  }
  return 1;
}

export function sniffType(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "pdf";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  return "other";
}

// ---------- misc ----------

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function baseName(name) {
  const stem = String(name || "document").replace(/\.[^.\/\\]+$/, "");
  return stem.replace(/[\\/:*?"<>|]+/g, "-").trim() || "document";
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  const v = m ? parseInt(m[1], 16) : 0;
  return { r: ((v >> 16) & 255) / 255, g: ((v >> 8) & 255) / 255, b: (v & 255) / 255 };
}

export function shortLabel(name, max = 14) {
  const stem = String(name || "").replace(/\.[^.\/\\]+$/, "") || String(name || "");
  return stem.length <= max ? stem : `${stem.slice(0, max - 1)}…`;
}

/** A simple dirty flag. It stays set until `clear` is called, including across undo. */
export function createDirty() {
  let dirty = false;
  return {
    mark() {
      dirty = true;
    },
    clear() {
      dirty = false;
    },
    get value() {
      return dirty;
    },
  };
}

export function hasPendingOverlays(overlays, type) {
  const lists = overlays instanceof Map ? [...overlays.values()] : Object.values(overlays || {});
  return lists.some((items) =>
    (items || []).some((o) => {
      if (type && o.type !== type) return false;
      return o.type === "text" ? Boolean(String(o.text || "").trim()) : true;
    }),
  );
}

export function overlaysOfType(overlays, type) {
  const src = overlays instanceof Map ? overlays : new Map(Object.entries(overlays || {}));
  const out = new Map();
  for (const [id, items] of src) {
    const kept = (items || []).filter((o) => o.type === type);
    if (kept.length) out.set(id, kept);
  }
  return out;
}

export function clearOverlaysOfType(overlays, type) {
  const src = overlays instanceof Map ? overlays : new Map(Object.entries(overlays || {}));
  const out = new Map();
  for (const [id, items] of src) {
    const kept = (items || []).filter((o) => o.type !== type);
    if (kept.length) out.set(id, kept);
  }
  return out;
}

export function hasPendingForms(values) {
  return Object.values(values || {}).some((v) => v && typeof v === "object" && Object.keys(v).length > 0);
}

/**
 * Page ids matching a range string such as "1-3, 5, 8-10".
 * With `src`, numbers are 1-based original page numbers in that file.
 * Without it, they are 1-based positions in the current grid.
 * `count` is the upper bound passed to parseRanges.
 */
export function idsFromRanges(pages, text, { src = null, count = null } = {}) {
  const pool = src ? pages.filter((p) => p.src === src) : pages;
  const n = count ?? (src ? Math.max(0, ...pool.map((p) => p.index + 1)) : pages.length);
  if (!n) return { error: "No pages to select" };
  const parsed = parseRanges(text, n);
  if (parsed.error) return parsed;
  const want = new Set(parsed.groups.flat());
  const ids = src ? pool.filter((p) => want.has(p.index)).map((p) => p.id) : [...want].filter((i) => pages[i]).map((i) => pages[i].id);
  if (!ids.length) return { error: "None of those pages are in the grid" };
  return { ids };
}


// ---------- text boxes ----------

export const TEXT_LEADING = 1.2;

export const TEXT_FONTS = {
  helvetica: { id: "helvetica", label: "Helvetica", kind: "standard", bold: true, italic: true },
  times: { id: "times", label: "Times", kind: "standard", bold: true, italic: true },
  courier: { id: "courier", label: "Courier", kind: "standard", bold: true, italic: true },
  dejavu: {
    id: "dejavu",
    label: "DejaVu Sans",
    kind: "embedded",
    bold: true,
    italic: false,
    files: { regular: "DejaVuSans.ttf", bold: "DejaVuSans-Bold.ttf" },
  },
};

export function standardFontName(font, bold, italic) {
  const b = Boolean(bold);
  const i = Boolean(italic);
  if (font === "times") return i && b ? "TimesRomanBoldItalic" : b ? "TimesRomanBold" : i ? "TimesRomanItalic" : "TimesRoman";
  if (font === "courier") return i && b ? "CourierBoldOblique" : b ? "CourierBold" : i ? "CourierOblique" : "Courier";
  return i && b ? "HelveticaBoldOblique" : b ? "HelveticaBold" : i ? "HelveticaOblique" : "Helvetica";
}

export function embeddedFontFile(font, bold) {
  const spec = TEXT_FONTS[font];
  if (!spec || spec.kind !== "embedded") return null;
  return bold && spec.bold ? spec.files.bold : spec.files.regular;
}

export function cssFontFamily(font) {
  if (font === "times") return 'Times, "Times New Roman", serif';
  if (font === "courier") return 'Courier, "Courier New", monospace';
  if (font === "dejavu") return '"DejaVu Sans", sans-serif';
  return "Helvetica, Arial, sans-serif";
}

/**
 * Wraps text into lines that fit in maxWidth. measure(str) returns the width
 * of str in the same units as maxWidth. Newlines always break. A word longer
 * than maxWidth is split.
 */
export function wrapLines(text, maxWidth, measure) {
  const width = Math.max(0, Number(maxWidth) || 0);
  const fit = typeof measure === "function" ? measure : (s) => [...String(s)].length;
  const hardWrap = (word) => {
    const chars = [...word];
    const parts = [];
    let cur = "";
    for (const ch of chars) {
      const next = cur + ch;
      if (cur && fit(next) > width) {
        parts.push(cur);
        cur = ch;
      } else cur = next;
    }
    if (cur) parts.push(cur);
    return parts.length ? parts : [""];
  };

  const lines = [];
  for (const para of String(text ?? "").split(/\r?\n/)) {
    if (para === "") {
      lines.push("");
      continue;
    }
    const tokens = para.split(/(\s+)/);
    let cur = "";
    for (const tok of tokens) {
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        if (cur) cur += tok;
        continue;
      }
      const trial = cur + tok;
      if (cur && fit(trial) > width) {
        lines.push(cur.replace(/[ \t]+$/g, ""));
        cur = "";
      }
      if (!cur && fit(tok) > width) {
        const parts = hardWrap(tok);
        const last = parts.pop();
        lines.push(...parts);
        cur = last;
      } else cur = cur ? cur + tok : tok;
    }
    lines.push(cur.replace(/[ \t]+$/g, ""));
  }
  if (!lines.length) lines.push("");
  return lines;
}

export function textBoxHeight(lineCount, size, leading = TEXT_LEADING, pad = 0) {
  return Math.max(1, lineCount) * size * leading + 2 * pad;
}

/**
 * Positions in visual space (origin at the bottom-left of the visible page).
 * Overlay x,y,w are fractions of visual width/height; y is the top of the box.
 * widths[i] is the measured width of lines[i] in the same units as vw.
 */
export function layoutTextBox({ lines, widths, x, y, w, size, align = "left", leading = TEXT_LEADING, vw, vh, pad = 0 }) {
  const boxW = w * vw;
  const boxX = x * vw;
  const lead = size * leading;
  const n = Math.max(1, (lines || []).length);
  const boxH = n * lead + 2 * pad;
  const top = vh - y * vh;
  const positioned = (lines || []).map((text, i) => {
    const lw = widths[i] ?? 0;
    let lx = boxX + pad;
    if (align === "center") lx = boxX + pad + (boxW - 2 * pad - lw) / 2;
    else if (align === "right") lx = boxX + boxW - pad - lw;
    return { text, x: lx, y: top - pad - size - i * lead, w: lw };
  });
  return { lines: positioned, box: { x: boxX, y: top - boxH, w: boxW, h: boxH } };
}

// ---------- print ----------

/** iPhone and iPad, including iPadOS that reports itself as a Mac. */
export function isIOS(ua = "", platform = "", touchPoints = 0) {
  return /iPad|iPhone|iPod/.test(ua) || (platform === "MacIntel" && touchPoints > 1);
}

// ---------- compress ----------

export const COMPRESS_PRESETS = {
  small: { maxPx: 1200, quality: 0.5 },
  balanced: { maxPx: 1800, quality: 0.68 },
  high: { maxPx: 2600, quality: 0.82 },
};

/** Scales w x h down so the long side is at most maxPx. Never scales up. */
export function fitPixels(w, h, maxPx) {
  const long = Math.max(w, h);
  if (!(long > maxPx)) return { w, h, scaled: false };
  const k = maxPx / long;
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)), scaled: true };
}

export function sizeChange(before, after) {
  const pct = before > 0 ? Math.round((1 - after / before) * 100) : 0;
  return `${formatBytes(before)} → ${formatBytes(after)}${pct > 0 ? ` (−${pct}%)` : ""}`;
}

// ---------- annotations ----------

export const ANN_KINDS = ["highlight", "pen", "rect", "ellipse", "line", "arrow", "note"];

/** Drops points closer than minDist to the previous kept point. Keeps the last point. */
export function thinPoints(points, minDist) {
  if (points.length <= 2) return points.slice();
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = out[out.length - 1];
    if (Math.hypot(points[i][0] - px, points[i][1] - py) >= minDist) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * Builds an annotation box from page-fraction points (top-left origin).
 * Points are stored relative to the box (0..1) so moving changes only x and y.
 * The box is at least `min` wide and tall, centered on the points.
 */
export function annBox(points, min = 0.02) {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  let x0 = Math.min(...xs);
  let x1 = Math.max(...xs);
  let y0 = Math.min(...ys);
  let y1 = Math.max(...ys);
  if (x1 - x0 < min) {
    const c = (x0 + x1) / 2;
    x0 = c - min / 2;
    x1 = c + min / 2;
  }
  if (y1 - y0 < min) {
    const c = (y0 + y1) / 2;
    y0 = c - min / 2;
    y1 = c + min / 2;
  }
  const w = x1 - x0;
  const h = y1 - y0;
  return { x: x0, y: y0, w, h, pts: points.map(([px, py]) => [(px - x0) / w, (py - y0) / h]) };
}

/** Absolute page-fraction points of an annotation. */
export function annPoints(it) {
  return (it.pts || []).map(([u, v]) => [it.x + u * it.w, it.y + v * it.h]);
}

/**
 * Turns a drag into an annotation, or null when the drag is too small.
 * `points` are page fractions. `aspect` is page width / height, used to
 * measure lengths evenly.
 */
export function annFromDrag(kind, points, aspect = 1) {
  if (!points.length) return null;
  const a = points[0];
  const b = points[points.length - 1];
  const len = Math.hypot((b[0] - a[0]) * aspect, b[1] - a[1]);
  if (kind === "pen") {
    if (points.length < 2) return null;
    return { kind, ...annBox(thinPoints(points, 0.002)) };
  }
  if (len < 0.01) return null;
  if (kind === "line" || kind === "arrow") return { kind, ...annBox([a, b]) };
  const x = Math.min(a[0], b[0]);
  const y = Math.min(a[1], b[1]);
  return { kind, x, y, w: Math.max(0.01, Math.abs(b[0] - a[0])), h: Math.max(0.01, Math.abs(b[1] - a[1])) };
}

/** The two barb end points of an arrow head at (x2, y2), in the same units as the input. */
export function arrowHead(x1, y1, x2, y2, len, spread = 28) {
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const s = (spread * Math.PI) / 180;
  return [
    [x2 - len * Math.cos(ang - s), y2 - len * Math.sin(ang - s)],
    [x2 - len * Math.cos(ang + s), y2 - len * Math.sin(ang + s)],
  ];
}

/** Points around an ellipse inscribed in a box. */
export function ellipsePoints(x, y, w, h, n = 72) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  return Array.from({ length: n }, (_, i) => {
    const t = (i / n) * Math.PI * 2;
    return [cx + (w / 2) * Math.cos(t), cy + (h / 2) * Math.sin(t)];
  });
}

/**
 * Paths to draw for an annotation, in a top-left-origin space of size vw x vh.
 * Each path is { pts, closed, fill, stroke }.
 */
export function annPaths(it, vw, vh) {
  const bx = it.x * vw;
  const by = it.y * vh;
  const bw = it.w * vw;
  const bh = it.h * vh;
  const rect = [[bx, by], [bx + bw, by], [bx + bw, by + bh], [bx, by + bh]];
  const abs = () => annPoints(it).map(([px, py]) => [px * vw, py * vh]);
  switch (it.kind) {
    case "highlight":
    case "note":
      return [{ pts: rect, closed: true, fill: true, stroke: it.kind === "note" }];
    case "rect":
      return [{ pts: rect, closed: true, fill: false, stroke: true }];
    case "ellipse":
      return [{ pts: ellipsePoints(bx, by, bw, bh), closed: true, fill: false, stroke: true }];
    case "line":
    case "pen":
      return [{ pts: abs(), closed: false, fill: false, stroke: true }];
    case "arrow": {
      const [[x1, y1], [x2, y2]] = abs();
      const head = arrowHead(x1, y1, x2, y2, Math.max(8, (it.width || 2) * 4));
      return [
        { pts: [[x1, y1], [x2, y2]], closed: false, fill: false, stroke: true },
        { pts: [head[0], [x2, y2], head[1]], closed: false, fill: false, stroke: true },
      ];
    }
    default:
      return [];
  }
}

// ---------- redact ----------

/**
 * Quads in PDF user space covering each case-insensitive match of `query`
 * inside a pdf.js text item. Character positions are estimated from the
 * item width, so a box can be slightly wider than the match.
 */
export function textMatchQuads(item, query) {
  const q = String(query || "").toLowerCase();
  const str = String(item.str || "");
  if (!q || !str) return [];
  const [a, b, c, d, e, f] = item.transform;
  const len = Math.hypot(a, b) || 1;
  const ux = a / len;
  const uy = b / len;
  const size = Math.hypot(c, d) || item.height || len;
  const nx = -uy;
  const ny = ux;
  const lower = str.toLowerCase();
  const out = [];
  for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
    const s0 = (item.width * i) / str.length;
    const s1 = (item.width * (i + q.length)) / str.length;
    const pad = size * 0.05;
    const lo = -0.25 * size;
    const hi = 0.95 * size;
    const at = (s, t) => [e + ux * s + nx * t, f + uy * s + ny * t];
    out.push([at(s0 - pad, lo), at(s1 + pad, lo), at(s1 + pad, hi), at(s0 - pad, hi)]);
  }
  return out;
}

/** Bounding box of points as page fractions, clamped to the page. */
export function fractionBox(points, vw, vh) {
  const xs = points.map((p) => p[0] / vw);
  const ys = points.map((p) => p[1] / vh);
  const x = Math.max(0, Math.min(...xs));
  const y = Math.max(0, Math.min(...ys));
  return { x, y, w: Math.min(1, Math.max(...xs)) - x, h: Math.min(1, Math.max(...ys)) - y };
}

// ---------- crop and resize ----------

/** A rectangle given as visual page fractions (top-left origin) in PDF user space. */
export function visualRectToBox(rot, box, f) {
  const { w: vw, h: vh } = visualSize(rot, box);
  const p0 = visualToPage(rot, box, f.x * vw, vh - (f.y + f.h) * vh);
  const p1 = visualToPage(rot, box, (f.x + f.w) * vw, vh - f.y * vh);
  const x = Math.min(p0.x, p1.x);
  const y = Math.min(p0.y, p1.y);
  return { x, y, width: Math.abs(p1.x - p0.x), height: Math.abs(p1.y - p0.y) };
}

export const PAGE_PRESETS = {
  letter: [612, 792],
  a4: [595.28, 841.89],
  legal: [612, 1008],
};

/**
 * Visual target size in points. Presets follow the page's orientation.
 * Custom sizes are inches and are used as given.
 */
export function targetSize(preset, vw, vh, custom = {}) {
  if (preset === "custom") {
    const w = Number(custom.w) * 72;
    const h = Number(custom.h) * 72;
    if (!(w >= 72 && h >= 72 && w <= 14400 && h <= 14400)) return null;
    return { w, h };
  }
  const [pw, ph] = PAGE_PRESETS[preset] || PAGE_PRESETS.letter;
  return vw > vh ? { w: ph, h: pw } : { w: pw, h: ph };
}

/**
 * How to move a page's content onto a new page of visual size W x H.
 * Returns the new unrotated media size and the matrix [s, 0, 0, s, tx, ty].
 * "fit" scales the crop box to fit and centers it. "center" keeps the scale.
 */
export function resizePlan(rot, box, W, H, mode = "fit") {
  const r = normRot(rot);
  const mw = r === 90 || r === 270 ? H : W;
  const mh = r === 90 || r === 270 ? W : H;
  const s = mode === "fit" ? Math.min(mw / box.width, mh / box.height) : 1;
  const tx = (mw - box.width * s) / 2 - box.x * s;
  const ty = (mh - box.height * s) / 2 - box.y * s;
  return { mw, mh, s, tx, ty };
}

// ---------- flatten ----------

/**
 * The matrix that paints an appearance stream into an annotation's Rect,
 * following PDF 32000-1 section 12.5.5. The form's own Matrix is applied by Do.
 */
export function apMatrix(bbox, matrix, rect) {
  const [a, b, c, d, e, f] = matrix || [1, 0, 0, 1, 0, 0];
  const corners = [
    [bbox[0], bbox[1]],
    [bbox[2], bbox[1]],
    [bbox[2], bbox[3]],
    [bbox[0], bbox[3]],
  ].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
  const bx0 = Math.min(...corners.map((p) => p[0]));
  const by0 = Math.min(...corners.map((p) => p[1]));
  const bx1 = Math.max(...corners.map((p) => p[0]));
  const by1 = Math.max(...corners.map((p) => p[1]));
  const rx0 = Math.min(rect[0], rect[2]);
  const ry0 = Math.min(rect[1], rect[3]);
  const rx1 = Math.max(rect[0], rect[2]);
  const ry1 = Math.max(rect[1], rect[3]);
  const sx = bx1 > bx0 ? (rx1 - rx0) / (bx1 - bx0) : 1;
  const sy = by1 > by0 ? (ry1 - ry0) / (by1 - by0) : 1;
  return [sx, 0, 0, sy, rx0 - bx0 * sx, ry0 - by0 * sy];
}

// ---------- tool menu ----------

/** Tools shown as tabs. Every other tool, including new ones, goes in the More menu. */
export const MAIN_TOOLS = ["organize", "split", "text", "annotate", "sign", "compress"];

export function isMenuTool(tool) {
  return !MAIN_TOOLS.includes(tool);
}

// ---------- headers, footers and unicode ----------

const WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";

/** True when the standard PDF fonts cannot draw every character of `text`. */
export function needsUnicode(text) {
  for (const ch of String(text || "")) {
    const c = ch.codePointAt(0);
    if (c === 10 || c === 13 || c === 9 || (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WIN_ANSI_EXTRA.includes(ch)) continue;
    return true;
  }
  return false;
}

export const HF_TOKENS = ["page", "total", "date", "file"];

/** Replaces {page}, {total}, {date} and {file}. Other braces stay as typed. */
export function expandTokens(template, values) {
  return String(template || "").replace(/\{(page|total|date|file)\}/gi, (_, k) => String(values[k.toLowerCase()] ?? ""));
}

/** The non-empty header and footer slots as { pos, template }, in drawing order. */
export function hfSlots({ header = {}, footer = {} } = {}) {
  const out = [];
  for (const [row, vals] of [["top", header], ["bottom", footer]]) {
    for (const col of ["left", "center", "right"]) {
      const template = String(vals[col] || "").trim();
      if (template) out.push({ pos: `${row}-${col}`, template });
    }
  }
  return out;
}

// ---------- document info and bookmarks ----------

/** Clamps outline levels so the first item is top level and none jumps more than one level deeper. */
export function clampOutlineLevels(items) {
  let prev = -1;
  return items.map((it) => {
    const level = Math.max(0, Math.min(prev + 1, Math.min(4, Math.floor(it.level) || 0)));
    prev = level;
    return { ...it, level };
  });
}

/**
 * Outline items for an export of `pages`. `outline` entries hold { id, title, pageId, level };
 * entries whose page is not in the export are dropped, and the rest get a 0-based `page`.
 */
export function outlineForPages(outline, pages) {
  const at = new Map(pages.map((p, i) => [p.id, i]));
  return outline
    .filter((o) => String(o.title || "").trim() && at.has(o.pageId))
    .map((o) => ({ title: String(o.title).trim(), page: at.get(o.pageId), level: o.level || 0 }));
}
