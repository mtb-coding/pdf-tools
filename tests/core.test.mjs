import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../src/core.mjs";

const P = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, src: "f", index: i, rot: 0 }));
const ids = (pages) => pages.map((p) => p.id).join(",");

test("rotatePages wraps and only touches selected ids", () => {
  let pages = C.rotatePages(P(3), ["p2"], -90);
  assert.equal(pages[1].rot, 270);
  pages = C.rotatePages(pages, ["p2"], 90);
  assert.deepEqual(pages.map((p) => p.rot), [0, 0, 0]);
});

test("deletePages and duplicatePages", () => {
  assert.equal(ids(C.deletePages(P(4), ["p2", "p4"])), "p1,p3");
  let n = 0;
  const r = C.duplicatePages(P(3), ["p1", "p3"], () => `d${++n}`);
  assert.equal(ids(r.pages), "p1,d1,p2,p3,d2");
  assert.deepEqual(r.added, ["d1", "d2"]);
  assert.equal(r.pages[1].index, 0);
});

test("movePages inserts at an index in the original list", () => {
  assert.equal(ids(C.movePages(P(5), ["p1"], 3)), "p2,p3,p1,p4,p5");
  assert.equal(ids(C.movePages(P(5), ["p5"], 0)), "p5,p1,p2,p3,p4");
  assert.equal(ids(C.movePages(P(5), ["p2", "p4"], 5)), "p1,p3,p5,p2,p4");
  assert.equal(ids(C.movePages(P(5), ["p2", "p4"], 0)), "p2,p4,p1,p3,p5");
  assert.equal(ids(C.movePages(P(3), ["p2"], 2)), "p1,p2,p3");
  assert.equal(ids(C.movePages(P(3), [], 2)), "p1,p2,p3");
});

test("rangeIds selects inclusively in either direction", () => {
  assert.deepEqual(C.rangeIds(P(5), "p4", "p2"), ["p2", "p3", "p4"]);
  assert.deepEqual(C.rangeIds(P(5), "zz", "p2"), ["p2"]);
});

test("history keeps a bounded stack", () => {
  const h = C.createHistory(2);
  h.push(1);
  h.push(2);
  h.push(3);
  assert.equal(h.size, 2);
  assert.equal(h.pop(), 3);
  assert.equal(h.pop(), 2);
  assert.equal(h.pop(), undefined);
});

test("parseRanges handles lists, open ends and errors", () => {
  assert.deepEqual(C.parseRanges("1-3, 5, 8-10", 10).groups, [[0, 1, 2], [4], [7, 8, 9]]);
  assert.deepEqual(C.parseRanges("7-", 9).groups, [[6, 7, 8]]);
  assert.deepEqual(C.parseRanges("-2", 9).groups, [[0, 1]]);
  assert.deepEqual(C.parseRanges("3-1", 3).groups, [[2, 1, 0]]);
  assert.match(C.parseRanges("1-12", 10).error, /out of range/);
  assert.match(C.parseRanges("a", 10).error, /not a page/);
  assert.match(C.parseRanges(" , ", 10).error, /Enter pages/);
  assert.match(C.parseRanges("0", 10).error, /out of range/);
});

test("chunk and groupLabel", () => {
  assert.deepEqual(C.chunk(5, 2), [[0, 1], [2, 3], [4]]);
  assert.deepEqual(C.chunk(2, 1), [[0], [1]]);
  assert.equal(C.groupLabel([0, 1, 2]), "1-3");
  assert.equal(C.groupLabel([4]), "5");
  assert.equal(C.groupLabel([2, 0]), "3-etc");
});

test("pageNumberLabels formats and skips the first page", () => {
  assert.deepEqual(C.pageNumberLabels(3, { format: "nOfN" }), ["1 of 3", "2 of 3", "3 of 3"]);
  assert.deepEqual(C.pageNumberLabels(3, { format: "pageN", start: 5 }), ["Page 5", "Page 6", "Page 7"]);
  assert.deepEqual(C.pageNumberLabels(3, { format: "nOfN", skipFirst: true }), [null, "1 of 2", "2 of 2"]);
  assert.deepEqual(C.pageNumberLabels(2, { format: "pageNOfN", start: 2, skipFirst: true }), [null, "Page 2 of 2"]);
});

test("anchorPosition places text at corners and centers", () => {
  assert.deepEqual(C.anchorPosition("bottom-center", 600, 800, 100, 10, 20), { x: 250, y: 20 });
  assert.deepEqual(C.anchorPosition("top-right", 600, 800, 100, 10, 20), { x: 480, y: 772.5 });
  assert.deepEqual(C.anchorPosition("bottom-left", 600, 800, 100, 10, 20), { x: 20, y: 20 });
});

test("visualToPage maps each rotation and keeps the crop offset", () => {
  const box = { x: 10, y: 20, width: 600, height: 800 };
  assert.deepEqual(C.visualToPage(0, box, 5, 7), { x: 15, y: 27 });
  assert.deepEqual(C.visualToPage(90, box, 5, 7), { x: 10 + 593, y: 25 });
  assert.deepEqual(C.visualToPage(180, box, 5, 7), { x: 10 + 595, y: 20 + 793 });
  assert.deepEqual(C.visualToPage(270, box, 5, 7), { x: 17, y: 20 + 795 });
  assert.deepEqual(C.visualSize(90, box), { w: 800, h: 600 });
  assert.deepEqual(C.visualSize(-180, box), { w: 600, h: 800 });
});

test("centeredOrigin centers text for any angle", () => {
  const o = C.centeredOrigin(100, 100, 40, 10, 0);
  assert.deepEqual(o, { x: 80, y: 95 });
  const r = C.centeredOrigin(100, 100, 40, 10, 90);
  assert.ok(Math.abs(r.x - 105) < 1e-9 && Math.abs(r.y - 80) < 1e-9);
});

test("overlayRect flips to a bottom-left origin", () => {
  assert.deepEqual(C.overlayRect({ x: 0.1, y: 0.2, w: 0.5, h: 0.25 }, 200, 400), { x: 20, y: 220, w: 100, h: 100 });
});

test("fitImage fits, centers and honors orientation and margin", () => {
  const a = C.fitImage(1000, 500, { size: "a4", orientation: "auto", margin: 36 });
  assert.equal(a.pageW, 841.89);
  assert.ok(Math.abs(a.w - (841.89 - 72)) < 1e-6);
  assert.ok(Math.abs(a.y - (595.28 - a.h) / 2) < 1e-6);
  const p = C.fitImage(1000, 500, { size: "letter", orientation: "portrait", margin: 0 });
  assert.deepEqual([p.pageW, p.pageH, p.w, p.h], [612, 792, 612, 306]);
  const f = C.fitImage(400, 200, { size: "fit", margin: 10 });
  assert.deepEqual(f, { pageW: 320, pageH: 170, x: 10, y: 10, w: 300, h: 150 });
  const big = C.fitImage(4000, 3000, { size: "fit" });
  assert.ok(Math.abs(big.pageW - 842) < 1e-9);
});

test("jpegOrientation reads EXIF in both byte orders", () => {
  const exif = (le, val) => {
    const tiff = le
      ? [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, val, 0, 0, 0, 0, 0, 0, 0]
      : [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, val, 0, 0, 0, 0, 0, 0];
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    const len = body.length + 2;
    return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...body, 0xff, 0xda, 0, 2]);
  };
  assert.equal(C.jpegOrientation(exif(true, 6)), 6);
  assert.equal(C.jpegOrientation(exif(false, 3)), 3);
  assert.equal(C.jpegOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2])), 1);
  assert.equal(C.jpegOrientation(new Uint8Array([1, 2, 3])), 1);
});

test("sniffType, formatBytes, baseName, hexToRgb", () => {
  assert.equal(C.sniffType(new TextEncoder().encode("%PDF-1.7")), "pdf");
  assert.equal(C.sniffType(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), "png");
  assert.equal(C.formatBytes(512), "512 B");
  assert.equal(C.formatBytes(1536), "1.5 KB");
  assert.equal(C.formatBytes(3 * 1024 * 1024), "3.0 MB");
  assert.equal(C.baseName("Lab report.final.PDF"), "Lab report.final");
  assert.equal(C.baseName("a:b?.pdf"), "a-b-");
  assert.deepEqual(C.hexToRgb("#ff0000"), { r: 1, g: 0, b: 0 });
});

test("createDirty stays set until clear", () => {
  const d = C.createDirty();
  assert.equal(d.value, false);
  d.mark();
  d.mark();
  assert.equal(d.value, true);
  d.clear();
  assert.equal(d.value, false);
});

test("hasPendingOverlays and hasPendingForms ignore empty drafts", () => {
  const ov = new Map([["p1", [{ type: "text", text: "  " }]]]);
  assert.equal(C.hasPendingOverlays(ov), false);
  ov.get("p1").push({ type: "text", text: "Hello" });
  assert.equal(C.hasPendingOverlays(ov), true);
  assert.equal(C.hasPendingOverlays({ 0: [{ type: "image", png: 1 }] }), true);
  ov.get("p1").push({ type: "image", png: 1 });
  assert.equal(C.hasPendingOverlays(ov, "text"), true);
  assert.equal(C.hasPendingOverlays(ov, "image"), true);
  assert.equal(C.hasPendingOverlays(C.clearOverlaysOfType(ov, "text"), "text"), false);
  assert.equal(C.hasPendingOverlays(C.clearOverlaysOfType(ov, "text"), "image"), true);
  assert.equal(C.standardFontName("times", true, true), "TimesRomanBoldItalic");
  assert.equal(C.embeddedFontFile("dejavu", true), "DejaVuSans-Bold.ttf");
  assert.equal(C.embeddedFontFile("helvetica", true), null);
  assert.equal(C.hasPendingForms({}), false);
  assert.equal(C.hasPendingForms({ f: {} }), false);
  assert.equal(C.hasPendingForms({ f: { name: "Ada" } }), true);
});

test("idsFromRanges checks grid positions or a file's original pages", () => {
  const pages = [
    { id: "a1", src: "a", index: 0 },
    { id: "a2", src: "a", index: 1 },
    { id: "b1", src: "b", index: 0 },
    { id: "a3", src: "a", index: 2 },
    { id: "b3", src: "b", index: 2 },
  ];
  assert.deepEqual(C.idsFromRanges(pages, "1-2, 5").ids, ["a1", "a2", "b3"]);
  assert.deepEqual(C.idsFromRanges(pages, " 1 - 3 ,  5 ").ids, ["a1", "a2", "b1", "b3"]);
  assert.deepEqual(C.idsFromRanges(pages, "1-2, 3", { src: "a", count: 3 }).ids, ["a1", "a2", "a3"]);
  assert.deepEqual(C.idsFromRanges(pages, "3", { src: "b", count: 3 }).ids, ["b3"]);
  assert.match(C.idsFromRanges(pages, "2", { src: "b", count: 3 }).error, /None of those pages/);
  assert.match(C.idsFromRanges(pages, "9", { count: 5 }).error, /out of range/);
  assert.equal(C.shortLabel("quarterly-report.pdf", 14), "quarterly-rep…");
  assert.equal(C.shortLabel("notes.pdf"), "notes");
});

test("wrapLines breaks on width, newlines, and long words", () => {
  const em = (s) => [...String(s)].length * 10;
  assert.deepEqual(C.wrapLines("hello world", 80, em), ["hello", "world"]);
  assert.deepEqual(C.wrapLines("hello world", 200, em), ["hello world"]);
  assert.deepEqual(C.wrapLines("one\ntwo", 200, em), ["one", "two"]);
  assert.deepEqual(C.wrapLines("one\n\ntwo", 200, em), ["one", "", "two"]);
  assert.deepEqual(C.wrapLines("supercalifragilistic", 50, em), ["super", "calif", "ragil", "istic"]);
  assert.deepEqual(C.wrapLines("", 80, em), [""]);
  assert.deepEqual(C.wrapLines("Café ✓ yes", 80, em), ["Café ✓", "yes"]);
});

test("layoutTextBox aligns lines and maps onto a rotated page", () => {
  const base = { lines: ["AA", "B"], widths: [40, 20], x: 0.1, y: 0.1, w: 0.5, size: 14, vw: 200, vh: 800, pad: 0 };
  const left = C.layoutTextBox({ ...base, align: "left" });
  assert.equal(left.lines[0].x, 20);
  assert.equal(left.lines[1].x, 20);
  assert.equal(left.lines[0].y, 800 - 80 - 14);
  assert.equal(left.lines[1].y, 800 - 80 - 14 - 14 * 1.2);
  assert.equal(left.box.x, 20);
  assert.equal(left.box.w, 100);
  assert.equal(left.box.h, 2 * 14 * 1.2);
  const center = C.layoutTextBox({ ...base, align: "center" });
  assert.equal(center.lines[0].x, 50);
  assert.equal(center.lines[1].x, 60);
  const right = C.layoutTextBox({ ...base, align: "right" });
  assert.equal(right.lines[0].x, 80);
  assert.equal(right.lines[1].x, 100);
  const padded = C.layoutTextBox({ ...base, align: "right", pad: 4 });
  assert.equal(padded.lines[0].x, 20 + 100 - 4 - 40);
  assert.equal(C.textBoxHeight(2, 14, 1.2, 4), 2 * 14 * 1.2 + 8);

  const box = { width: 200, height: 400 };
  const vis = C.visualSize(90, box);
  const lay = C.layoutTextBox({ lines: ["Hi"], widths: [20], x: 0.1, y: 0.1, w: 0.5, size: 14, align: "left", vw: vis.w, vh: vis.h, pad: 0 });
  assert.deepEqual({ w: vis.w, h: vis.h }, { w: 400, h: 200 });
  assert.equal(lay.lines[0].x, 40);
  assert.equal(lay.lines[0].y, 200 - 20 - 14);
  const p = C.visualToPage(90, box, lay.lines[0].x, lay.lines[0].y);
  assert.equal(p.x, 200 - lay.lines[0].y);
  assert.equal(p.y, lay.lines[0].x);
});

test("isIOS spots iPhone and iPadOS but not desktop or Android", () => {
  assert.equal(C.isIOS("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "iPhone", 5), true);
  assert.equal(C.isIOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 5), true);
  assert.equal(C.isIOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 0), false);
  assert.equal(C.isIOS("Mozilla/5.0 (Linux; Android 14)", "Linux armv8l", 5), false);
});

test("fitPixels only scales down and keeps the aspect ratio", () => {
  assert.deepEqual(C.fitPixels(3000, 1500, 1200), { w: 1200, h: 600, scaled: true });
  assert.deepEqual(C.fitPixels(800, 600, 1200), { w: 800, h: 600, scaled: false });
  assert.ok(C.COMPRESS_PRESETS.small.maxPx < C.COMPRESS_PRESETS.balanced.maxPx);
  assert.ok(C.COMPRESS_PRESETS.balanced.quality < C.COMPRESS_PRESETS.high.quality);
  assert.equal(C.sizeChange(2_000_000, 500_000), "1.9 MB → 488 KB (−75%)");
  assert.equal(C.sizeChange(1000, 1000), "1000 B → 1000 B");
});

test("annFromDrag builds boxes and ignores tiny drags", () => {
  assert.equal(C.annFromDrag("rect", [[0.2, 0.2], [0.203, 0.2]]), null);
  const r = C.annFromDrag("rect", [[0.5, 0.4], [0.2, 0.1]]);
  assert.deepEqual([r.x, r.y].map((v) => +v.toFixed(3)), [0.2, 0.1]);
  assert.deepEqual([r.w, r.h].map((v) => +v.toFixed(3)), [0.3, 0.3]);
  const line = C.annFromDrag("arrow", [[0.1, 0.5], [0.4, 0.5]]);
  assert.ok(line.h >= 0.02, "flat line gets a minimum height");
  const abs = C.annPoints(line).map((p) => p.map((v) => +v.toFixed(6)));
  assert.deepEqual(abs, [[0.1, 0.5], [0.4, 0.5]]);
  const moved = { ...line, x: line.x + 0.1 };
  assert.ok(Math.abs(C.annPoints(moved)[1][0] - 0.5) < 1e-9, "moving shifts points with the box");
  const pen = C.annFromDrag("pen", [[0.1, 0.1], [0.1001, 0.1], [0.2, 0.2], [0.3, 0.1]]);
  assert.equal(pen.pts.length, 3, "near-duplicate points are thinned");
});

test("arrowHead and annPaths produce the expected geometry", () => {
  const [a, b] = C.arrowHead(0, 0, 100, 0, 10, 30);
  assert.ok(a[0] < 100 && b[0] < 100);
  assert.ok(Math.abs(a[1] + b[1]) < 1e-9, "barbs are symmetric");
  const it = { kind: "arrow", ...C.annBox([[0.1, 0.1], [0.5, 0.1]]), width: 2 };
  const paths = C.annPaths(it, 600, 800);
  assert.equal(paths.length, 2);
  assert.ok(Math.abs(paths[0].pts[1][0] - 300) < 1e-6 && Math.abs(paths[0].pts[1][1] - 80) < 1e-6);
  const el = C.annPaths({ kind: "ellipse", x: 0, y: 0, w: 0.5, h: 0.5 }, 100, 100)[0];
  assert.equal(el.closed, true);
  assert.ok(el.pts.every(([x, y]) => Math.abs(Math.hypot(x - 25, y - 25) - 25) < 1e-6));
  assert.equal(C.hasPendingOverlays(new Map([["p", [{ type: "ann", kind: "pen" }]]]), "ann"), true);
});

test("textMatchQuads finds each match inside a text item", () => {
  const item = { str: "Total due: 40, due today", transform: [12, 0, 0, 12, 100, 500], width: 240, height: 12 };
  const quads = C.textMatchQuads(item, "DUE");
  assert.equal(quads.length, 2);
  const xs = quads[0].map((p) => p[0]);
  assert.ok(Math.min(...xs) < 160 && Math.max(...xs) > 180, "first match spans the word " + xs);
  const ys = quads[0].map((p) => p[1]);
  assert.ok(Math.min(...ys) < 500 && Math.max(...ys) > 509, "box covers ascenders and descenders");
  assert.deepEqual(C.textMatchQuads(item, "zzz"), []);
  assert.deepEqual(C.fractionBox([[10, 20], [60, 40]], 100, 200), { x: 0.1, y: 0.1, w: 0.5, h: 0.1 });
});

test("visualRectToBox maps visual fractions to user space for rotated pages", () => {
  const box = { x: 0, y: 0, width: 600, height: 800 };
  assert.deepEqual(C.visualRectToBox(0, box, { x: 0.1, y: 0.1, w: 0.5, h: 0.25 }), { x: 60, y: 520, width: 300, height: 200 });
  const r = C.visualRectToBox(90, box, { x: 0, y: 0, w: 0.5, h: 0.5 });
  assert.deepEqual([r.width, r.height], [300, 400]);
  assert.deepEqual(C.visualRectToBox(0, { x: 50, y: 50, width: 600, height: 800 }, { x: 0, y: 0, w: 1, h: 1 }), { x: 50, y: 50, width: 600, height: 800 });
});

test("targetSize and resizePlan fit and center content", () => {
  assert.deepEqual(C.targetSize("a4", 612, 792), { w: 595.28, h: 841.89 });
  assert.deepEqual(C.targetSize("letter", 792, 612), { w: 792, h: 612 });
  assert.deepEqual(C.targetSize("custom", 1, 1, { w: 5, h: 7 }), { w: 360, h: 504 });
  assert.equal(C.targetSize("custom", 1, 1, { w: 0, h: 7 }), null);
  const fit = C.resizePlan(0, { x: 0, y: 0, width: 612, height: 792 }, 612, 1008, "fit");
  assert.deepEqual([fit.s, fit.ty], [1, 108]);
  const center = C.resizePlan(0, { x: 10, y: 0, width: 300, height: 300 }, 600, 600, "center");
  assert.deepEqual([center.s, center.tx, center.ty], [1, 140, 150]);
  const rot = C.resizePlan(90, { x: 0, y: 0, width: 612, height: 792 }, 1008, 612, "fit");
  assert.deepEqual([rot.mw, rot.mh], [612, 1008]);
});

test("apMatrix maps an appearance box onto the annotation rect", () => {
  assert.deepEqual(C.apMatrix([0, 0, 100, 50], null, [200, 300, 300, 350]), [1, 0, 0, 1, 200, 300]);
  assert.deepEqual(C.apMatrix([0, 0, 10, 10], [1, 0, 0, 1, 0, 0], [0, 0, 20, 40]), [2, 0, 0, 4, 0, 0]);
  assert.deepEqual(C.apMatrix([0, 0, 10, 20], [0, 1, -1, 0, 0, 0], [0, 0, 20, 10]), [1, 0, 0, 1, 20, 0]);
});

test("toolGroups keeps the main tabs and moves the rest to the menu", () => {
  assert.deepEqual(C.MAIN_TOOLS, ["organize", "split", "text", "annotate", "sign", "compress"]);
  assert.equal(C.isMenuTool("redact"), true);
  assert.equal(C.isMenuTool("text"), false);
  assert.equal(C.isMenuTool("some-future-tool"), true);
});

test("needsUnicode flags characters outside the standard fonts", () => {
  assert.equal(C.needsUnicode("Plain text, café, “quotes” – €5"), false);
  assert.equal(C.needsUnicode("Done ✓"), true);
  assert.equal(C.needsUnicode("Привет"), true);
  assert.equal(C.needsUnicode(""), false);
});

test("expandTokens and hfSlots", () => {
  const v = { page: 3, total: 9, date: "May 1, 2026", file: "report" };
  assert.equal(C.expandTokens("{file} - Page {PAGE} of {total} ({date}) {other}", v), "report - Page 3 of 9 (May 1, 2026) {other}");
  assert.deepEqual(C.hfSlots({ header: { left: " {file} ", center: "", right: "x" }, footer: { center: "{page}" } }), [
    { pos: "top-left", template: "{file}" },
    { pos: "top-right", template: "x" },
    { pos: "bottom-center", template: "{page}" },
  ]);
});

test("clampOutlineLevels and outlineForPages", () => {
  assert.deepEqual(C.clampOutlineLevels([{ level: 2 }, { level: 1 }, { level: 4 }, { level: 0 }]).map((i) => i.level), [0, 1, 2, 0]);
  const pages = [{ id: "a" }, { id: "b" }];
  const out = C.outlineForPages(
    [{ title: " One ", pageId: "b", level: 1 }, { title: "Gone", pageId: "z" }, { title: "  ", pageId: "a" }, { title: "Two", pageId: "a" }],
    pages,
  );
  assert.deepEqual(out, [{ title: "One", page: 1, level: 1 }, { title: "Two", page: 0, level: 0 }]);
});
