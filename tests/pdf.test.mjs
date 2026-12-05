import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import * as pdfjs from "../vendor/pdfjs/pdf.min.mjs";
import * as ops from "../src/pdfops.mjs";
import { parseRanges } from "../src/core.mjs";
import { loadFontFile, loadFontkit } from "../src/fontkit.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

// 1x1 red PNG.
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

async function sample(n = 3) {
  const doc = await L.PDFDocument.create();
  const font = await doc.embedFont(L.StandardFonts.Helvetica);
  for (let i = 1; i <= n; i++) {
    const page = doc.addPage([600, 800]);
    page.drawText(`Page${i}`, { x: 50, y: 700, size: 30, font });
  }
  return doc.save();
}

async function pageTexts(bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    out.push({ text: tc.items.map((t) => t.str).join(" "), items: tc.items, rotate: page.rotate });
  }
  await task.destroy();
  return out;
}

test("reorder, rotate, delete and duplicate survive a save and reload", async () => {
  const src = await sample(3);
  const pages = [
    { src: "a", index: 2, rot: 0 },
    { src: "a", index: 0, rot: 90 },
    { src: "a", index: 0, rot: 270 },
  ];
  const out = await ops.assemble(L, async () => src, pages);
  const bytes = await out.save();
  const back = await L.PDFDocument.load(bytes);
  assert.equal(back.getPageCount(), 3);
  assert.deepEqual(back.getPages().map((p) => p.getRotation().angle), [0, 90, 270]);
  const t = await pageTexts(bytes);
  assert.deepEqual(t.map((p) => p.text), ["Page3", "Page1", "Page1"]);
});

test("merging two files keeps the requested order", async () => {
  const a = await sample(2);
  const b = await sample(1);
  const out = await ops.assemble(L, async (s) => (s === "a" ? a : b), [
    { src: "b", index: 0, rot: 0 },
    { src: "a", index: 1, rot: 180 },
    { src: "a", index: 0, rot: 0 },
  ]);
  const t = await pageTexts(await out.save());
  assert.deepEqual(t.map((p) => p.text), ["Page1", "Page2", "Page1"]);
  assert.deepEqual(t.map((p) => p.rotate), [0, 180, 0]);
});

test("split by ranges gives one file per range", async () => {
  const doc = await L.PDFDocument.load(await sample(5));
  const { groups } = parseRanges("1-2, 5", 5);
  const parts = await ops.splitDoc(L, doc, groups);
  assert.equal(parts.length, 2);
  assert.deepEqual((await pageTexts(parts[0])).map((p) => p.text), ["Page1", "Page2"]);
  assert.deepEqual((await pageTexts(parts[1])).map((p) => p.text), ["Page5"]);
});

test("page numbers are upright and inside the page on rotated pages", async () => {
  const out = await ops.assemble(L, async () => sample(3), [
    { src: "a", index: 0, rot: 0 },
    { src: "a", index: 1, rot: 90 },
    { src: "a", index: 2, rot: 0 },
  ]);
  await ops.stampNumbers(L, out, { pos: "bottom-center", format: "nOfN", skipFirst: true, size: 12, margin: 28 });
  const t = await pageTexts(await out.save());
  assert.ok(!/of/.test(t[0].text));
  assert.match(t[1].text, /1 of 2/);
  assert.match(t[2].text, /2 of 2/);
  const item = t[1].items.find((i) => i.str === "1 of 2");
  // Visual bottom of a page rotated 90 degrees is the right edge of user space.
  const [a, b, , , x, y] = item.transform;
  assert.ok(Math.abs(x - (600 - 28)) < 1, `x=${x}`);
  assert.ok(y > 350 && y < 450, `y=${y}`);
  assert.ok(Math.abs(a) < 1e-6 && b > 0, "text runs along +y");
});

test("watermark is drawn on chosen pages only", async () => {
  const out = await L.PDFDocument.load(await sample(3));
  await ops.stampWatermark(L, out, { text: "DRAFT", only: [1], angle: 45 });
  const t = await pageTexts(await out.save());
  assert.deepEqual(t.map((p) => p.text.includes("DRAFT")), [false, true, false]);
});

test("overlays place text and a signature image", async () => {
  const out = await L.PDFDocument.load(await sample(1));
  await ops.stampOverlays(L, out, {
    0: [
      { type: "text", x: 0.1, y: 0.1, w: 0.3, h: 0.05, text: "Signed by Sam \u2713", size: 14, color: "#112233" },
      { type: "image", x: 0.5, y: 0.8, w: 0.3, h: 0.1, png: PNG },
    ],
  });
  const bytes = await out.save();
  const t = await pageTexts(bytes);
  assert.match(t[0].text, /Signed by Sam \?/);
  const item = t[0].items.find((i) => i.str.startsWith("Signed"));
  assert.ok(Math.abs(item.transform[4] - 60) < 1 && item.transform[5] > 690 && item.transform[5] < 720);
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const opList = await (await doc.getPage(1)).getOperatorList();
  assert.ok(opList.fnArray.includes(pdfjs.OPS.paintImageXObject));
  await task.destroy();
});

test("images become pages at the requested size", async () => {
  const doc = await ops.imagesToDoc(L, [{ bytes: PNG, type: "png", w: 1, h: 1 }, { bytes: PNG, type: "png", w: 1, h: 1 }], { size: "letter", margin: 36 });
  const back = await L.PDFDocument.load(await doc.save());
  assert.equal(back.getPageCount(), 2);
  assert.deepEqual(back.getPage(0).getSize(), { width: 612, height: 792 });
});

async function formPdf() {
  const doc = await L.PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const form = doc.getForm();
  const name = form.createTextField("name");
  name.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });
  const agree = form.createCheckBox("agree");
  agree.addToPage(page, { x: 50, y: 650, width: 18, height: 18 });
  const color = form.createDropdown("color");
  color.addOptions(["Red", "Blue"]);
  color.addToPage(page, { x: 50, y: 600, width: 120, height: 24 });
  const size = form.createRadioGroup("size");
  size.addOptionToPage("S", page, { x: 50, y: 550, width: 16, height: 16 });
  size.addOptionToPage("L", page, { x: 80, y: 550, width: 16, height: 16 });
  doc.addPage([600, 800]);
  return doc.save();
}

test("form fields are listed, filled and stay fillable after export", async () => {
  const src = await formPdf();
  const fields = ops.listFields(L, await L.PDFDocument.load(src));
  assert.deepEqual(fields.map((f) => `${f.name}:${f.type}`), ["name:text", "agree:checkbox", "color:dropdown", "size:radio"]);
  const values = { name: "Ada Lovelace", agree: true, color: "Blue", size: "L" };
  const out = await ops.assemble(L, async () => src, [{ src: "f", index: 1, rot: 0 }, { src: "f", index: 0, rot: 0 }], { forms: { f: values } });
  const back = await L.PDFDocument.load(await out.save());
  const form = back.getForm();
  assert.equal(form.getTextField("name").getText(), "Ada Lovelace");
  assert.equal(form.getCheckBox("agree").isChecked(), true);
  assert.deepEqual(form.getDropdown("color").getSelected(), ["Blue"]);
  assert.equal(form.getRadioGroup("size").getSelected(), "L");
});

test("flattening removes fields and keeps the filled text", async () => {
  const src = await formPdf();
  const out = await ops.assemble(L, async () => src, [{ src: "f", index: 0, rot: 0 }], { forms: { f: { name: "Grace Hopper" } }, flatten: true });
  const bytes = await out.save();
  const back = await L.PDFDocument.load(bytes);
  assert.equal(back.getForm().getFields().length, 0);
  assert.match((await pageTexts(bytes))[0].text, /Grace Hopper/);
});

test("encrypted files are recognized", () => {
  assert.equal(ops.isEncryptedError(new Error("Input document to `PDFDocument.load` is encrypted.")), true);
  assert.equal(ops.isEncryptedError(new Error("Failed to parse")), false);
});

test("multi-line aligned Unicode text embeds with DejaVu and extracts", async () => {
  const fontkit = await loadFontkit();
  const fontFiles = {
    "DejaVuSans.ttf": await loadFontFile("DejaVuSans.ttf"),
  };
  const out = await L.PDFDocument.load(await sample(1));
  await ops.stampOverlays(L, out, {
    0: [
      {
        type: "text",
        x: 0.1,
        y: 0.2,
        w: 0.5,
        text: "Café line\n✓ right",
        size: 18,
        color: "#112233",
        font: "dejavu",
        align: "right",
      },
    ],
  }, { fontkit, fontFiles });
  const bytes = await out.save();
  const t = await pageTexts(bytes);
  assert.match(t[0].text, /Café line/);
  assert.match(t[0].text, /\u2713 right/);
  const cafe = t[0].items.find((i) => i.str.includes("Café"));
  const tick = t[0].items.find((i) => i.str.includes("\u2713"));
  assert.ok(cafe && tick, "both lines extracted");
  // Right-aligned in a box from x=60 to x=360; each line's x should differ and sit near the right edge.
  assert.ok(cafe.transform[4] < tick.transform[4], `longer line starts further left ${cafe.transform[4]} vs ${tick.transform[4]}`);
  assert.ok(Math.abs((cafe.transform[4] + cafe.width) - (tick.transform[4] + tick.width)) < 2, "right edges line up");
});

test("annotations are drawn into the page, including on a rotated page", async () => {
  const src = await L.PDFDocument.load(await sample(1));
  src.getPage(0).setRotation(L.degrees(90));
  const out = await L.PDFDocument.load(await src.save());
  const C = await import("../src/core.mjs");
  const arrow = { type: "ann", kind: "arrow", ...C.annBox([[0.1, 0.1], [0.5, 0.3]]), color: "#d03030", width: 3 };
  await ops.stampOverlays(L, out, {
    0: [
      { type: "ann", kind: "highlight", x: 0.1, y: 0.5, w: 0.4, h: 0.05, color: "#ffd84d" },
      arrow,
      { type: "ann", kind: "note", x: 0.6, y: 0.6, w: 0.3, h: 0.05, text: "Check this", color: "#ffe36e", size: 11 },
    ],
  });
  const bytes = await out.save();
  const t = await pageTexts(bytes);
  assert.match(t[0].text, /Check this/);
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const ops2 = await page.getOperatorList();
  // pdf.js folds each path and its paint operator into one constructPath op.
  const paths = ops2.fnArray.filter((f) => f === pdfjs.OPS.constructPath).length;
  assert.ok(paths >= 4, "highlight, arrow shaft, arrow head and note are drawn " + paths);
  // The note text should sit inside the visual page after rotation.
  const vp = page.getViewport({ scale: 1 });
  const item = (await page.getTextContent()).items.find((i) => i.str.includes("Check"));
  const [vx, vy] = vp.convertToViewportPoint(item.transform[4], item.transform[5]);
  assert.ok(vx > vp.width * 0.55 && vx < vp.width && vy > vp.height * 0.6 && vy < vp.height * 0.75, `note at ${vx},${vy} in ${vp.width}x${vp.height}`);
  await task.destroy();
});

test("compressImages re-encodes eligible images and leaves others alone", async () => {
  const doc = await L.PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const W = 400;
  const H = 300;
  const raw = new Uint8Array(W * H * 3);
  let s = 7;
  for (let i = 0; i < raw.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = s & 0xff;
  }
  const img = doc.context.flateStream(raw, { Type: "XObject", Subtype: "Image", Width: W, Height: H, ColorSpace: "DeviceRGB", BitsPerComponent: 8 });
  const imgRef = doc.context.register(img);
  const mask = doc.context.flateStream(new Uint8Array(20000).map((_, i) => (i * 37) & 0xff), { Type: "XObject", Subtype: "Image", Width: 400, Height: 400, ImageMask: true, BitsPerComponent: 1 });
  const maskRef = doc.context.register(mask);
  page.node.setXObject(L.PDFName.of("Im1"), imgRef);
  page.node.setXObject(L.PDFName.of("Im2"), maskRef);
  const loaded = await L.PDFDocument.load(await doc.save());
  const seen = [];
  const fakeJpeg = new Uint8Array(900).fill(1);
  const r = await ops.compressImages(L, loaded, { maxPx: 200, quality: 0.5 }, async (input, opts) => {
    seen.push({ kind: input.kind, len: input.bytes.length, w: input.width, h: input.height, comps: input.comps, maxPx: opts.maxPx });
    return { bytes: fakeJpeg, width: 200, height: 150 };
  });
  assert.deepEqual(seen, [{ kind: "raw", len: W * H * 3, w: W, h: H, comps: 3, maxPx: 200 }]);
  assert.equal(r.changed, 1);
  assert.equal(r.skipped, 1, "the image mask is skipped");
  const back = await L.PDFDocument.load(await loaded.save());
  const xo = back.getPage(0).node.Resources().lookup(L.PDFName.of("XObject"));
  const im1 = xo.lookup(L.PDFName.of("Im1"));
  assert.equal(im1.dict.lookup(L.PDFName.of("Filter")).asString(), "/DCTDecode");
  assert.equal(im1.dict.lookup(L.PDFName.of("Width")).asNumber(), 200);
  assert.equal(im1.contents.length, 900);
  assert.equal(xo.lookup(L.PDFName.of("Im2")).dict.lookup(L.PDFName.of("ImageMask")), L.PDFBool.True);
});

test("redacted pages become images with no text or fields left", async () => {
  const doc = await L.PDFDocument.load(await sample(3));
  const field = doc.getForm().createTextField("secret");
  field.setText("Hidden value");
  field.addToPage(doc.getPage(1), { x: 50, y: 600, width: 200, height: 24 });
  doc.getPage(1).setRotation(L.degrees(90));
  await ops.replaceWithImages(L, doc, { 1: { bytes: PNG, type: "png", w: 800, h: 600 } });
  const bytes = await doc.save({ useObjectStreams: false });
  const t = await pageTexts(bytes);
  assert.deepEqual(t.map((p) => p.text), ["Page1", "", "Page3"]);
  assert.equal(t[1].rotate, 0);
  const back = await L.PDFDocument.load(bytes);
  assert.deepEqual(back.getPage(1).getSize(), { width: 800, height: 600 });
  assert.equal(back.getForm().getFields().length, 0);
  const raw = [];
  for (const [, obj] of back.context.enumerateIndirectObjects()) {
    if (obj instanceof L.PDFRawStream) {
      try { raw.push(new TextDecoder("latin1").decode(L.decodePDFRawStream(obj).decode())); } catch { raw.push(""); }
    } else raw.push(obj.toString());
  }
  const all = raw.join("\n").toUpperCase();
  const has = (s) => all.includes(s.toUpperCase()) || all.includes(Buffer.from(s, "latin1").toString("hex").toUpperCase());
  assert.ok(has("Page1"), "decoding works");
  assert.ok(!has("Page2") && !has("Hidden value"), "redacted text is gone from every object");
});

test("crop sets the crop box and resize moves content onto the new size", async () => {
  const doc = await L.PDFDocument.load(await sample(2));
  ops.cropPages(L, doc, { 0: { x: 0, y: 0, w: 0.5, h: 0.25 } });
  ops.resizePages(L, doc, [1], { w: 612, h: 792, mode: "fit" });
  const bytes = await doc.save();
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const pdf = await task.promise;
  assert.deepEqual((await pdf.getPage(1)).view, [0, 600, 300, 800]);
  const p2 = await pdf.getPage(2);
  assert.deepEqual(p2.view, [0, 0, 612, 792]);
  const item = (await p2.getTextContent()).items.find((i) => i.str === "Page2");
  const s = 792 / 800;
  assert.ok(Math.abs(item.transform[4] - (50 * s + (612 - 600 * s) / 2)) < 0.5, "x scaled and centered " + item.transform[4]);
  assert.ok(Math.abs(item.transform[5] - 700 * s) < 0.5, "y scaled " + item.transform[5]);
  await task.destroy();
});

test("flatten draws annotation appearances into the page and keeps links", async () => {
  const doc = await L.PDFDocument.load(await sample(1));
  const page = doc.getPage(0);
  const ctx = doc.context;
  const ap = ctx.register(ctx.stream("1 0 0 rg 0 0 100 50 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50] }));
  const square = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [100, 100, 200, 150], AP: { N: ap } }));
  const link = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [10, 10, 50, 30], Border: [0, 0, 0] }));
  const noAp = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Text", Rect: [300, 300, 320, 320], Contents: L.PDFString.of("hi") }));
  page.node.set(L.PDFName.of("Annots"), ctx.obj([square, link, noAp]));
  const tf = doc.getForm().createTextField("name");
  tf.setText("Ada");
  tf.addToPage(page, { x: 50, y: 400, width: 200, height: 24 });
  assert.deepEqual(ops.flattenDoc(L, doc, { forms: true, annots: true }), { annots: 1, kept: 1, fields: 1 });
  const bytes = await doc.save();
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const pg = await (await task.promise).getPage(1);
  assert.deepEqual((await pg.getAnnotations()).map((a) => a.subtype).sort(), ["Link", "Text"]);
  assert.ok((await pg.getOperatorList()).fnArray.includes(pdfjs.OPS.paintFormXObjectBegin));
  assert.match((await pg.getTextContent()).items.map((i) => i.str).join(" "), /Ada/);
  await task.destroy();
  assert.equal((await L.PDFDocument.load(bytes)).getForm().getFields().length, 0);
});

async function dejavu() {
  return { fontkit: await loadFontkit(), fontFiles: { "DejaVuSans.ttf": await loadFontFile("DejaVuSans.ttf"), "DejaVuSans-Bold.ttf": await loadFontFile("DejaVuSans-Bold.ttf") } };
}

test("headers and footers expand tokens, honor skip-first and draw Unicode with DejaVu", async () => {
  const doc = await L.PDFDocument.load(await sample(3));
  await ops.stampHeaderFooter(L, doc, {
    header: { left: "{file}", right: "{date}" },
    footer: { center: "Page {page} of {total} ✓" },
    date: "May 1, 2026",
    file: "report",
    skipFirst: true,
    font: "dejavu",
    ...(await dejavu()),
  });
  const t = await pageTexts(await doc.save());
  assert.ok(!/report|May 1/.test(t[0].text), "first page skipped: " + t[0].text);
  assert.match(t[1].text, /report/);
  assert.match(t[1].text, /May 1, 2026/);
  assert.match(t[1].text, /Page 2 of 3 ✓/);
  assert.match(t[2].text, /Page 3 of 3 ✓/);
  const footer = t[2].items.find((i) => i.str.includes("Page 3 of"));
  const header = t[2].items.find((i) => i.str === "report");
  assert.ok(footer.transform[5] < 40 && header.transform[5] > 740, "footer low and header high");
  const right = t[2].items.find((i) => i.str === "May 1, 2026");
  assert.ok(right.transform[4] > 450 && header.transform[4] < 60, "right and left alignment");
});

test("Helvetica header text replaces unsupported characters instead of failing", async () => {
  const doc = await L.PDFDocument.load(await sample(1));
  await ops.stampHeaderFooter(L, doc, { footer: { left: "ok ✓" } });
  assert.match((await pageTexts(await doc.save()))[0].text, /ok \?/);
});

test("numbers and watermark can use DejaVu Sans, and sticky notes switch to it when needed", async () => {
  const doc = await L.PDFDocument.load(await sample(2));
  const fonts = await dejavu();
  await ops.stampNumbers(L, doc, { format: "pageNOfN", font: "dejavu", ...fonts });
  await ops.stampWatermark(L, doc, { text: "Entwürf ✓", angle: 0, font: "dejavu", ...fonts });
  await ops.stampOverlays(L, doc, { 0: [{ type: "ann", kind: "note", x: 0.1, y: 0.1, w: 0.4, h: 0.05, text: "Done ✓", color: "#ffe36e", size: 11 }] }, fonts);
  const t = await pageTexts(await doc.save());
  assert.match(t[0].text, /Page 1 of 2/);
  assert.match(t[0].text, /Entwürf ✓/);
  assert.match(t[0].text, /Done ✓/);
  const plain = await L.PDFDocument.load(await sample(1));
  await ops.stampOverlays(L, plain, { 0: [{ type: "ann", kind: "note", x: 0.1, y: 0.1, w: 0.4, h: 0.05, text: "Plain", color: "#ffe36e" }] });
  assert.match((await pageTexts(await plain.save()))[0].text, /Plain/);
});

test("document info and bookmarks are written and clickable", async () => {
  const doc = await L.PDFDocument.load(await sample(4));
  ops.applyDocInfo(L, doc, { title: "Título ✓", author: "Ada", subject: "Notes", keywords: "a, b, c" }, [
    { title: "Intro", page: 0, level: 0 },
    { title: "Detail", page: 1, level: 1 },
    { title: "Deeper", page: 2, level: 5 },
    { title: "End", page: 3, level: 0 },
    { title: "Nowhere", page: 9, level: 0 },
  ]);
  const bytes = await doc.save();
  const reread = await L.PDFDocument.load(bytes);
  assert.equal(reread.getTitle(), "Título ✓");
  assert.equal(reread.getAuthor(), "Ada");
  assert.equal(reread.getKeywords(), "a, b, c");
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const pdf = await task.promise;
  const outline = await pdf.getOutline();
  assert.deepEqual(outline.map((o) => o.title), ["Intro", "End"]);
  assert.deepEqual(outline[0].items.map((o) => o.title), ["Detail"]);
  assert.deepEqual(outline[0].items[0].items.map((o) => o.title), ["Deeper"]);
  const idx = async (o) => pdf.getPageIndex(o.dest[0]);
  assert.deepEqual([await idx(outline[0]), await idx(outline[0].items[0]), await idx(outline[0].items[0].items[0]), await idx(outline[1])], [0, 1, 2, 3]);
  await task.destroy();
  const cleared = await L.PDFDocument.load(bytes);
  ops.applyDocInfo(L, cleared, { title: "", author: "" }, []);
  assert.equal(cleared.getTitle(), undefined);
  assert.equal(cleared.catalog.has(L.PDFName.of("Outlines")), false);
});

test("an OCR text layer is invisible, searchable and placed on the word boxes", async () => {
  const doc = await L.PDFDocument.create();
  doc.addPage([600, 800]);
  const rotated = doc.addPage([600, 800]);
  rotated.setRotation(L.degrees(90));
  const words = [
    { text: "Hello", x: 100, y: 700, angle: 0, width: 80, size: 20 },
    { text: "world ✓", x: 190, y: 700, angle: 0, width: 90, size: 20 },
  ];
  const n = await ops.addTextLayer(L, doc, new Map([[0, words], [1, [{ text: "Side", x: 300, y: 100, angle: Math.PI / 2, width: 60, size: 18 }]]]));
  assert.equal(n, 3);
  const bytes = await doc.save();
  const [p1, p2] = await pageTexts(bytes);
  assert.match(p1.text, /Hello/);
  assert.match(p1.text, /world \?/);
  const hello = p1.items.find((t) => t.str.startsWith("Hello"));
  assert.ok(Math.abs(hello.transform[4] - 100) < 0.5 && Math.abs(hello.transform[5] - 700) < 0.5);
  assert.ok(Math.abs(hello.width - 180) < 1, `width ${hello.width}`); // "Hello" at 100 through "world" ending at 280
  assert.match(p2.text, /Side/);
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const ol = await (await (await task.promise).getPage(1)).getOperatorList();
  const modes = ol.fnArray.flatMap((fn, k) => (fn === pdfjs.OPS.setTextRenderingMode ? [ol.argsArray[k][0]] : []));
  await task.destroy();
  assert.deepEqual(modes, [3]);
});
