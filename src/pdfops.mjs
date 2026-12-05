// PDF building on top of pdf-lib. The pdf-lib module is passed in as `L`, so
// the same code runs in the browser and under node --test.
import {
  anchorPosition,
  centeredOrigin,
  fitImage,
  hexToRgb,
  normRot,
  overlayRect,
  pageNumberLabels,
  visualSize,
  visualToPage,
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

export async function stampNumbers(L, doc, { pos = "bottom-center", start = 1, format = "n", skipFirst = false, size = 11, color = "#333333", margin = 28 } = {}) {
  const font = await doc.embedFont(L.StandardFonts.Helvetica);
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
export async function stampWatermark(L, doc, { text = "DRAFT", size = 60, opacity = 0.2, angle = 45, color = "#c45d3e", only = null } = {}) {
  const font = await doc.embedFont(L.StandardFonts.HelveticaBold);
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
 * Overlay items use fractions of the visual page with a top-left origin:
 * { type: "text", x, y, w, h, text, size, color } or { type: "image", x, y, w, h, png }.
 * `overlays` maps a 0-based page index to its items.
 */
export async function stampOverlays(L, doc, overlays) {
  const font = await doc.embedFont(L.StandardFonts.Helvetica);
  const pages = doc.getPages();
  const images = new Map();
  for (const [key, items] of Object.entries(overlays)) {
    const page = pages[Number(key)];
    if (!page) continue;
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
      } else if (it.text) {
        const c = hexToRgb(it.color);
        const lines = safeText(font, it.text).split(/\r?\n/);
        const lead = it.size * 1.2;
        lines.forEach((line, k) => {
          const x = it.x * vw;
          const y = vh - it.y * vh - it.size - k * lead;
          drawVisualText(L, page, line, { font, size: it.size, color: L.rgb(c.r, c.g, c.b), x, y });
        });
      }
    }
  }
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
