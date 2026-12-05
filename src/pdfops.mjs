// PDF building on top of pdf-lib. The pdf-lib module is passed in as `L`, so
// the same code runs in the browser and under node --test.
import { unzlibSync } from "../vendor/fflate/fflate.mjs";
import {
  anchorPosition,
  annPaths,
  apMatrix,
  centeredOrigin,
  embeddedFontFile,
  fitImage,
  hexToRgb,
  layoutTextBox,
  normRot,
  overlayRect,
  pageNumberLabels,
  resizePlan,
  standardFontName,
  TEXT_FONTS,
  textBoxHeight,
  visualSize,
  visualRectToBox,
  visualToPage,
  wrapLines,
  expandTokens,
  hfSlots,
  clampOutlineLevels,
  needsUnicode,
} from "./core.mjs";

export function isEncryptedError(err) {
  return /encrypt/i.test(String(err && err.message));
}

export async function loadDoc(L, bytes) {
  return L.PDFDocument.load(bytes, { updateMetadata: false });
}

/** Lists form fields as plain objects for the UI. */
export function listFields(L, doc) {
  let fields;
  try {
    fields = doc.getForm().getFields();
  } catch {
    return [];
  }
  const out = [];
  for (const f of fields) {
    const name = f.getName();
    try {
      if (f instanceof L.PDFTextField) out.push({ name, type: "text", value: f.getText() || "", multiline: f.isMultiline() });
      else if (f instanceof L.PDFCheckBox) out.push({ name, type: "checkbox", value: f.isChecked() });
      else if (f instanceof L.PDFDropdown) out.push({ name, type: "dropdown", value: f.getSelected()[0] || "", options: f.getOptions() });
      else if (f instanceof L.PDFOptionList) out.push({ name, type: "dropdown", value: f.getSelected()[0] || "", options: f.getOptions() });
      else if (f instanceof L.PDFRadioGroup) out.push({ name, type: "radio", value: f.getSelected() || "", options: f.getOptions() });
    } catch {
      // Skip fields pdf-lib cannot read.
    }
  }
  return out;
}

/** Fills fields by name. Returns the names that could not be set. */
export function fillForm(L, doc, values, flatten) {
  const form = doc.getForm();
  const failed = [];
  for (const [name, v] of Object.entries(values || {})) {
    try {
      const f = form.getField(name);
      if (f instanceof L.PDFTextField) f.setText(String(v ?? ""));
      else if (f instanceof L.PDFCheckBox) (v ? f.check() : f.uncheck());
      else if (f instanceof L.PDFDropdown || f instanceof L.PDFOptionList || f instanceof L.PDFRadioGroup) (v ? f.select(String(v)) : f.clear());
    } catch {
      failed.push(name);
    }
  }
  try {
    if (flatten) form.flatten();
    else form.updateFieldAppearances();
  } catch {
    // Fields with broken appearance data keep their old look.
  }
  return failed;
}

// copyPages brings widgets along but not the document's /AcroForm, so the
// root fields are re-registered to keep the form fillable.
function relinkFields(L, out, sources) {
  const { PDFName, PDFDict, PDFRef } = L;
  const roots = new Set();
  for (const page of out.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (const ref of annots.asArray()) {
      if (!(ref instanceof PDFRef)) continue;
      let cur = ref;
      let dict = out.context.lookup(ref);
      if (!(dict instanceof PDFDict) || dict.get(PDFName.of("Subtype")) !== PDFName.of("Widget")) continue;
      for (let guard = 0; guard < 32; guard++) {
        const parent = dict.get(PDFName.of("Parent"));
        if (!(parent instanceof PDFRef)) break;
        cur = parent;
        dict = out.context.lookup(parent);
      }
      roots.add(cur);
    }
  }
  if (!roots.size) return;
  const acro = out.catalog.getOrCreateAcroForm();
  for (const r of roots) acro.addField(r);
  for (const src of sources) {
    const from = src.catalog.getAcroForm();
    if (!from) continue;
    const da = from.dict.get(PDFName.of("DA"));
    if (da) acro.dict.set(PDFName.of("DA"), da);
    const dr = from.dict.get(PDFName.of("DR"));
    if (dr && L.PDFObjectCopier) acro.dict.set(PDFName.of("DR"), L.PDFObjectCopier.for(src.context, out.context).copy(dr));
    break;
  }
}

/**
 * Builds a new document from page refs ({ src, index, rot }).
 * `getBytes(src)` returns the source file bytes.
 */
export async function assemble(L, getBytes, pages, { forms = {}, flatten = false } = {}) {
  const out = await L.PDFDocument.create();
  const docs = new Map();
  const order = new Map();
  pages.forEach((p, i) => {
    if (!order.has(p.src)) order.set(p.src, []);
    order.get(p.src).push(i);
  });
  for (const src of order.keys()) {
    const doc = await loadDoc(L, await getBytes(src));
    if (forms[src] || flatten) fillForm(L, doc, forms[src], flatten);
    docs.set(src, doc);
  }
  const copied = new Array(pages.length);
  for (const [src, idxs] of order) {
    const got = await out.copyPages(docs.get(src), idxs.map((i) => pages[i].index));
    idxs.forEach((i, k) => (copied[i] = got[k]));
  }
  copied.forEach((pg, i) => {
    out.addPage(pg);
    pg.setRotation(L.degrees(normRot(pg.getRotation().angle + (pages[i].rot || 0))));
  });
  if (!flatten) relinkFields(L, out, [...docs.values()]);
  return out;
}

function safeText(font, s) {
  try {
    font.encodeText(s);
    return s;
  } catch {
    return [...s]
      .map((ch) => {
        try {
          font.encodeText(ch);
          return ch;
        } catch {
          return "?";
        }
      })
      .join("");
  }
}

function pageFrame(page) {
  const box = page.getCropBox();
  const rot = normRot(page.getRotation().angle);
  return { box, rot, ...visualSize(rot, box) };
}

function drawVisualText(L, page, text, { font, size, color, opacity = 1, x, y, angle = 0 }) {
  const { box, rot } = pageFrame(page);
  const p = visualToPage(rot, box, x, y);
  page.drawText(text, { x: p.x, y: p.y, size, font, color, opacity, rotate: L.degrees(rot + angle) });
}

/**
 * Returns an async fontFor({ font, bold, italic }) that embeds each font once.
 * Pass `{ fontkit, fontFiles }` for embedded fonts such as DejaVu Sans.
 */
function fontCache(L, doc, { fontkit, fontFiles = {} } = {}) {
  const standard = {};
  const embedded = new Map();
  let registered = false;
  return async function fontFor(it) {
    const id = it.font && TEXT_FONTS[it.font] ? it.font : "helvetica";
    const spec = TEXT_FONTS[id];
    const bold = Boolean(it.bold && spec.bold);
    const italic = Boolean(it.italic && spec.italic);
    if (spec.kind === "embedded") {
      const file = embeddedFontFile(id, bold);
      if (embedded.has(file)) return embedded.get(file);
      const bytes = fontFiles[file];
      if (!bytes) throw new Error("Missing font " + file);
      if (!registered) {
        if (!fontkit) throw new Error("fontkit is required for this font");
        doc.registerFontkit(fontkit);
        registered = true;
      }
      const font = await doc.embedFont(bytes, { subset: true });
      embedded.set(file, font);
      return font;
    }
    const name = standardFontName(id, bold, italic);
    if (!standard[name]) standard[name] = await doc.embedFont(L.StandardFonts[name]);
    return standard[name];
  };
}

export async function stampNumbers(L, doc, { pos = "bottom-center", start = 1, format = "n", skipFirst = false, size = 11, color = "#333333", margin = 28, font: fontId = "helvetica", ...fonts } = {}) {
  const font = await fontCache(L, doc, fonts)({ font: fontId });
  const pages = doc.getPages();
  const labels = pageNumberLabels(pages.length, { start, format, skipFirst });
  const c = hexToRgb(color);
  pages.forEach((page, i) => {
    if (!labels[i]) return;
    const { w, h } = pageFrame(page);
    const tw = font.widthOfTextAtSize(labels[i], size);
    const at = anchorPosition(pos, w, h, tw, size, margin);
    drawVisualText(L, page, labels[i], { font, size, color: L.rgb(c.r, c.g, c.b), ...at });
  });
}

/** `only` is a list of 0-based page indices, or null for every page. */
export async function stampWatermark(L, doc, { text = "DRAFT", size = 60, opacity = 0.2, angle = 45, color = "#c45d3e", only = null, font: fontId = "helvetica", ...fonts } = {}) {
  const font = await fontCache(L, doc, fonts)({ font: fontId, bold: true });
  const t = safeText(font, text);
  const c = hexToRgb(color);
  const set = only ? new Set(only) : null;
  doc.getPages().forEach((page, i) => {
    if (set && !set.has(i)) return;
    const { w, h } = pageFrame(page);
    const tw = font.widthOfTextAtSize(t, size);
    const th = font.heightAtSize(size, { descender: false });
    const at = centeredOrigin(w / 2, h / 2, tw, th, angle);
    drawVisualText(L, page, t, { font, size, color: L.rgb(c.r, c.g, c.b), opacity, angle, ...at });
  });
}

/**
 * Draws header and footer text. `header` and `footer` hold { left, center, right } templates
 * that may use {page}, {total}, {date} and {file}. `only` is a list of 0-based indices or null.
 */
export async function stampHeaderFooter(L, doc, { header, footer, size = 10, color = "#444444", margin = 28, font: fontId = "helvetica", skipFirst = false, only = null, date = "", file = "", ...fonts } = {}) {
  const font = await fontCache(L, doc, fonts)({ font: fontId });
  const slots = hfSlots({ header, footer });
  const c = hexToRgb(color);
  const set = only ? new Set(only) : null;
  const pages = doc.getPages();
  pages.forEach((page, i) => {
    if ((skipFirst && i === 0) || (set && !set.has(i))) return;
    const { w, h } = pageFrame(page);
    for (const { pos, template } of slots) {
      const text = safeText(font, expandTokens(template, { page: i + 1, total: pages.length, date, file }).replace(/\s+/g, " "));
      const at = anchorPosition(pos, w, h, font.widthOfTextAtSize(text, size), size, margin);
      drawVisualText(L, page, text, { font, size, color: L.rgb(c.r, c.g, c.b), ...at });
    }
  });
}

/**
 * Sets the title, author, subject and keywords, and writes `outline` as clickable bookmarks.
 * `outline` is [{ title, page (0-based), level }]. An empty outline removes bookmarks.
 */
export function applyDocInfo(L, doc, meta = {}, outline = []) {
  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  const value = (k) => String(meta[k] || "").trim();
  const put = (key, v, fn) => (v ? fn() : info?.delete(L.PDFName.of(key)));
  put("Title", value("title"), () => doc.setTitle(value("title"), { showInWindowTitleBar: true }));
  put("Author", value("author"), () => doc.setAuthor(value("author")));
  put("Subject", value("subject"), () => doc.setSubject(value("subject")));
  put("Keywords", value("keywords"), () => doc.setKeywords([value("keywords")]));
  writeOutline(L, doc, outline);
}

function writeOutline(L, doc, outline) {
  const ctx = doc.context;
  const pages = doc.getPages();
  const items = clampOutlineLevels(outline.filter((o) => pages[o.page]));
  if (!items.length) {
    doc.catalog.delete(L.PDFName.of("Outlines"));
    return;
  }
  const rootRef = ctx.nextRef();
  const nodes = items.map((it) => ({ it, ref: ctx.nextRef(), kids: [], parent: null }));
  const roots = [];
  const stack = [];
  for (const n of nodes) {
    while (stack.length > n.it.level) stack.pop();
    n.parent = stack[stack.length - 1] || null;
    (n.parent ? n.parent.kids : roots).push(n);
    stack.push(n);
  }
  const count = (n) => n.kids.reduce((s, k) => s + 1 + count(k), 0);
  const link = (list, parentRef) =>
    list.forEach((n, i) => {
      const d = {
        Title: L.PDFHexString.fromText(n.it.title),
        Parent: parentRef,
        Dest: [pages[n.it.page].ref, L.PDFName.of("XYZ"), null, null, null],
      };
      if (i > 0) d.Prev = list[i - 1].ref;
      if (i < list.length - 1) d.Next = list[i + 1].ref;
      if (n.kids.length) {
        d.First = n.kids[0].ref;
        d.Last = n.kids[n.kids.length - 1].ref;
        d.Count = count(n);
      }
      ctx.assign(n.ref, ctx.obj(d));
      link(n.kids, n.ref);
    });
  link(roots, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: "Outlines", First: roots[0].ref, Last: roots[roots.length - 1].ref, Count: nodes.length }));
  doc.catalog.set(L.PDFName.of("Outlines"), rootRef);
  doc.catalog.set(L.PDFName.of("PageMode"), L.PDFName.of("UseOutlines"));
}

/**
 * Overlay items use fractions of the visual page with a top-left origin:
 * { type: "text", x, y, w, h, text, size, color, font, bold, italic, align, background }
 * or { type: "image", x, y, w, h, png }.
 * `overlays` maps a 0-based page index to its items.
 * Pass `{ fontkit, fontFiles }` when any item uses an embedded font such as DejaVu.
 */
export async function stampOverlays(L, doc, overlays, opts = {}) {
  const pages = doc.getPages();
  const images = new Map();
  const fontFor = fontCache(L, doc, opts);

  for (const [key, items] of Object.entries(overlays)) {
    const page = pages[Number(key)];
    if (!page || !items?.length) continue;
    const { box, rot, w: vw, h: vh } = pageFrame(page);
    for (const it of items) {
      if (it.type === "image") {
        let img = images.get(it.png);
        if (!img) {
          img = await doc.embedPng(it.png);
          images.set(it.png, img);
        }
        const r = overlayRect(it, vw, vh);
        const p = visualToPage(rot, box, r.x, r.y);
        page.drawImage(img, { x: p.x, y: p.y, width: r.w, height: r.h, rotate: L.degrees(rot) });
      } else if (it.type === "ann") {
        const uni = it.kind === "note" && needsUnicode(it.text) && opts.fontkit;
        await drawAnnotation(L, page, it, { box, rot, vw, vh, font: await fontFor({ font: uni ? "dejavu" : "helvetica" }) });
      } else if (it.text) {
        const font = await fontFor(it);
        const size = it.size || 14;
        const pad = it.background ? Math.max(2, size * 0.2) : 0;
        const maxW = Math.max(1, (it.w || 0.45) * vw - 2 * pad);
        const raw = wrapLines(it.text, maxW, (s) => font.widthOfTextAtSize(safeText(font, s), size));
        const lines = raw.map((ln) => safeText(font, ln));
        const widths = lines.map((ln) => font.widthOfTextAtSize(ln, size));
        const layout = layoutTextBox({
          lines,
          widths,
          x: it.x,
          y: it.y,
          w: it.w || 0.45,
          size,
          align: it.align || "left",
          vw,
          vh,
          pad,
        });
        if (it.background) {
          const p = visualToPage(rot, box, layout.box.x, layout.box.y);
          page.drawRectangle({
            x: p.x,
            y: p.y,
            width: layout.box.w,
            height: layout.box.h,
            rotate: L.degrees(rot),
            color: L.rgb(1, 1, 1),
          });
        }
        const c = hexToRgb(it.color || "#1b1b1b");
        for (const line of layout.lines) {
          if (!line.text) continue;
          drawVisualText(L, page, line.text, { font, size, color: L.rgb(c.r, c.g, c.b), x: line.x, y: line.y });
        }
      }
    }
  }
}

const NOTE_PAD = 6;

/** Note boxes grow to fit their text, so the drawn height comes from the wrapped lines. */
function noteLayout(font, it, vw, vh) {
  const size = it.size || 11;
  const maxW = Math.max(1, it.w * vw - 2 * NOTE_PAD);
  const lines = wrapLines(it.text || "", maxW, (s) => font.widthOfTextAtSize(safeText(font, s), size)).map((ln) => safeText(font, ln));
  const h = Math.max(it.h * vh, textBoxHeight(lines.length, size, 1.2, NOTE_PAD));
  return { size, lines, h };
}

function svgPathFor(pts, closed, toPage) {
  const parts = pts.map(([x, y], i) => {
    const p = toPage(x, y);
    return `${i ? "L" : "M"}${p.x.toFixed(3)} ${(-p.y).toFixed(3)}`;
  });
  return parts.join(" ") + (closed ? " Z" : "");
}

/**
 * Draws one annotation into the page content. Paths are built in visual
 * top-left space and mapped through the page rotation, so they line up with
 * what the editor showed.
 */
async function drawAnnotation(L, page, it, { box, rot, vw, vh, font }) {
  const toPage = (x, y) => visualToPage(rot, box, x, vh - y);
  const c = hexToRgb(it.color || "#1b1b1b");
  const color = L.rgb(c.r, c.g, c.b);
  let shape = it;
  let note = null;
  if (it.kind === "note") {
    note = noteLayout(font, it, vw, vh);
    shape = { ...it, h: note.h / vh };
  }
  for (const path of annPaths(shape, vw, vh)) {
    const d = svgPathFor(path.pts, path.closed, toPage);
    if (it.kind === "highlight") {
      page.drawSvgPath(d, { x: 0, y: 0, color, opacity: 0.4, blendMode: L.BlendMode.Multiply });
    } else if (it.kind === "note") {
      page.drawSvgPath(d, { x: 0, y: 0, color, borderColor: L.rgb(0.55, 0.45, 0.12), borderWidth: 0.75 });
    } else {
      page.drawSvgPath(d, { x: 0, y: 0, borderColor: color, borderWidth: it.width || 2, borderLineCap: L.LineCapStyle.Round });
    }
  }
  if (note) {
    const ink = L.rgb(0.23, 0.18, 0.07);
    note.lines.forEach((line, i) => {
      if (!line) return;
      const x = it.x * vw + NOTE_PAD;
      const y = vh - it.y * vh - NOTE_PAD - note.size - i * note.size * 1.2;
      drawVisualText(L, page, line, { font, size: note.size, color: ink, x, y });
    });
  }
}

// ---------- compress ----------

function nameOf(obj) {
  return obj && typeof obj.asString === "function" ? obj.asString().replace(/^\//, "") : null;
}

/** Channel count for color spaces we can re-encode, or 0. */
function channels(L, doc, cs) {
  const v = cs instanceof L.PDFRef ? doc.context.lookup(cs) : cs;
  const n = v instanceof L.PDFName ? nameOf(v) : null;
  if (n === "DeviceRGB") return 3;
  if (n === "DeviceGray") return 1;
  if (v instanceof L.PDFArray && nameOf(v.lookup(0)) === "ICCBased") {
    const icc = v.lookup(1);
    const N = icc && icc.dict ? icc.dict.lookup(L.PDFName.of("N")) : null;
    const k = N ? N.asNumber() : 0;
    return k === 3 || k === 1 ? k : 0;
  }
  return 0;
}

/** Facts about an image XObject that can be re-encoded as JPEG, or null. */
export function imageInfo(L, doc, dict) {
  const get = (k) => dict.lookup(L.PDFName.of(k));
  if (nameOf(get("Subtype")) !== "Image") return null;
  if (get("ImageMask") === L.PDFBool.True) return null;
  if (get("Mask") || get("Decode")) return null;
  const bpc = get("BitsPerComponent");
  if (!bpc || bpc.asNumber() !== 8) return null;
  let filter = get("Filter");
  if (filter instanceof L.PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : null;
  const f = nameOf(filter);
  if (f !== "DCTDecode" && f !== "FlateDecode") return null;
  if (f === "FlateDecode") {
    let parms = get("DecodeParms");
    if (parms instanceof L.PDFArray) parms = parms.lookup(0);
    const pred = parms && parms.lookup ? parms.lookup(L.PDFName.of("Predictor")) : null;
    if (pred && pred.asNumber() > 1) return null;
  }
  const comps = channels(L, doc, dict.get(L.PDFName.of("ColorSpace")));
  if (!comps) return null;
  const width = get("Width")?.asNumber();
  const height = get("Height")?.asNumber();
  if (!width || !height) return null;
  return { filter: f, comps, width, height };
}

/**
 * Re-encodes embedded images as JPEG. `codec(input, { maxPx, quality })`
 * gets { kind: "jpeg" | "raw", bytes, width, height, comps } and returns
 * { bytes, width, height } or null. An image is replaced only when the
 * result is at least 10% smaller.
 */
export async function compressImages(L, doc, { maxPx, quality, minBytes = 12000 }, codec) {
  let changed = 0;
  let skipped = 0;
  let saved = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFRawStream)) continue;
    const isImage = nameOf(obj.dict.lookup(L.PDFName.of("Subtype"))) === "Image";
    if (!isImage) continue;
    const info = imageInfo(L, doc, obj.dict);
    if (!info) {
      skipped++;
      continue;
    }
    if (obj.contents.length < minBytes) continue;
    let input;
    if (info.filter === "DCTDecode") {
      input = { kind: "jpeg", bytes: obj.contents, width: info.width, height: info.height, comps: info.comps };
    } else {
      let raw;
      try {
        raw = unzlibSync(obj.contents);
      } catch {
        skipped++;
        continue;
      }
      if (raw.length !== info.width * info.height * info.comps) {
        skipped++;
        continue;
      }
      input = { kind: "raw", bytes: raw, width: info.width, height: info.height, comps: info.comps };
    }
    let out = null;
    try {
      out = await codec(input, { maxPx, quality });
    } catch {
      out = null;
    }
    if (!out || out.bytes.length >= obj.contents.length * 0.9) {
      skipped++;
      continue;
    }
    const dict = doc.context.obj({
      Type: "XObject",
      Subtype: "Image",
      Width: out.width,
      Height: out.height,
      ColorSpace: "DeviceRGB",
      BitsPerComponent: 8,
      Filter: "DCTDecode",
    });
    const smask = obj.dict.get(L.PDFName.of("SMask"));
    if (smask) dict.set(L.PDFName.of("SMask"), smask);
    doc.context.assign(ref, L.PDFRawStream.of(dict, out.bytes));
    changed++;
    saved += obj.contents.length - out.bytes.length;
  }
  return { changed, skipped, saved };
}

/**
 * Items: { bytes, type: "jpg" | "png", w, h, page?: { w, h } }. A `page`
 * override draws the image over the whole page at that size.
 */
export async function imagesToDoc(L, items, opts) {
  const doc = await L.PDFDocument.create();
  for (const it of items) {
    const img = it.type === "png" ? await doc.embedPng(it.bytes) : await doc.embedJpg(it.bytes);
    const f = it.page ? { pageW: it.page.w, pageH: it.page.h, x: 0, y: 0, w: it.page.w, h: it.page.h } : fitImage(it.w, it.h, opts);
    const page = doc.addPage([f.pageW, f.pageH]);
    page.drawImage(img, { x: f.x, y: f.y, width: f.w, height: f.h });
  }
  return doc;
}

/** One saved PDF per group of 0-based indices into `doc`. */
export async function splitDoc(L, doc, groups) {
  const parts = [];
  for (const g of groups) {
    const part = await L.PDFDocument.create();
    const pages = await part.copyPages(doc, g);
    pages.forEach((p) => part.addPage(p));
    parts.push(await part.save());
  }
  return parts;
}

// ---------- redact ----------

function annotRefs(page) {
  const annots = page.node.Annots();
  return new Set(annots ? annots.asArray().map(String) : []);
}

/** Removes form fields whose widgets are all on `page`, so no field points at a deleted page. */
function removeFieldsOn(L, doc, page) {
  let form;
  try {
    form = doc.getForm();
  } catch {
    return;
  }
  const onPage = annotRefs(page);
  if (!onPage.size) return;
  for (const field of form.getFields()) {
    const refs = field.acroField.getWidgets().map((w) => String(doc.context.getObjectRef(w.dict)));
    if (refs.length && refs.every((r) => onPage.has(r))) {
      try {
        form.removeField(field);
      } catch {
        // A field pdf-lib cannot remove is left in place.
      }
    }
  }
}

/**
 * Replaces pages with flat images. `images` maps a 0-based index to
 * { bytes, type: "jpg" | "png", w, h }, where w x h is the visual page size.
 * Nothing from the old page survives: text, vectors, links and fields are gone.
 */
export async function replaceWithImages(L, doc, images) {
  for (const [key, im] of Object.entries(images)) {
    const i = Number(key);
    const old = doc.getPage(i);
    removeFieldsOn(L, doc, old);
    const img = im.type === "png" ? await doc.embedPng(im.bytes) : await doc.embedJpg(im.bytes);
    const page = doc.insertPage(i, [im.w, im.h]);
    page.drawImage(img, { x: 0, y: 0, width: im.w, height: im.h });
    doc.removePage(i + 1);
  }
  pruneUnreachable(L, doc);
}

/** Deletes every object nothing in the file points to, so removed pages are not written out. */
export function pruneUnreachable(L, doc) {
  const ctx = doc.context;
  const seen = new Set();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt, ctx.trailerInfo.ID].filter(Boolean);
  while (stack.length) {
    const v = stack.pop();
    if (v instanceof L.PDFRef) {
      if (seen.has(v.tag)) continue;
      seen.add(v.tag);
      const obj = ctx.lookup(v);
      if (obj) stack.push(obj);
    } else if (v instanceof L.PDFDict) {
      stack.push(...v.values());
    } else if (v instanceof L.PDFArray) {
      stack.push(...v.asArray());
    } else if (v instanceof L.PDFStream) {
      stack.push(v.dict);
    }
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) ctx.delete(ref);
}

// ---------- crop and resize ----------

/** `rects` maps a 0-based index to a visual-fraction rectangle { x, y, w, h }. */
export function cropPages(L, doc, rects) {
  const pages = doc.getPages();
  for (const [key, f] of Object.entries(rects)) {
    const page = pages[Number(key)];
    if (!page) continue;
    const { box, rot } = pageFrame(page);
    const r = visualRectToBox(rot, box, f);
    page.setCropBox(r.x, r.y, r.width, r.height);
    for (const k of ["TrimBox", "BleedBox", "ArtBox"]) page.node.delete(L.PDFName.of(k));
  }
}

/**
 * Moves each listed page onto a new page of visual size w x h. Content and
 * annotation rectangles get the same transform, so links and fields follow.
 */
export function resizePages(L, doc, indices, { w, h, mode = "fit" }) {
  const pages = doc.getPages();
  for (const i of indices) {
    const page = pages[i];
    if (!page) continue;
    const { box, rot } = pageFrame(page);
    const plan = resizePlan(rot, box, w, h, mode);
    const { s, tx, ty } = plan;
    const start = doc.context.register(doc.context.contentStream([L.pushGraphicsState(), L.concatTransformationMatrix(s, 0, 0, s, tx, ty)]));
    const end = doc.context.register(doc.context.contentStream([L.popGraphicsState()]));
    page.node.wrapContentStreams(start, end);
    page.setMediaBox(0, 0, plan.mw, plan.mh);
    page.setCropBox(0, 0, plan.mw, plan.mh);
    for (const k of ["TrimBox", "BleedBox", "ArtBox"]) page.node.delete(L.PDFName.of(k));
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let j = 0; j < annots.size(); j++) {
      const a = annots.lookup(j);
      const rect = a && a.lookup ? a.lookup(L.PDFName.of("Rect")) : null;
      if (!(rect instanceof L.PDFArray)) continue;
      const v = rect.asArray().map((n) => n.asNumber());
      a.set(L.PDFName.of("Rect"), doc.context.obj([v[0] * s + tx, v[1] * s + ty, v[2] * s + tx, v[3] * s + ty]));
    }
  }
}

// ---------- flatten ----------

const KEEP_ANNOTS = new Set(["Link", "Widget", "Popup"]);

/** The normal appearance stream of an annotation, or null. */
function normalAppearance(L, annot) {
  const ap = annot.lookup(L.PDFName.of("AP"));
  if (!(ap instanceof L.PDFDict)) return null;
  let n = ap.lookup(L.PDFName.of("N"));
  if (n instanceof L.PDFDict && !(n instanceof L.PDFStream)) {
    const as = annot.lookup(L.PDFName.of("AS"));
    n = as ? n.lookup(as) : null;
  }
  return n instanceof L.PDFStream ? n : null;
}

/**
 * Draws annotation appearances into page content and removes the annotations.
 * Links stay clickable. Annotations without an appearance stream are kept.
 * With `forms`, form fields are flattened too.
 */
export function flattenDoc(L, doc, { forms = true, annots = true } = {}) {
  let flat = 0;
  let kept = 0;
  let fields = 0;
  if (annots) {
    for (const page of doc.getPages()) {
      const list = page.node.Annots();
      if (!list) continue;
      const keep = [];
      const gone = new Set();
      let wrapped = false;
      for (let j = 0; j < list.size(); j++) {
        const ref = list.get(j);
        const a = list.lookup(j);
        if (!(a instanceof L.PDFDict)) continue;
        const sub = nameOf(a.lookup(L.PDFName.of("Subtype")));
        if (KEEP_ANNOTS.has(sub)) {
          keep.push(ref);
          continue;
        }
        const flags = a.lookup(L.PDFName.of("F"))?.asNumber?.() || 0;
        const hidden = flags & 2 || flags & 32;
        const ap = hidden ? null : normalAppearance(L, a);
        if (!ap && !hidden) {
          keep.push(ref);
          kept++;
          continue;
        }
        gone.add(String(ref));
        if (!ap) continue;
        const rect = a.lookup(L.PDFName.of("Rect"));
        const bbox = ap.dict.lookup(L.PDFName.of("BBox"));
        if (!(rect instanceof L.PDFArray) || !(bbox instanceof L.PDFArray)) continue;
        const mtx = ap.dict.lookup(L.PDFName.of("Matrix"));
        const nums = (arr) => arr.asArray().map((n) => n.asNumber());
        const m = apMatrix(nums(bbox), mtx instanceof L.PDFArray ? nums(mtx) : null, nums(rect));
        ap.dict.set(L.PDFName.of("Type"), L.PDFName.of("XObject"));
        ap.dict.set(L.PDFName.of("Subtype"), L.PDFName.of("Form"));
        const apRef = doc.context.getObjectRef(ap) || doc.context.register(ap);
        if (!wrapped) {
          const start = doc.context.register(doc.context.contentStream([L.pushGraphicsState()]));
          const end = doc.context.register(doc.context.contentStream([L.popGraphicsState()]));
          page.node.wrapContentStreams(start, end);
          wrapped = true;
        }
        const name = page.node.newXObject("FlatAnnot", apRef);
        page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(...m), L.drawObject(name), L.popGraphicsState());
        flat++;
      }
      // Popups belong to their parent annotation, so drop the ones whose parent was flattened.
      const final = keep.filter((ref) => {
        const a = doc.context.lookup(ref);
        if (nameOf(a?.lookup?.(L.PDFName.of("Subtype"))) !== "Popup") return true;
        const parent = a.get(L.PDFName.of("Parent"));
        return !(parent && gone.has(String(parent)));
      });
      if (final.length) page.node.set(L.PDFName.of("Annots"), doc.context.obj(final));
      else page.node.delete(L.PDFName.of("Annots"));
    }
  }
  if (forms) {
    try {
      const form = doc.getForm();
      fields = form.getFields().length;
      if (fields) form.flatten();
    } catch {
      fields = 0;
    }
  }
  return { annots: flat, kept, fields };
}

// Invisible text (render mode 3) so scanned pages can be searched and copied.
// layers: Map of page index -> [{ text, x, y, angle, width, size }] in PDF user space.
export async function addTextLayer(L, doc, layers) {
  const font = await doc.embedFont(L.StandardFonts.Helvetica);
  const pages = doc.getPages();
  let count = 0;
  for (const [i, words] of layers) {
    if (!words.length) continue;
    const page = pages[i];
    const key = page.node.newFontDictionary(font.name, font.ref);
    const list = [L.pushGraphicsState(), L.beginText(), L.setFontAndSize(key, 1), L.setTextRenderingMode(L.TextRenderingMode.Invisible)];
    for (const w of words) {
      const text = safeText(font, w.text);
      const natural = font.widthOfTextAtSize(text, w.size);
      const stretch = natural > 0 ? w.width / natural : 1;
      const c = Math.cos(w.angle);
      const s = Math.sin(w.angle);
      list.push(L.setTextMatrix(c * w.size * stretch, s * w.size * stretch, -s * w.size, c * w.size, w.x, w.y), L.showText(font.encodeText(text)));
      count++;
    }
    list.push(L.endText(), L.popGraphicsState());
    page.pushOperators(...list);
  }
  return count;
}
