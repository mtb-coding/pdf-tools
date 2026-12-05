import * as L from "./vendor/pdf-lib/pdf-lib.esm.min.js";
import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import { zipSync } from "./vendor/fflate/fflate.mjs";
import * as C from "./src/core.mjs";
import * as ops from "./src/pdfops.mjs";
import { loadFontFile, loadFontkit } from "./src/fontkit.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
const PDFJS_OPTS = {
  standardFontDataUrl: new URL("./vendor/pdfjs/standard_fonts/", import.meta.url).href,
  wasmUrl: new URL("./vendor/pdfjs/wasm/", import.meta.url).href,
  iccUrl: new URL("./vendor/pdfjs/iccs/", import.meta.url).href,
  isEvalSupported: false,
  enableXfa: false,
  verbosity: 0,
};
const FILE_COLORS = ["#c45d3e", "#3e8ec4", "#5a9a52", "#a35fc0", "#d39a2b", "#4aa3a0"];

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const icon = (name) => `<svg class="ic"><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
let seq = 0;
const uid = (p) => `${p}${(++seq).toString(36)}`;

const state = {
  files: new Map(), // id -> { id, name, size, bytes, pjs, pageCount, color }
  pages: [], // { id, src, index, rot }
  selected: new Set(),
  anchor: null,
  base: null,
  tool: "organize",
  overlays: new Map(), // page id -> overlay items
  signIndex: 0,
  formValues: {},
  meta: { title: "", author: "", subject: "", keywords: "" },
  outline: [], // { id, title, pageId, level }
};
let afterOpen = null; // tool to show once the files being chosen are open
const history = C.createHistory(40);
const dirty = C.createDirty();
const fieldCache = new Map();

// ---------- helpers ----------

let toastTimer;
function toast(msg, { error = false, busy = false } = {}) {
  const t = $("#toast");
  clearTimeout(toastTimer);
  t.className = `toast${error ? " error" : ""}`;
  t.innerHTML = `${busy ? '<span class="spin"></span>' : ""}<span>${esc(msg)}</span>`;
  t.hidden = false;
  if (!busy) toastTimer = setTimeout(() => (t.hidden = true), error ? 6500 : 3500);
}

async function run(label, fn) {
  if (document.body.classList.contains("busy")) return;
  document.body.classList.add("busy");
  toast(label, { busy: true });
  try {
    const msg = await fn();
    if (msg) toast(msg);
    else $("#toast").hidden = true;
  } catch (err) {
    if (!(err && err.userMessage)) console.error(err);
    toast(err && err.userMessage ? err.userMessage : `Something went wrong: ${err && err.message ? err.message : err}`, { error: true });
  } finally {
    document.body.classList.remove("busy");
  }
}

function userError(msg) {
  const e = new Error(msg);
  e.userMessage = msg;
  return e;
}

function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return blob.size;
}

const getBytes = async (src) => state.files.get(src).bytes;
const selectedIndices = () => state.pages.flatMap((p, i) => (state.selected.has(p.id) ? [i] : []));
const radio = (name) => ($(`input[name="${name}"]:checked`) || {}).value;
const outName = (suffix, ext = "pdf") => `${state.base || "document"}-${suffix}.${ext}`;

function canvasToBytes(canvas, type, quality) {
  return new Promise((resolve, reject) =>
    canvas.toBlob(async (b) => (b ? resolve(new Uint8Array(await b.arrayBuffer())) : reject(new Error("Canvas export failed"))), type, quality),
  );
}

async function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  return img;
}

// ---------- files ----------

async function registerPdf(name, bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), ...PDFJS_OPTS });
  const pjs = await task.promise;
  const id = uid("f");
  const file = { id, name, size: bytes.length, bytes, pjs, pageCount: pjs.numPages, color: FILE_COLORS[state.files.size % FILE_COLORS.length] };
  state.files.set(id, file);
  return file;
}

const pagesOf = (file) => Array.from({ length: file.pageCount }, (_, i) => ({ id: uid("p"), src: file.id, index: i, rot: 0 }));

function askPassword(name, retry) {
  const dlg = $("#pw-dialog");
  $("#pw-name").textContent = retry ? `Wrong password for ${name}. Try again.` : `${name} is locked.`;
  $("#pw-input").value = "";
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) =>
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok" ? $("#pw-input").value : null), { once: true }),
  );
}

// ---------- qpdf (encryption), loaded on first use ----------

let qpdfLoad = null;
function loadQpdf() {
  qpdfLoad ||= import("./vendor/qpdf/qpdf.mjs")
    .then(({ default: create }) =>
      create({ locateFile: () => new URL("./vendor/qpdf/qpdf.wasm", import.meta.url).href, noInitialRun: true, print: () => {}, printErr: () => {} }),
    )
    .catch((err) => {
      qpdfLoad = null;
      throw err;
    });
  return qpdfLoad;
}

async function qpdf(args, input) {
  const q = await loadQpdf();
  q.FS.writeFile("/in.pdf", input);
  try {
    const rc = q.callMain([...args, "/in.pdf", "/out.pdf"]);
    if (rc !== 0 && rc !== 3) throw new Error(`qpdf exited with ${rc}`); // 3 = warnings only
    return q.FS.readFile("/out.pdf");
  } finally {
    for (const f of ["/in.pdf", "/out.pdf"]) {
      try {
        q.FS.unlink(f);
      } catch {}
    }
  }
}

// A locked file is decrypted with qpdf. If qpdf can't load, it is rebuilt from page images.
async function openLocked(name, bytes) {
  let password = "";
  let retry = false;
  for (;;) {
    const task = pdfjs.getDocument({ data: bytes.slice(), password, ...PDFJS_OPTS });
    try {
      const pjs = await task.promise;
      try {
        const file = await registerPdf(name, await qpdf([`--password=${password}`, "--decrypt"], bytes));
        await task.destroy();
        file.unlocked = true;
        return file;
      } catch (err) {
        console.warn("qpdf unavailable, opening as images", err);
      }
      const items = [];
      for (let i = 1; i <= pjs.numPages; i++) {
        const page = await pjs.getPage(i);
        const base = page.getViewport({ scale: 1 });
        const canvas = await renderPage(page, Math.min(2, Math.sqrt(12e6 / (base.width * base.height))), page.rotate);
        items.push({ bytes: await canvasToBytes(canvas, "image/jpeg", 0.9), type: "jpg", page: { w: base.width, h: base.height } });
      }
      await task.destroy();
      const doc = await ops.imagesToDoc(L, items);
      const file = await registerPdf(name, await doc.save());
      file.locked = true;
      return file;
    } catch (err) {
      await task.destroy().catch(() => {});
      if (err && err.name === "PasswordException") {
        password = await askPassword(name, retry);
        retry = true;
        if (password === null) throw userError(`${name} was not opened. It needs a password.`);
        continue;
      }
      throw userError(`${name} could not be read. It may be damaged.`);
    }
  }
}

async function openPdf(name, bytes) {
  try {
    await L.PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (ops.isEncryptedError(err)) return openLocked(name, bytes);
    throw userError(`${name} could not be read. It may be damaged.`);
  }
  try {
    return await registerPdf(name, bytes);
  } catch {
    throw userError(`${name} could not be read. It may be damaged.`);
  }
}

function imageOptions() {
  return { size: $("#img-size").value, orientation: radio("img-orient"), margin: Number($("#img-margin").value) };
}

async function imagesToFile(list) {
  const items = [];
  for (const { file, bytes } of list) {
    const type = C.sniffType(bytes);
    let img;
    try {
      img = await loadImage(file);
    } catch {
      throw userError(`${file.name} can't be read in this browser. Save it as JPG or PNG.`);
    }
    if ((type === "jpg" && C.jpegOrientation(bytes) === 1) || type === "png") {
      items.push({ bytes, type, w: img.naturalWidth, h: img.naturalHeight });
      continue;
    }
    // Other formats, and JPEGs with an EXIF rotation, are redrawn upright as JPEG.
    const k = Math.min(1, 4000 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    items.push({ bytes: await canvasToBytes(canvas, "image/jpeg", 0.92), type: "jpg", w: canvas.width, h: canvas.height });
  }
  const doc = await ops.imagesToDoc(L, items, imageOptions());
  const name = list.length === 1 ? `${C.baseName(list[0].file.name)}.pdf` : "images.pdf";
  return registerPdf(name, await doc.save());
}

async function openFiles(fileList) {
  const list = [...fileList];
  if (!list.length) return;
  await run("Opening", async () => {
    const pdfs = [];
    const images = [];
    const problems = [];
    for (const file of list) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const type = C.sniffType(bytes);
      if (type === "pdf") pdfs.push({ file, bytes });
      else if (type !== "other" || file.type.startsWith("image/") || /\.(heic|heif|webp|gif|bmp)$/i.test(file.name)) images.push({ file, bytes });
      else problems.push(`${file.name} is not a PDF or an image.`);
    }
    const added = [];
    const notes = [];
    const nameFrom = (name) => {
      if (!state.pages.length && !added.length) state.base = C.baseName(name);
    };
    for (const { file, bytes } of pdfs) {
      try {
        const opened = await openPdf(file.name, bytes);
        const first = !state.pages.length && !added.length;
        nameFrom(file.name);
        if (opened.unlocked) notes.push(`${file.name} was unlocked.`);
        if (opened.locked) notes.push(`${file.name} is locked, so its pages were opened as images. Its text can't be selected.`);
        const fresh = pagesOf(opened);
        added.push(...fresh);
        if (first) await importInfo(opened, fresh);
      } catch (err) {
        problems.push(err.userMessage || err.message);
      }
    }
    if (images.length) {
      try {
        const file = await imagesToFile(images);
        nameFrom(images.length === 1 ? images[0].file.name : "images");
        added.push(...pagesOf(file));
      } catch (err) {
        problems.push(err.userMessage || err.message);
      }
    }
    if (added.length) {
      pushHistory();
      state.pages = [...state.pages, ...added];
      dirty.mark();
      render();
      if (added.length === state.pages.length) setSheet(false);
      if (afterOpen) {
        const tool = afterOpen;
        afterOpen = null;
        requestTool(tool);
      }
    }
    if (problems.length) throw userError([...problems, ...notes].join(" "));
    if (added.length) notes.push(`Added ${added.length} page${added.length === 1 ? "" : "s"}.`);
    return notes.join(" ");
  });
}

// ---------- history ----------

function pushHistory() {
  history.push({ pages: state.pages, selected: [...state.selected] });
}

function undo() {
  if (state.tool === "annotate" && popPendingMark()) return;
  const snap = history.pop();
  if (!snap) return;
  state.pages = snap.pages;
  state.selected = new Set(snap.selected);
  dirty.mark();
  render();
}

function commit(pages, selected = state.selected) {
  pushHistory();
  state.pages = pages;
  state.selected = new Set([...selected].filter((id) => pages.some((p) => p.id === id)));
  dirty.mark();
  render();
}

// Applies a change to the whole document and swaps in the result as one new file.
async function bake(stamp, opts = {}) {
  const doc = await ops.assemble(L, getBytes, state.pages, opts);
  if (stamp) await stamp(doc);
  await swapIn(await doc.save());
}

async function swapIn(bytes) {
  const keep = selectedIndices();
  const file = await registerPdf(`${state.base}.pdf`, bytes);
  pushHistory();
  const old = state.pages;
  state.pages = pagesOf(file).map((p, i) => (old.length === file.pageCount ? { ...p, id: old[i].id } : p));
  state.selected = new Set(keep.map((i) => state.pages[i] && state.pages[i].id).filter(Boolean));
  state.formValues = {};
  dirty.mark();
  render();
}

// ---------- thumbnails ----------

const thumbs = new Map(); // "src:index" -> object URL, or "" while rendering
const queue = [];
let active = 0;

async function renderPage(page, scale, rotation) {
  const vp = page.getViewport({ scale, rotation });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  await page.render({ canvas, viewport: vp }).promise;
  return canvas;
}

function requestThumb(p) {
  const key = `${p.src}:${p.index}`;
  if (thumbs.has(key)) return thumbs.get(key);
  thumbs.set(key, "");
  queue.push({ key, src: p.src, index: p.index });
  pump();
  return "";
}

function pump() {
  while (active < 2 && queue.length) {
    const job = queue.shift();
    active++;
    renderThumb(job)
      .catch((err) => console.error(err))
      .finally(() => {
        active--;
        pump();
      });
  }
}

async function renderThumb({ key, src, index }) {
  const file = state.files.get(src);
  if (!file) return;
  const page = await file.pjs.getPage(index + 1);
  const base = page.getViewport({ scale: 1 });
  const target = 200 * Math.min(2, window.devicePixelRatio || 1);
  const canvas = await renderPage(page, target / Math.max(base.width, base.height), page.rotate);
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  const url = URL.createObjectURL(blob);
  thumbs.set(key, url);
  for (const img of $$(`img[data-key="${key}"]`)) img.src = url;
}

// ---------- rendering ----------

const grid = $("#grid");
const thumbEls = new Map();

function makeThumb(p) {
  const el = document.createElement("div");
  el.className = "thumb";
  el.dataset.id = p.id;
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.innerHTML = `<div class="sheet"><img alt="" draggable="false"></div><div class="meta"><span class="src-chip" hidden><span class="dot"></span><span class="src-name"></span></span><span class="num"></span></div><span class="tick" aria-hidden="true">${icon("check")}</span>`;
  return el;
}

function renderGrid() {
  const multi = new Set(state.pages.map((p) => p.src)).size > 1;
  const live = new Set();
  state.pages.forEach((p, i) => {
    live.add(p.id);
    let el = thumbEls.get(p.id);
    if (!el) {
      el = makeThumb(p);
      thumbEls.set(p.id, el);
    }
    const img = el.querySelector("img");
    const key = `${p.src}:${p.index}`;
    if (img.dataset.key !== key) {
      img.dataset.key = key;
      const url = requestThumb(p);
      if (url) img.src = url;
      else img.removeAttribute("src");
    }
    img.style.transform = p.rot ? `rotate(${p.rot}deg)` : "";
    el.querySelector(".num").textContent = i + 1;
    const chip = el.querySelector(".src-chip");
    const file = state.files.get(p.src);
    chip.hidden = !multi;
    chip.querySelector(".dot").style.setProperty("--c", file.color);
    chip.querySelector(".src-name").textContent = C.shortLabel(file.name);
    const sel = state.selected.has(p.id);
    el.classList.toggle("sel", sel);
    el.setAttribute("aria-pressed", String(sel));
    el.setAttribute("aria-checked", String(sel));
    el.setAttribute("aria-label", `Page ${i + 1}${multi ? `, ${file.name}` : ""}${p.rot ? `, rotated ${p.rot} degrees` : ""}`);
    if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
  });
  for (const [id, el] of thumbEls) {
    if (!live.has(id)) {
      el.remove();
      thumbEls.delete(id);
    }
  }
}

function renderFiles() {
  const used = [...new Set(state.pages.map((p) => p.src))];
  const multi = used.length > 1;
  $("#files").innerHTML = used
    .map((id) => {
      const f = state.files.get(id);
      const ofFile = state.pages.filter((p) => p.src === id);
      const nSel = ofFile.filter((p) => state.selected.has(p.id)).length;
      const all = ofFile.length > 0 && nSel === ofFile.length;
      const some = nSel > 0 && !all;
      return `<span class="chip"><label class="chip-check"><input type="checkbox" data-check-src="${id}" ${all ? "checked" : ""} ${some ? "data-indeterminate" : ""} aria-label="Check all pages of ${esc(f.name)}"></label>${multi ? `<span class="dot" style="--c:${f.color}"></span>` : ""}<span class="name" title="${esc(f.name)}">${esc(f.name)}</span><span class="meta">${ofFile.length} p · ${C.formatBytes(f.size)}</span><button type="button" data-remove="${id}" aria-label="Remove ${esc(f.name)}">${icon("x")}</button></span>`;
    })
    .join("");
  for (const el of $$("[data-check-src]")) el.indeterminate = el.hasAttribute("data-indeterminate");
  const scope = $("#sel-scope");
  const cur = scope.value;
  scope.hidden = used.length <= 1;
  scope.innerHTML = `<option value="">All</option>` + used.map((id) => `<option value="${id}">${esc(state.files.get(id).name)}</option>`).join("");
  if ([...scope.options].some((o) => o.value === cur)) scope.value = cur;
}

function render() {
  const has = state.pages.length > 0;
  $("#start").hidden = has;
  document.body.classList.toggle("no-pdf", !has);
  syncPanelVisibility();
  $("#selbar").hidden = !has;
  $("#save").disabled = !has;
  $("#save").classList.toggle("dirty", dirty.value);
  $("#save .dirty-dot").hidden = !dirty.value;
  $("#save").title = dirty.value ? "Unsaved changes" : "Save all pages";
  $("#print").disabled = !has;
  syncUndo();
  const n = state.selected.size;
  $("#sel-count").textContent = `${state.pages.length} page${state.pages.length === 1 ? "" : "s"}${n ? ` · ${n} checked` : ""}`;
  $$("[data-act]").forEach((b) => (b.disabled = n === 0));
  $("#sel-none").hidden = n === 0;
  $("#export-checked").disabled = n === 0;
  $("#sel-export").hidden = n === 0;
  renderFiles();
  const editing = Boolean(OVERLAY_TOOLS[state.tool]) && has;
  grid.hidden = editing;
  $("#editor").hidden = !editing;
  $("#editor").classList.toggle("text-mode", state.tool === "text");
  $("#editor").classList.toggle("ann-mode", state.tool === "annotate");
  $("#editor").classList.toggle("draw-mode", Boolean(BOX_TOOLS[state.tool]));
  renderGrid();
  updateSplitInfo();
  if (editing) renderEditor();
  if (state.tool === "forms") renderForms();
  if (state.tool === "info") renderInfo();
}

// ---------- tools ----------

// With no PDF open the Organize actions are all disabled, so the panel is hidden.
function syncPanelVisibility() {
  document.body.classList.toggle("bare", !state.pages.length && state.tool === "organize");
}

function setTool(tool) {
  state.tool = tool;
  syncPanelVisibility();
  setSheet(true);
  for (const b of $$(".tools > [data-tool]")) b.setAttribute("aria-selected", String(b.dataset.tool === tool));
  for (const b of $$("[data-tool]", moreMenu)) b.setAttribute("aria-checked", String(b.dataset.tool === tool));
  const picked = C.isMenuTool(tool) && $(`[data-tool="${tool}"]`, moreMenu);
  moreBtn.classList.toggle("on", Boolean(picked));
  moreBtn.innerHTML = picked
    ? `${$("svg", picked).outerHTML}<span class="lbl-full">${esc(picked.textContent)}</span><span class="lbl-short">${esc(picked.dataset.short)}</span>`
    : `${icon("more")}<span>More</span>`;
  moreBtn.setAttribute("aria-label", picked ? `More tools, ${picked.textContent} open` : "More tools");
  for (const s of $$("[data-panel]")) s.hidden = s.dataset.panel !== tool;
  if (tool === "compress") $("#cmp-result").textContent = "";
  if (tool === "flatten") $("#fl-info").textContent = "";
  if (tool === "ocr") $("#ocr-info").textContent = "";
  if (tool === "headfoot") hfFocus = hfFocus || $("#hf-footer-center");
  if (OVERLAY_TOOLS[tool]) {
    const first = selectedIndices()[0];
    if (first !== undefined) state.signIndex = first;
  }
  render();
}

const moreBtn = $("#more-btn");
const moreMenu = $("#more-menu");

// Tools that use the page editor, and the overlay type each one owns.
const OVERLAY_TOOLS = { text: "text", annotate: "ann", sign: "image", redact: "redact", crop: "crop" };
// Editor tools whose marks are plain boxes drawn by dragging.
const BOX_TOOLS = { redact: "redact", crop: "crop" };
const PENDING_BODY = {
  text: "You have text that hasn't been applied yet.",
  annotate: "You have marks that haven't been applied yet.",
  sign: "You have a signature that hasn't been applied yet.",
  forms: "You have form answers that haven't been applied yet.",
  redact: "You have areas marked for redaction that haven't been applied yet.",
  crop: "You have a crop area that hasn't been applied yet.",
};

function pendingKind() {
  const type = OVERLAY_TOOLS[state.tool];
  if (type && C.hasPendingOverlays(state.overlays, type)) return state.tool;
  if (state.tool === "forms" && C.hasPendingForms(state.formValues)) return "forms";
  return null;
}

function unsaved() {
  return dirty.value || Boolean(pendingKind());
}

function ask(title, body, actions) {
  const dlg = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-body").textContent = body;
  const box = $("#confirm-actions");
  box.innerHTML = actions.map((a) => `<button class="btn${a.primary ? " primary" : ""}" type="button" data-v="${esc(a.value)}">${esc(a.label)}</button>`).join("");
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      dlg.close();
      resolve(v);
    };
    box.onclick = (e) => {
      const b = e.target.closest("button");
      if (b) finish(b.dataset.v);
    };
    const onCancel = (e) => {
      e.preventDefault();
      finish("cancel");
    };
    const onBack = (e) => {
      if (e.target === dlg) finish("cancel");
    };
    dlg.addEventListener("cancel", onCancel, { once: true });
    dlg.addEventListener("click", onBack, { once: true });
    dlg.showModal();
    (box.querySelector(".primary") || box.querySelector("button"))?.focus();
  });
}

async function requestTool(tool) {
  if (tool === state.tool) return;
  const kind = pendingKind();
  if (kind) {
    const choice = await ask("Apply changes?", PENDING_BODY[kind], [
      { label: "Cancel", value: "cancel" },
      { label: "Discard", value: "discard" },
      { label: "Apply", value: "apply", primary: true },
    ]);
    if (choice === "cancel") return;
    if (choice === "apply") {
      const job = { text: doText, annotate: doAnnotate, sign: doSign, forms: doForms, redact: doRedact, crop: doCrop }[kind];
      await run(kind === "forms" ? "Filling form" : "Applying", job);
      if (pendingKind()) return;
    } else if (kind === "forms") {
      state.formValues = {};
    } else {
      state.overlays = C.clearOverlaysOfType(state.overlays, OVERLAY_TOOLS[kind]);
      activeOv = null;
    }
  }
  setTool(tool);
}

function needPages() {
  if (!state.pages.length) throw userError("Open a PDF first.");
}

function splitGroups() {
  const n = state.pages.length;
  const mode = radio("split-mode");
  if (mode === "selected") {
    const sel = selectedIndices();
    return sel.length ? { groups: [sel], single: true } : { error: "Select pages first." };
  }
  if (mode === "each") return { groups: C.chunk(n, 1) };
  if (mode === "every") {
    const k = Math.floor(Number($("#split-n").value));
    return k >= 1 ? { groups: C.chunk(n, k) } : { error: "Enter a number of pages." };
  }
  return C.parseRanges($("#split-ranges").value, n);
}

function updateSplitInfo() {
  const mode = radio("split-mode");
  for (const el of $$("[data-when]")) el.hidden = el.dataset.when !== mode;
  const info = $("#split-info");
  if (!state.pages.length) {
    info.textContent = "";
    return;
  }
  const r = splitGroups();
  info.classList.toggle("error", Boolean(r.error) && !(mode === "ranges" && !$("#split-ranges").value.trim()));
  info.textContent = r.error ? (mode === "ranges" && !$("#split-ranges").value.trim() ? "" : r.error) : r.single ? `${r.groups[0].length} pages in one PDF` : `${r.groups.length} PDF${r.groups.length === 1 ? "" : "s"}`;
}

async function doSplit() {
  needPages();
  const r = splitGroups();
  if (r.error) throw userError(r.error);
  const doc = await ops.assemble(L, getBytes, state.pages);
  const parts = await ops.splitDoc(L, doc, r.groups);
  if (r.single) {
    const size = download(parts[0], outName("extract"), "application/pdf");
    return `Saved ${outName("extract")} (${C.formatBytes(size)})`;
  }
  if (parts.length === 1) {
    const name = outName(C.groupLabel(r.groups[0]));
    download(parts[0], name, "application/pdf");
    return `Saved ${name}`;
  }
  const entries = {};
  parts.forEach((bytes, i) => {
    let name = outName(C.groupLabel(r.groups[i]));
    if (entries[name]) name = outName(`${C.groupLabel(r.groups[i])}-${i + 1}`);
    entries[name] = [bytes, { level: 0 }];
  });
  const size = download(zipSync(entries), outName("split", "zip"), "application/zip");
  return `Saved ${parts.length} PDFs in ${outName("split", "zip")} (${C.formatBytes(size)})`;
}

async function doToImages() {
  needPages();
  const fmt = radio("img-format");
  const scale = Number(radio("img-scale"));
  const idx = radio("img-pages") === "selected" ? selectedIndices() : state.pages.map((_, i) => i);
  if (!idx.length) throw userError("Select pages first.");
  const type = fmt === "png" ? "image/png" : "image/jpeg";
  const out = [];
  for (const i of idx) {
    const p = state.pages[i];
    const page = await state.files.get(p.src).pjs.getPage(p.index + 1);
    const base = page.getViewport({ scale: 1 });
    // Stay under the 16.7 MP canvas limit in iOS Safari.
    const s = Math.min(scale, Math.sqrt(16e6 / (base.width * base.height)));
    const canvas = await renderPage(page, s, (page.rotate + p.rot) % 360);
    if (fmt === "jpg") {
      const flat = document.createElement("canvas");
      flat.width = canvas.width;
      flat.height = canvas.height;
      const ctx = flat.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, flat.width, flat.height);
      ctx.drawImage(canvas, 0, 0);
      out.push([`${state.base}-p${i + 1}.jpg`, await canvasToBytes(flat, type, 0.92)]);
    } else {
      out.push([`${state.base}-p${i + 1}.png`, await canvasToBytes(canvas, type)]);
    }
  }
  if (out.length === 1) {
    download(out[0][1], out[0][0], type);
    return `Saved ${out[0][0]}`;
  }
  const entries = Object.fromEntries(out.map(([n, b]) => [n, [b, { level: 0 }]]));
  const size = download(zipSync(entries), outName("images", "zip"), "application/zip");
  return `Saved ${out.length} images in ${outName("images", "zip")} (${C.formatBytes(size)})`;
}

async function doNumbers() {
  needPages();
  const opts = {
    pos: radio("num-pos"),
    format: $("#num-format").value,
    start: Math.floor(Number($("#num-start").value) || 0),
    size: Math.min(48, Math.max(6, Number($("#num-size").value) || 11)),
    skipFirst: $("#num-skip").checked,
    font: $("#num-font").value,
    ...(await fontPack($("#num-font").value)),
  };
  await bake((doc) => ops.stampNumbers(L, doc, opts));
  return "Page numbers added";
}

async function doWatermark() {
  needPages();
  const text = $("#wm-text").value.trim();
  if (!text) throw userError("Enter watermark text.");
  let only = null;
  if (radio("wm-pages") === "selected") {
    only = selectedIndices();
    if (!only.length) throw userError("Select pages first.");
  }
  const opts = {
    text,
    size: Number($("#wm-size").value),
    opacity: Number($("#wm-op").value) / 100,
    angle: Number($("#wm-angle").value),
    color: $("#wm-color").value,
    only,
    font: $("#wm-font").value,
    ...(await fontPack($("#wm-font").value, true)),
  };
  await bake((doc) => ops.stampWatermark(L, doc, opts));
  return "Watermark added";
}

/** Assembles `pages` for export and adds the document info and bookmarks. */
async function assembleOut(pages) {
  const doc = await ops.assemble(L, getBytes, pages);
  ops.applyDocInfo(L, doc, state.meta, C.outlineForPages(state.outline, pages));
  return doc;
}

async function doSave() {
  needPages();
  const doc = await assembleOut(state.pages);
  const name = outName("edited");
  const size = download(await doc.save(), name, "application/pdf");
  dirty.clear();
  render();
  return `Saved ${name} (${C.formatBytes(size)})`;
}

async function doPrint() {
  needPages();
  const doc = await assembleOut(state.pages);
  const name = outName("print");
  const blob = new Blob([await doc.save()], { type: "application/pdf" });
  if (C.isIOS(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)) {
    const file = new File([blob], name, { type: "application/pdf" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return "";
      } catch (err) {
        if (err && err.name === "AbortError") return "";
      }
    }
    // Opening the file shows the PDF preview, which also has Share and Print.
    download(blob, name, "application/pdf");
    return "Tap Share, then Print.";
  }
  const url = URL.createObjectURL(blob);
  $("#print-frame")?.remove();
  const frame = document.createElement("iframe");
  frame.id = "print-frame";
  frame.title = "Print";
  frame.className = "print-frame";
  frame.src = url;
  frame.addEventListener("load", () => {
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
      frame.dataset.printed = "1";
    } catch {
      window.open(url, "_blank");
    }
  }, { once: true });
  document.body.append(frame);
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  return "Opening print";
}

/** Browser JPEG encoder for ops.compressImages. */
async function encodeJpeg(img, { maxPx, quality }) {
  let source;
  if (img.kind === "jpeg") {
    source = await createImageBitmap(new Blob([img.bytes], { type: "image/jpeg" }));
  } else {
    const n = img.width * img.height;
    const rgba = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
      const j = i * 4;
      if (img.comps === 3) {
        rgba[j] = img.bytes[i * 3];
        rgba[j + 1] = img.bytes[i * 3 + 1];
        rgba[j + 2] = img.bytes[i * 3 + 2];
      } else {
        rgba[j] = rgba[j + 1] = rgba[j + 2] = img.bytes[i];
      }
      rgba[j + 3] = 255;
    }
    source = await createImageBitmap(new ImageData(rgba, img.width, img.height));
  }
  const fit = C.fitPixels(source.width, source.height, maxPx);
  const canvas = document.createElement("canvas");
  canvas.width = fit.w;
  canvas.height = fit.h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, fit.w, fit.h);
  ctx.drawImage(source, 0, 0, fit.w, fit.h);
  source.close?.();
  return { bytes: await canvasToBytes(canvas, "image/jpeg", quality), width: fit.w, height: fit.h };
}

async function doCompress() {
  needPages();
  const preset = C.COMPRESS_PRESETS[radio("cmp-preset")] || C.COMPRESS_PRESETS.balanced;
  const doc = await ops.assemble(L, getBytes, state.pages);
  const before = (await doc.save()).length;
  const r = await ops.compressImages(L, doc, preset, encodeJpeg);
  const bytes = r.changed ? await doc.save() : null;
  const info = $("#cmp-result");
  if (!bytes || bytes.length >= before) {
    info.textContent = `${C.formatBytes(before)}. No images could be made smaller.`;
    return "No change";
  }
  await swapIn(bytes);
  info.textContent = C.sizeChange(before, bytes.length);
  return `Compressed: ${info.textContent}`;
}

async function doExportChecked() {
  needPages();
  const sel = selectedIndices();
  if (!sel.length) throw userError("Check pages first.");
  const doc = await assembleOut(sel.map((i) => state.pages[i]));
  const name = outName("checked");
  const size = download(await doc.save(), name, "application/pdf");
  return `Saved ${name} (${C.formatBytes(size)})`;
}

function applySelRanges() {
  const text = $("#sel-ranges").value;
  const src = $("#sel-scope").value || null;
  const count = src ? state.files.get(src).pageCount : state.pages.length;
  const r = C.idsFromRanges(state.pages, text, { src, count });
  const info = $("#sel-range-info");
  if (r.error) {
    info.textContent = r.error;
    info.classList.add("error");
    return;
  }
  info.textContent = "";
  info.classList.remove("error");
  for (const id of r.ids) state.selected.add(id);
  render();
}

// ---------- page grid interaction ----------

function toggle(id, shift) {
  if (shift && state.anchor) {
    for (const r of C.rangeIds(state.pages, state.anchor, id)) state.selected.add(r);
  } else if (state.selected.has(id)) {
    state.selected.delete(id);
  } else {
    state.selected.add(id);
  }
  state.anchor = id;
  render();
}

function act(kind) {
  const ids = [...state.selected];
  if (!ids.length) return;
  if (kind === "rotl") commit(C.rotatePages(state.pages, ids, -90));
  else if (kind === "rotr") commit(C.rotatePages(state.pages, ids, 90));
  else if (kind === "del") commit(C.deletePages(state.pages, ids), []);
  else if (kind === "dup") {
    const r = C.duplicatePages(state.pages, ids, () => uid("p"));
    commit(r.pages, r.added);
  }
}

let drag = null;

function dragStart() {
  drag.started = true;
  const ids = state.selected.has(drag.id) ? state.pages.filter((p) => state.selected.has(p.id)).map((p) => p.id) : [drag.id];
  drag.ids = ids;
  for (const id of ids) thumbEls.get(id).classList.add("dragging");
  const ghost = document.createElement("div");
  ghost.className = "ghost";
  const src = drag.el.querySelector("img").src;
  ghost.innerHTML = `${src ? `<img src="${src}" alt="">` : ""}${ids.length > 1 ? `<b>${ids.length}</b>` : ""}`;
  document.body.append(ghost);
  drag.ghost = ghost;
  drag.bar = document.createElement("div");
  drag.bar.className = "insert-bar";
  drag.bar.hidden = true;
  grid.append(drag.bar);
  document.body.classList.add("dragging-pages");
  try {
    grid.setPointerCapture(drag.pointerId);
  } catch {}
  if (navigator.vibrate) navigator.vibrate(8);
  dragMove(drag.lastX, drag.lastY);
  scrollLoop();
}

function dragMove(x, y) {
  drag.lastX = x;
  drag.lastY = y;
  drag.ghost.style.left = `${x}px`;
  drag.ghost.style.top = `${y}px`;
  const hit = document.elementFromPoint(x, y);
  const target = hit && hit.closest(".thumb");
  if (!target || target === drag.bar) return;
  const r = target.getBoundingClientRect();
  const before = x < r.left + r.width / 2;
  const i = state.pages.findIndex((p) => p.id === target.dataset.id);
  drag.insertAt = i + (before ? 0 : 1);
  const g = grid.getBoundingClientRect();
  drag.bar.hidden = false;
  drag.bar.style.left = `${(before ? r.left - 7 : r.right + 3) - g.left}px`;
  drag.bar.style.top = `${r.top - g.top + 8}px`;
  drag.bar.style.height = `${r.height - 16}px`;
}

function scrollLoop() {
  if (!drag || !drag.started) return;
  const edge = 70;
  const y = drag.lastY;
  const dy = y < edge ? -12 : y > window.innerHeight - edge ? 12 : 0;
  if (dy) {
    window.scrollBy(0, dy);
    dragMove(drag.lastX, drag.lastY);
  }
  requestAnimationFrame(scrollLoop);
}

function dragEnd(drop) {
  const d = drag;
  drag = null;
  clearTimeout(d.timer);
  if (!d.started) return;
  d.ghost.remove();
  d.bar.remove();
  document.body.classList.remove("dragging-pages");
  for (const id of d.ids) thumbEls.get(id)?.classList.remove("dragging");
  if (drop && d.insertAt !== undefined) {
    const moved = C.movePages(state.pages, d.ids, d.insertAt);
    if (moved.some((p, i) => p !== state.pages[i])) commit(moved);
  }
}

grid.addEventListener("pointerdown", (e) => {
  const el = e.target.closest(".thumb");
  if (!el || e.button > 0 || drag) return;
  drag = { id: el.dataset.id, el, x0: e.clientX, y0: e.clientY, lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId, touch: e.pointerType !== "mouse", started: false, shift: e.shiftKey || e.metaKey || e.ctrlKey };
  if (drag.touch) drag.timer = setTimeout(() => drag && !drag.started && dragStart(), 320);
});
window.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const dist = Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0);
  drag.lastX = e.clientX;
  drag.lastY = e.clientY;
  if (!drag.started) {
    if (!drag.touch && dist > 6) dragStart();
    else if (drag.touch && dist > 10) dragEnd(false);
    return;
  }
  dragMove(e.clientX, e.clientY);
});
window.addEventListener("pointerup", (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const tap = !drag.started;
  const { id, shift } = drag;
  dragEnd(true);
  if (tap) toggle(id, shift || e.shiftKey);
});
window.addEventListener("pointercancel", () => drag && dragEnd(false));
// Once a drag starts, stop the page from scrolling under the finger.
document.addEventListener("touchmove", (e) => drag && drag.started && e.preventDefault(), { passive: false });
grid.addEventListener("contextmenu", (e) => e.target.closest(".thumb") && e.preventDefault());

grid.addEventListener("keydown", (e) => {
  const el = e.target.closest(".thumb");
  if (!el) return;
  const i = state.pages.findIndex((p) => p.id === el.dataset.id);
  if (e.key === " " || e.key === "Enter") {
    e.preventDefault();
    toggle(el.dataset.id, e.shiftKey);
  } else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault();
    const ids = state.selected.has(el.dataset.id) ? [...state.selected] : [el.dataset.id];
    commit(C.movePages(state.pages, ids, e.key === "ArrowLeft" ? Math.max(0, i - 1) : i + 2));
    thumbEls.get(el.dataset.id)?.focus();
  } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    grid.children[i + (e.key === "ArrowLeft" ? -1 : 1)]?.focus();
  }
});

// ---------- sign editor ----------

const stage = $("#stage");
const layer = $("#layer");
let editorToken = 0;
let activeOv = null;
let pageFrame = null; // { vw, vh } of the page in the editor, in points

const currentPage = () => state.pages[Math.min(state.signIndex, state.pages.length - 1)];
const itemsFor = (p) => {
  if (!state.overlays.has(p.id)) state.overlays.set(p.id, []);
  return state.overlays.get(p.id);
};

async function renderEditor() {
  const token = ++editorToken;
  state.signIndex = Math.max(0, Math.min(state.signIndex, state.pages.length - 1));
  const p = currentPage();
  $("#sign-page").textContent = `Page ${state.signIndex + 1} of ${state.pages.length}`;
  $("#sign-prev").disabled = state.signIndex === 0;
  $("#sign-next").disabled = state.signIndex >= state.pages.length - 1;
  const page = await state.files.get(p.src).pjs.getPage(p.index + 1);
  if (token !== editorToken) return;
  const rotation = (page.rotate + p.rot) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  const avail = Math.min($("#editor").clientWidth || 600, 900);
  const cssW = Math.max(200, avail);
  const k = cssW / base.width;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = await renderPage(page, k * dpr, rotation);
  if (token !== editorToken) return;
  const shown = $("#sign-canvas");
  shown.width = canvas.width;
  shown.height = canvas.height;
  shown.getContext("2d").drawImage(canvas, 0, 0);
  shown.style.width = `${cssW}px`;
  shown.style.height = `${(cssW * base.height) / base.width}px`;
  stage.style.setProperty("--k", k);
  pageFrame = { vw: base.width, vh: base.height, pageId: p.id };
  renderOverlays();
}

function styleText(el, it) {
  el.style.setProperty("--size", it.size);
  el.style.setProperty("--color", it.color);
  el.style.setProperty("--ff", C.cssFontFamily(it.font));
  el.style.setProperty("--fw", it.bold ? "700" : "400");
  el.style.setProperty("--fs", it.italic && C.TEXT_FONTS[it.font]?.italic ? "italic" : "normal");
  el.style.setProperty("--ta", it.align || "left");
  el.style.setProperty("--bgbox", it.background ? "#fff" : "transparent");
  el.style.setProperty("--pad", it.background ? "0.12em 0.28em" : "0");
}

function renderOverlays() {
  const p = currentPage();
  const kind = OVERLAY_TOOLS[state.tool] || "text";
  layer.innerHTML = "";
  for (const it of itemsFor(p).filter((o) => o.type === kind)) {
    const el = document.createElement("div");
    const extra = it.type === "image" ? " img" : it.type === "ann" ? ` ann${it.kind === "note" ? " note" : ""}` : BOX_TOOLS[it.type] ? ` box ${it.type}` : "";
    el.className = `ov${extra}${it.id === activeOv ? " on" : ""}`;
    el.dataset.oid = it.id;
    el.style.left = `${it.x * 100}%`;
    el.style.top = `${it.y * 100}%`;
    el.style.width = `${it.w * 100}%`;
    if (it.type === "image") {
      el.style.height = `${it.h * 100}%`;
      el.innerHTML = `<img src="${it.url}" alt="">`;
    } else if (BOX_TOOLS[it.type]) {
      el.style.height = `${it.h * 100}%`;
    } else if (it.type === "ann" && it.kind !== "note") {
      el.style.height = `${it.h * 100}%`;
      el.innerHTML = markSvg(it);
    } else if (it.type === "ann") {
      el.innerHTML = `<div class="ov-text" contenteditable="true" spellcheck="false"></div>`;
      el.firstElementChild.textContent = it.text;
      el.style.setProperty("--note", it.color);
    } else {
      el.innerHTML = `<div class="ov-text" contenteditable="true" spellcheck="false"></div>`;
      const box = el.firstElementChild;
      box.textContent = it.text;
      styleText(box, it);
    }
    el.insertAdjacentHTML("beforeend", `<span class="ov-handle ov-move" aria-hidden="true">${icon("move")}</span>`);
    el.insertAdjacentHTML("beforeend", `<span class="ov-handle ov-size" aria-hidden="true">${icon("resize")}</span>`);
    el.insertAdjacentHTML("beforeend", `<button type="button" class="ov-handle ov-del" aria-label="Remove">${icon("x")}</button>`);
    layer.append(el);
  }
  syncProps();
  syncUndo();
}

// ---------- annotate ----------

const MARK_COLORS = { highlight: "#ffd84d", note: "#ffe36e", default: "#d0402f" };
const markColors = {};
const markKind = () => radio("ann-kind") || "highlight";
const markColor = (kind) => markColors[kind] || MARK_COLORS[kind] || MARK_COLORS.default;

function pathMarkup(path, it) {
  const d = path.pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)} ${y.toFixed(2)}`).join(" ") + (path.closed ? " Z" : "");
  if (it.kind === "highlight") return `<path d="${d}" fill="${esc(it.color)}" fill-opacity="0.4" style="mix-blend-mode:multiply"/>`;
  return `<path d="${d}" fill="none" stroke="${esc(it.color)}" stroke-width="${it.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/** SVG for a mark inside its own box, in page points so stroke widths match the PDF. */
function markSvg(it) {
  const W = it.w * pageFrame.vw;
  const H = it.h * pageFrame.vh;
  const local = { ...it, x: 0, y: 0, w: 1, h: 1 };
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${C.annPaths(local, W, H).map((pa) => pathMarkup(pa, it)).join("")}</svg>`;
}

function hasPendingMarks() {
  return state.tool === "annotate" && state.pages.length > 0 && itemsFor(currentPage()).some((o) => o.type === "ann");
}

function syncUndo() {
  $("#undo").disabled = history.size === 0 && !hasPendingMarks();
}

function popPendingMark() {
  if (!state.pages.length) return false;
  const list = itemsFor(currentPage());
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].type !== "ann") continue;
    list.splice(i, 1);
    activeOv = null;
    renderOverlays();
    return true;
  }
  return false;
}

function addMark(item) {
  const it = { id: uid("o"), type: "ann", color: markColor(item.kind), width: Number($("#ann-width").value) || 3, ...item };
  itemsFor(currentPage()).push(it);
  activeOv = it.id;
  renderOverlays();
  return it;
}

function addNote(x, y) {
  const it = addMark({ kind: "note", x: Math.min(x, 0.7), y, w: 0.28, h: 0.04, text: "", size: 11 });
  $(`.ov[data-oid="${it.id}"] .ov-text`, layer)?.focus();
}

function layerPoint(e) {
  const r = layer.getBoundingClientRect();
  return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))];
}

let markDraw = null;

/** The drag kind for the current tool, or null when a drag should not draw. */
function drawKind() {
  if (BOX_TOOLS[state.tool]) return state.tool;
  if (state.tool === "annotate" && markKind() !== "note") return markKind();
  return null;
}

function dragBox(pts) {
  const [x0, y0] = pts[0];
  const [x1, y1] = pts[pts.length - 1];
  const b = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
  return b.w >= 0.01 && b.h >= 0.01 ? b : null;
}

function addBox(type, b) {
  const list = itemsFor(currentPage());
  if (type === "crop") for (let i = list.length - 1; i >= 0; i--) if (list[i].type === "crop") list.splice(i, 1);
  const it = { id: uid("o"), type, ...b };
  list.push(it);
  activeOv = it.id;
  renderOverlays();
}

function drawPreview() {
  let svg = $(".ann-preview", layer);
  if (!svg) {
    layer.insertAdjacentHTML("beforeend", `<svg class="ann-preview" preserveAspectRatio="none"></svg>`);
    svg = $(".ann-preview", layer);
  }
  svg.setAttribute("viewBox", `0 0 ${pageFrame.vw} ${pageFrame.vh}`);
  if (BOX_TOOLS[markDraw.kind]) {
    const b = dragBox(markDraw.pts);
    const { vw, vh } = pageFrame;
    svg.innerHTML = b ? `<rect class="pv-${markDraw.kind}" x="${b.x * vw}" y="${b.y * vh}" width="${b.w * vw}" height="${b.h * vh}"/>` : "";
    return;
  }
  const item = C.annFromDrag(markDraw.kind, markDraw.pts, pageFrame.vw / pageFrame.vh);
  const it = item && { ...item, color: markColor(markDraw.kind), width: Number($("#ann-width").value) || 3 };
  svg.innerHTML = it ? C.annPaths(it, pageFrame.vw, pageFrame.vh).map((pa) => pathMarkup(pa, it)).join("") : "";
}

function syncMarkProps(it) {
  const kind = it ? it.kind : markKind();
  $("#ann-color").value = it ? it.color : markColor(kind);
  if (it && it.width) $("#ann-width").value = it.width;
  $("#ann-width-out").textContent = $("#ann-width").value;
}

function editMark() {
  const it = activeOv && findOv(activeOv);
  if (!it || it.type !== "ann") {
    markColors[markKind()] = $("#ann-color").value;
    return;
  }
  it.color = $("#ann-color").value;
  it.width = Number($("#ann-width").value) || 3;
  markColors[it.kind] = it.color;
  renderOverlays();
}

async function doAnnotate() {
  return applyOverlays("ann");
}

function findOv(id) {
  return itemsFor(currentPage()).find((o) => o.id === id);
}

function selectOv(id) {
  activeOv = id;
  for (const el of $$(".ov", layer)) el.classList.toggle("on", el.dataset.oid === id);
  syncProps();
}

function readTextStyle() {
  const font = $("#tx-font").value;
  const italicOk = Boolean(C.TEXT_FONTS[font]?.italic);
  return {
    font,
    bold: $("#tx-bold").getAttribute("aria-pressed") === "true",
    italic: italicOk && $("#tx-italic").getAttribute("aria-pressed") === "true",
    size: Math.min(72, Math.max(6, Number($("#tx-size").value) || 14)),
    color: $("#tx-color").value || "#1b1b1b",
    align: radio("tx-align") || "left",
    background: $("#tx-bg").checked,
  };
}

function writeTextStyle(it) {
  if (it) {
    $("#tx-font").value = it.font || "helvetica";
    $("#tx-bold").setAttribute("aria-pressed", String(Boolean(it.bold)));
    $("#tx-italic").setAttribute("aria-pressed", String(Boolean(it.italic)));
    $("#tx-size").value = it.size;
    $("#tx-color").value = it.color;
    for (const r of $$('input[name="tx-align"]')) r.checked = r.value === (it.align || "left");
    $("#tx-bg").checked = Boolean(it.background);
  }
  const font = $("#tx-font").value;
  const italicOk = Boolean(C.TEXT_FONTS[font]?.italic);
  $("#tx-italic").disabled = !italicOk;
  if (!italicOk) $("#tx-italic").setAttribute("aria-pressed", "false");
  if (font === "dejavu") loadFontkit().catch(() => {});
}

function syncProps() {
  const it = activeOv && findOv(activeOv);
  if (it && it.type === "text") writeTextStyle(it);
  else writeTextStyle(null);
  if (state.tool === "annotate") syncMarkProps(it && it.type === "ann" ? it : null);
}

function applyTextStyle() {
  const style = readTextStyle();
  const it = activeOv && findOv(activeOv);
  if (!it || it.type !== "text") return;
  Object.assign(it, style);
  const box = $(`.ov[data-oid="${it.id}"] .ov-text`, layer);
  if (box) styleText(box, it);
}

function addText(x, y) {
  const it = { id: uid("o"), type: "text", x, y, w: 0.45, h: 0.06, text: "", ...readTextStyle() };
  itemsFor(currentPage()).push(it);
  activeOv = it.id;
  renderOverlays();
  $(`.ov[data-oid="${it.id}"] .ov-text`, layer).focus();
}

let ovDrag = null;
let tapStart = null;
layer.addEventListener("pointerdown", (e) => {
  const el = e.target.closest(".ov");
  const kind = !el && e.button <= 0 && drawKind();
  if (kind) {
    if (activeOv) selectOv(null);
    e.preventDefault();
    markDraw = { kind, pts: [layerPoint(e)], id: e.pointerId };
    layer.setPointerCapture(e.pointerId);
    return;
  }
  if (!el) {
    tapStart = { x: e.clientX, y: e.clientY, id: e.pointerId };
    return;
  }
  const it = findOv(el.dataset.oid);
  if (!it) return;
  if (e.target.closest(".ov-del")) {
    e.preventDefault();
    const list = itemsFor(currentPage());
    list.splice(list.indexOf(it), 1);
    activeOv = null;
    renderOverlays();
    return;
  }
  selectOv(it.id);
  const resize = Boolean(e.target.closest(".ov-size"));
  if (e.target.closest(".ov-text")) return;
  e.preventDefault();
  const rect = layer.getBoundingClientRect();
  ovDrag = { it, el, resize, x0: e.clientX, y0: e.clientY, ox: it.x, oy: it.y, ow: it.w, oh: it.h, rect, id: e.pointerId };
  layer.setPointerCapture(e.pointerId);
});
layer.addEventListener("pointermove", (e) => {
  if (markDraw && e.pointerId === markDraw.id) {
    const pt = layerPoint(e);
    if (markDraw.kind === "pen") markDraw.pts.push(pt);
    else markDraw.pts = [markDraw.pts[0], pt];
    drawPreview();
    return;
  }
  if (!ovDrag || e.pointerId !== ovDrag.id) return;
  const { it, el, rect } = ovDrag;
  const dx = (e.clientX - ovDrag.x0) / rect.width;
  const dy = (e.clientY - ovDrag.y0) / rect.height;
  if (ovDrag.resize) {
    const w = Math.max(BOX_TOOLS[it.type] ? 0.01 : 0.08, Math.min(1 - it.x, ovDrag.ow + dx));
    it.w = w;
    el.style.width = `${it.w * 100}%`;
    if (it.type === "image") {
      it.h = (w * ovDrag.oh) / ovDrag.ow;
      el.style.height = `${it.h * 100}%`;
    } else if (it.type === "ann" && it.kind !== "note") {
      it.h = Math.max(0.01, Math.min(1 - it.y, ovDrag.oh + dy));
      el.style.height = `${it.h * 100}%`;
      el.querySelector("svg").outerHTML = markSvg(it);
    } else if (BOX_TOOLS[it.type]) {
      it.h = Math.max(0.01, Math.min(1 - it.y, ovDrag.oh + dy));
      el.style.height = `${it.h * 100}%`;
    }
  } else {
    const w = el.offsetWidth / rect.width;
    const h = el.offsetHeight / rect.height;
    it.x = Math.max(0, Math.min(1 - w, ovDrag.ox + dx));
    it.y = Math.max(0, Math.min(1 - h, ovDrag.oy + dy));
    el.style.left = `${it.x * 100}%`;
    el.style.top = `${it.y * 100}%`;
  }
});
const endOv = () => (ovDrag = null);
layer.addEventListener("pointerup", (e) => {
  if (markDraw && e.pointerId === markDraw.id) {
    const { kind, pts } = markDraw;
    markDraw = null;
    $(".ann-preview", layer)?.remove();
    if (BOX_TOOLS[kind]) {
      const b = dragBox(pts);
      if (b) addBox(kind, b);
      else if (activeOv) selectOv(null);
      return;
    }
    const item = C.annFromDrag(kind, pts, pageFrame.vw / pageFrame.vh);
    if (item) addMark(item);
    return;
  }
  endOv();
  if (!tapStart || tapStart.id !== e.pointerId) return;
  const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y);
  tapStart = null;
  if (moved > 8) return;
  if (activeOv) {
    selectOv(null);
    return;
  }
  if (state.tool === "annotate") {
    const [x, y] = layerPoint(e);
    addNote(x, y);
    return;
  }
  if (state.tool !== "text") return;
  const rect = layer.getBoundingClientRect();
  addText((e.clientX - rect.left) / rect.width, Math.max(0, (e.clientY - rect.top) / rect.height - 0.012));
});
layer.addEventListener("pointercancel", () => {
  markDraw = null;
  $(".ann-preview", layer)?.remove();
  endOv();
  tapStart = null;
});
layer.addEventListener("input", (e) => {
  const el = e.target.closest(".ov");
  const it = el && findOv(el.dataset.oid);
  if (!it) return;
  it.text = e.target.innerText.replace(/\n$/, "");
  if (!it.text) e.target.textContent = "";
});
layer.addEventListener("focusin", (e) => {
  const el = e.target.closest(".ov");
  if (el) selectOv(el.dataset.oid);
});

function onTextStyle() {
  writeTextStyle(null);
  applyTextStyle();
}
$("#tx-font").addEventListener("change", onTextStyle);
$("#tx-size").addEventListener("input", onTextStyle);
$("#tx-color").addEventListener("input", onTextStyle);
$("#tx-bg").addEventListener("change", onTextStyle);
for (const r of $$('input[name="tx-align"]')) r.addEventListener("change", onTextStyle);
$("#tx-bold").addEventListener("click", () => {
  const on = $("#tx-bold").getAttribute("aria-pressed") !== "true";
  $("#tx-bold").setAttribute("aria-pressed", String(on));
  applyTextStyle();
});
$("#tx-italic").addEventListener("click", () => {
  if ($("#tx-italic").disabled) return;
  const on = $("#tx-italic").getAttribute("aria-pressed") !== "true";
  $("#tx-italic").setAttribute("aria-pressed", String(on));
  applyTextStyle();
});

async function fontPackFor(files) {
  if (!files.size) return {};
  const fontFiles = {};
  for (const name of files) fontFiles[name] = await loadFontFile(name);
  return { fontkit: await loadFontkit(), fontFiles };
}

/** Font data for a tool's font choice, or nothing for the built-in fonts. */
function fontPack(font, bold = false) {
  const file = C.embeddedFontFile(font, bold);
  return fontPackFor(new Set(file ? [file] : []));
}

async function fontOptsFor(map) {
  const files = new Set();
  for (const items of Object.values(map)) {
    for (const it of items) {
      const file = it.type === "ann" ? (it.kind === "note" && C.needsUnicode(it.text) ? "DejaVuSans.ttf" : null) : C.embeddedFontFile(it.font, it.bold);
      if (file) files.add(file);
    }
  }
  return fontPackFor(files);
}

async function applyOverlays(type) {
  needPages();
  const map = {};
  state.pages.forEach((p, i) => {
    const items = (state.overlays.get(p.id) || []).filter((o) => {
      if (o.type !== type) return false;
      return type !== "text" || String(o.text || "").trim();
    });
    if (items.length) map[i] = items;
  });
  if (!Object.keys(map).length) throw userError({ text: "Add text first.", ann: "Add a mark first.", image: "Add a signature first." }[type]);
  const opts = type === "text" || type === "ann" ? await fontOptsFor(map) : {};
  await bake((doc) => ops.stampOverlays(L, doc, map, opts));
  state.overlays = C.clearOverlaysOfType(state.overlays, type);
  activeOv = null;
  render();
  return "Added to the PDF";
}

// ---------- more menu ----------

function openMore(focus) {
  moreMenu.hidden = false;
  moreBtn.setAttribute("aria-expanded", "true");
  if (focus) (moreMenu.querySelector('[aria-checked="true"]') || moreMenu.querySelector("button")).focus();
}

function closeMore(focusBtn) {
  if (moreMenu.hidden) return;
  moreMenu.hidden = true;
  moreBtn.setAttribute("aria-expanded", "false");
  if (focusBtn) moreBtn.focus();
}

moreBtn.addEventListener("click", () => (moreMenu.hidden ? openMore(false) : closeMore(false)));
moreBtn.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    openMore(true);
  }
});
moreMenu.addEventListener("keydown", (e) => {
  const items = $$("button", moreMenu);
  const i = items.indexOf(document.activeElement);
  const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
  if (go !== undefined) {
    e.preventDefault();
    items[(go + items.length) % items.length].focus();
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeMore(true);
  } else if (e.key === "Tab") {
    closeMore(false);
  }
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".more")) closeMore(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !moreMenu.hidden) closeMore(true);
});

// ---------- redact, crop and resize, flatten ----------

/** Marks every match of the search text as a redaction box. */
async function findRedactions() {
  needPages();
  const q = $("#rd-find").value.trim();
  if (!q) throw userError("Type text to find.");
  let hits = 0;
  let pagesHit = 0;
  let first = -1;
  for (let i = 0; i < state.pages.length; i++) {
    const p = state.pages[i];
    const page = await state.files.get(p.src).pjs.getPage(p.index + 1);
    const vp = page.getViewport({ scale: 1, rotation: (page.rotate + p.rot) % 360 });
    const list = itemsFor(p);
    let found = 0;
    for (const item of (await page.getTextContent()).items) {
      for (const quad of C.textMatchQuads(item, q)) {
        const b = C.fractionBox(quad.map(([x, y]) => vp.convertToViewportPoint(x, y)), vp.width, vp.height);
        const dup = list.some((o) => o.type === "redact" && Math.abs(o.x - b.x) < 0.002 && Math.abs(o.y - b.y) < 0.002 && Math.abs(o.w - b.w) < 0.002);
        if (!dup) list.push({ id: uid("o"), type: "redact", ...b });
        found++;
      }
    }
    if (found) {
      hits += found;
      pagesHit++;
      if (first < 0) first = i;
    }
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : word.endsWith("ch") ? "es" : "s"}`;
  $("#rd-info").textContent = hits ? `Found ${plural(hits, "match")} on ${plural(pagesHit, "page")}.` : "No matches were found.";
  if (first >= 0) {
    state.signIndex = first;
    activeOv = null;
    render();
  }
  return hits ? `Found ${plural(hits, "match")}` : "No matches";
}

/** Turns each page with redaction boxes into an image with the boxes burned in. */
async function doRedact() {
  needPages();
  const marks = {};
  state.pages.forEach((p, i) => {
    const boxes = (state.overlays.get(p.id) || []).filter((o) => o.type === "redact");
    if (boxes.length) marks[i] = boxes;
  });
  const count = Object.keys(marks).length;
  if (!count) throw userError("Mark an area first.");
  const doc = await ops.assemble(L, getBytes, state.pages);
  const task = pdfjs.getDocument({ data: await doc.save(), ...PDFJS_OPTS });
  const images = {};
  try {
    const pdf = await task.promise;
    for (const [i, boxes] of Object.entries(marks)) {
      const page = await pdf.getPage(Number(i) + 1);
      const base = page.getViewport({ scale: 1, rotation: page.rotate });
      const scale = Math.min(150 / 72, 3200 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale, rotation: page.rotate });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      await page.render({ canvas, viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#000";
      for (const b of boxes) {
        const x = Math.floor(b.x * canvas.width);
        const y = Math.floor(b.y * canvas.height);
        ctx.fillRect(x, y, Math.ceil((b.x + b.w) * canvas.width) - x + 1, Math.ceil((b.y + b.h) * canvas.height) - y + 1);
      }
      images[i] = { bytes: await canvasToBytes(canvas, "image/jpeg", 0.9), type: "jpg", w: base.width, h: base.height };
      canvas.width = canvas.height = 0;
    }
  } finally {
    await task.destroy();
  }
  await ops.replaceWithImages(L, doc, images);
  state.overlays = C.clearOverlaysOfType(state.overlays, "redact");
  activeOv = null;
  await swapIn(await doc.save());
  $("#rd-info").textContent = "";
  return `Redacted ${count} page${count === 1 ? "" : "s"}`;
}

function pageScope(name) {
  const scope = radio(name);
  const idx = scope === "checked" ? selectedIndices() : scope === "page" ? [state.signIndex] : state.pages.map((_, i) => i);
  if (!idx.length) throw userError("Check pages first.");
  return idx;
}

async function doCrop() {
  needPages();
  const box = itemsFor(currentPage()).find((o) => o.type === "crop");
  if (!box) throw userError("Drag on the page to choose an area.");
  const rects = {};
  for (const i of pageScope("crop-pages")) rects[i] = { x: box.x, y: box.y, w: box.w, h: box.h };
  state.overlays = C.clearOverlaysOfType(state.overlays, "crop");
  activeOv = null;
  await bake((doc) => ops.cropPages(L, doc, rects));
  return "Cropped";
}

async function doResize() {
  needPages();
  const idx = pageScope("rs-pages");
  const preset = $("#rs-size").value;
  const custom = { w: $("#rs-w").value, h: $("#rs-h").value };
  if (preset === "custom" && !C.targetSize("custom", 1, 1, custom)) throw userError("Enter a width and height from 1 to 200 inches.");
  const mode = radio("rs-mode") || "fit";
  await bake((doc) => {
    const pages = doc.getPages();
    for (const i of idx) {
      const v = C.visualSize(pages[i].getRotation().angle, pages[i].getCropBox());
      ops.resizePages(L, doc, [i], { ...C.targetSize(preset, v.w, v.h, custom), mode });
    }
  });
  return "Page size changed";
}

async function doFlatten() {
  needPages();
  const forms = $("#fl-forms").checked;
  const annots = $("#fl-annots").checked;
  if (!forms && !annots) throw userError("Choose what to flatten.");
  const doc = await ops.assemble(L, getBytes, state.pages);
  const r = ops.flattenDoc(L, doc, { forms, annots });
  if (!r.annots && !r.fields) {
    $("#fl-info").textContent = "There was nothing to flatten.";
    return "Nothing to flatten";
  }
  await swapIn(await doc.save());
  const parts = [];
  if (r.fields) parts.push(`${r.fields} form field${r.fields === 1 ? "" : "s"}`);
  if (r.annots) parts.push(`${r.annots} annotation${r.annots === 1 ? "" : "s"}`);
  const kept = r.kept ? ` ${r.kept} annotation${r.kept === 1 ? " has" : "s have"} no saved appearance and ${r.kept === 1 ? "was" : "were"} kept.` : "";
  $("#fl-info").textContent = `Flattened ${parts.join(" and ")}.${kept}`;
  return "Flattened";
}

// ---------- OCR ----------

async function ocrWorker(onProgress) {
  const { default: Tesseract } = await import("./vendor/tesseract/tesseract.esm.min.js");
  const base = new URL("./vendor/tesseract/", import.meta.url).href;
  return Tesseract.createWorker("eng", 1, {
    workerPath: `${base}worker.min.js`,
    corePath: `${base}core`,
    langPath: `${base}lang`,
    workerBlobURL: false,
    cacheMethod: "none", // the service worker keeps these files for offline use
    logger: (m) => m.status === "recognizing text" && onProgress(m.progress),
    errorHandler: () => {},
  });
}

// Tesseract word boxes in rendered pixels become baseline-aligned runs in PDF space.
function ocrWords(data, vp, scale) {
  const out = [];
  for (const block of data.blocks || [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        const b = line.baseline;
        const at = (x) => b.y0 + ((b.y1 - b.y0) * (x - b.x0)) / (b.x1 - b.x0 || 1);
        const size = Math.max(4, (line.bbox.y1 - line.bbox.y0) * 0.8) / scale;
        for (const w of line.words) {
          const text = w.text.trim();
          if (!text || w.confidence < 20) continue;
          const [x0, y0] = vp.convertToPdfPoint(w.bbox.x0, at(w.bbox.x0));
          const [x1, y1] = vp.convertToPdfPoint(w.bbox.x1, at(w.bbox.x1));
          out.push({ text, x: x0, y: y0, angle: Math.atan2(y1 - y0, x1 - x0), width: Math.hypot(x1 - x0, y1 - y0), size });
        }
      }
  return out;
}

async function doOcr() {
  needPages();
  const idx = pageScope("ocr-pages");
  const skip = $("#ocr-skip").checked;
  const doc = await ops.assemble(L, getBytes, state.pages, { forms: state.formValues });
  const task = pdfjs.getDocument({ data: await doc.save(), ...PDFJS_OPTS });
  const layers = new Map();
  let skipped = 0;
  let worker = null;
  try {
    const pjs = await task.promise;
    let cur = 0;
    for (const [k, i] of idx.entries()) {
      const page = await pjs.getPage(i + 1);
      if (skip) {
        const tc = await page.getTextContent();
        if (tc.items.map((t) => t.str).join("").replace(/\s/g, "").length > 20) {
          skipped++;
          continue;
        }
      }
      cur = k + 1;
      if (!worker) {
        toast("Loading OCR", { busy: true });
        try {
          worker = await ocrWorker((p) => toast(`Reading page ${cur} of ${idx.length} · ${Math.round(p * 100)}%`, { busy: true }));
        } catch (err) {
          console.error(err);
          throw userError("OCR could not load. It needs a connection the first time.");
        }
      }
      toast(`Reading page ${cur} of ${idx.length}`, { busy: true });
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(3, Math.sqrt(9e6 / (base.width * base.height)));
      const vp = page.getViewport({ scale, rotation: page.rotate });
      const canvas = await renderPage(page, scale, page.rotate);
      const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
      canvas.width = canvas.height = 0;
      layers.set(i, ocrWords(data, vp, scale));
    }
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    await task.destroy().catch(() => {});
  }
  const found = [...layers.values()].filter((w) => w.length).length;
  const skippedNote = skipped ? ` Skipped ${skipped} with text.` : "";
  if (!found) {
    $("#ocr-info").textContent = layers.size ? `No text was found.${skippedNote}` : `All pages already have text.`;
    return layers.size ? "No text found" : "Nothing to read";
  }
  await ops.addTextLayer(L, doc, layers);
  await swapIn(await doc.save());
  $("#ocr-info").textContent = `Text added to ${found} page${found === 1 ? "" : "s"}.${skippedNote}`;
  return "Pages are searchable";
}

// ---------- protect ----------

async function doProtect() {
  needPages();
  const pw = $("#pr-pw").value;
  if (!pw) throw userError("Enter a password.");
  if (pw !== $("#pr-pw2").value) throw userError("The passwords don't match.");
  const owner = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const doc = await assembleOut(state.pages);
  const args = ["--encrypt", `--user-password=${pw}`, `--owner-password=${owner}`, "--bits=256"];
  if (!$("#pr-print").checked) args.push("--print=none");
  if (!$("#pr-copy").checked) args.push("--extract=n");
  if (!$("#pr-edit").checked) args.push("--modify=none");
  args.push("--");
  let out;
  try {
    out = await qpdf(args, await doc.save());
  } catch (err) {
    console.error(err);
    throw userError("Protect could not load. It needs a connection the first time.");
  }
  const name = outName("protected");
  const size = download(out, name, "application/pdf");
  $("#pr-pw").value = $("#pr-pw2").value = "";
  dirty.clear();
  render();
  return `Saved ${name} (${C.formatBytes(size)})`;
}

// ---------- phone tool sheet ----------

function setSheet(open) {
  document.body.classList.toggle("sheet-min", !open);
  $("#sheet-toggle").setAttribute("aria-expanded", String(open));
}

// ---------- header and footer ----------

let hfFocus = null;
const HF_FIELDS = $$(".hf-row input");

for (const input of HF_FIELDS) input.addEventListener("focus", () => (hfFocus = input));
for (const chip of $$("[data-token]")) {
  chip.addEventListener("pointerdown", (e) => e.preventDefault());
  chip.addEventListener("click", () => {
    const input = hfFocus || $("#hf-footer-center");
    input.focus();
    input.setRangeText(`{${chip.dataset.token}}`, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, "end");
  });
}

async function doHeaderFooter() {
  needPages();
  const val = (row, col) => $(`#hf-${row}-${col}`).value;
  const rows = (row) => ({ left: val(row, "left"), center: val(row, "center"), right: val(row, "right") });
  const header = rows("header");
  const footer = rows("footer");
  if (!C.hfSlots({ header, footer }).length) throw userError("Type text in at least one box.");
  let only = null;
  if (radio("hf-pages") === "selected") {
    only = selectedIndices();
    if (!only.length) throw userError("Check pages first.");
  }
  const font = $("#hf-font").value;
  const opts = {
    header,
    footer,
    only,
    font,
    size: Math.min(48, Math.max(6, Number($("#hf-size").value) || 10)),
    skipFirst: $("#hf-skip").checked,
    date: new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }),
    file: state.base || "document",
    ...(await fontPack(font)),
  };
  await bake((doc) => ops.stampHeaderFooter(L, doc, opts));
  return "Header and footer added";
}

// ---------- info and bookmarks ----------

const META_FIELDS = ["title", "author", "subject", "keywords"];
const MAX_LEVEL = 4;

function markDirtyQuiet() {
  dirty.mark();
  $("#save .dirty-dot").hidden = false;
  $("#save").title = "Unsaved changes";
}

/** Fills the info fields and bookmarks from the first PDF opened, when none were set yet. */
async function importInfo(file, pages) {
  if (META_FIELDS.some((k) => state.meta[k]) || state.outline.length) return;
  try {
    const info = (await file.pjs.getMetadata()).info || {};
    state.meta = { title: info.Title || "", author: info.Author || "", subject: info.Subject || "", keywords: info.Keywords || "" };
    const out = [];
    const walk = async (nodes, level) => {
      for (const n of nodes) {
        if (out.length >= 500) return;
        let dest = n.dest;
        if (typeof dest === "string") dest = await file.pjs.getDestination(dest);
        if (Array.isArray(dest) && dest[0] && typeof dest[0] === "object") {
          const index = await file.pjs.getPageIndex(dest[0]);
          if (pages[index] && String(n.title || "").trim()) out.push({ id: uid("b"), title: String(n.title).trim(), pageId: pages[index].id, level: Math.min(level, MAX_LEVEL) });
        }
        if (n.items?.length) await walk(n.items, level + 1);
      }
    };
    await walk((await file.pjs.getOutline()) || [], 0);
    state.outline = out;
  } catch {
    // A file whose info cannot be read opens without it.
  }
}

const pageNo = (pageId) => state.pages.findIndex((p) => p.id === pageId) + 1;

function renderInfo() {
  for (const k of META_FIELDS) if (document.activeElement !== $(`#meta-${k}`)) $(`#meta-${k}`).value = state.meta[k];
  const list = $("#bm-list");
  const focus = document.activeElement?.closest?.(".bm") ? [document.activeElement.closest(".bm").dataset.id, document.activeElement.dataset.f] : null;
  list.innerHTML = state.outline
    .map((b, i) => {
      const n = pageNo(b.pageId);
      const btn = (act, ic, label, off) => `<button class="icon-btn" type="button" data-bm="${act}" aria-label="${label}"${off ? " disabled" : ""}>${icon(ic)}</button>`;
      return `<li class="bm" data-id="${b.id}" style="--lv:${b.level}">
        <input type="text" data-f="title" value="${esc(b.title)}" aria-label="Bookmark title" autocomplete="off">
        <div class="bm-row">
          <label class="bm-page">Page <input type="number" data-f="page" min="1" max="${state.pages.length}" value="${n || ""}" inputmode="numeric" aria-label="Bookmark page"></label>
          <span class="bm-btns">${btn("out", "left", "Move left", b.level === 0)}${btn("in", "right", "Nest under the bookmark above", i === 0 || b.level > state.outline[i - 1].level)}${btn("up", "up", "Move up", i === 0)}${btn("down", "down", "Move down", i === state.outline.length - 1)}${btn("del", "trash", "Delete bookmark")}</span>
        </div>
      </li>`;
    })
    .join("");
  if (focus) $(`.bm[data-id="${focus[0]}"] [data-f="${focus[1]}"]`, list)?.focus();
  $("#bm-add").disabled = !state.pages.length;
}

for (const k of META_FIELDS) {
  $(`#meta-${k}`).addEventListener("input", (e) => {
    state.meta[k] = e.target.value;
    markDirtyQuiet();
  });
}
$("#bm-add").addEventListener("click", () => {
  if (!state.pages.length) return;
  const index = selectedIndices()[0] ?? 0;
  const last = state.outline[state.outline.length - 1];
  state.outline.push({ id: uid("b"), title: `Page ${index + 1}`, pageId: state.pages[index].id, level: last ? last.level : 0 });
  markDirtyQuiet();
  renderInfo();
  const inputs = $$('.bm [data-f="title"]');
  inputs[inputs.length - 1].select();
});
$("#bm-list").addEventListener("input", (e) => {
  const li = e.target.closest(".bm");
  const b = li && state.outline.find((o) => o.id === li.dataset.id);
  if (!b) return;
  if (e.target.dataset.f === "title") b.title = e.target.value;
  else {
    const n = Math.floor(Number(e.target.value));
    if (n >= 1 && n <= state.pages.length) b.pageId = state.pages[n - 1].id;
  }
  markDirtyQuiet();
});
$("#bm-list").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-bm]");
  const li = btn && btn.closest(".bm");
  const i = li ? state.outline.findIndex((o) => o.id === li.dataset.id) : -1;
  if (i < 0 || btn.disabled) return;
  const list = state.outline;
  const act = btn.dataset.bm;
  if (act === "del") list.splice(i, 1);
  else if (act === "in") list[i].level = Math.min(MAX_LEVEL, list[i].level + 1);
  else if (act === "out") list[i].level = Math.max(0, list[i].level - 1);
  else {
    const j = act === "up" ? i - 1 : i + 1;
    [list[i], list[j]] = [list[j], list[i]];
  }
  state.outline = C.clampOutlineLevels(list);
  markDirtyQuiet();
  renderInfo();
  $(`.bm[data-id="${li.dataset.id}"] [data-bm="${act}"]:not(:disabled)`)?.focus();
});

const doText = () => applyOverlays("text");
const doSign = () => applyOverlays("image");

// ---------- signature pad ----------

const pad = $("#pad");
const padCtx = pad.getContext("2d");
let padInk = false;
let padImage = null; // uploaded image bytes as PNG source canvas
let padLast = null;

function openPad() {
  const dlg = $("#pad-dialog");
  dlg.showModal();
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  pad.width = Math.round(pad.clientWidth * dpr);
  pad.height = Math.round(pad.clientHeight * dpr);
  clearPad();
}

function clearPad() {
  padCtx.clearRect(0, 0, pad.width, pad.height);
  padInk = false;
  padImage = null;
  $("#pad-img").hidden = true;
}

function padPoint(e) {
  const r = pad.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * pad.width, y: ((e.clientY - r.top) / r.height) * pad.height };
}

pad.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  pad.setPointerCapture(e.pointerId);
  padLast = padPoint(e);
  const dpr = pad.width / pad.clientWidth;
  padCtx.strokeStyle = radio("ink");
  padCtx.fillStyle = radio("ink");
  padCtx.lineWidth = 2.6 * dpr;
  padCtx.lineCap = "round";
  padCtx.lineJoin = "round";
  padCtx.beginPath();
  padCtx.arc(padLast.x, padLast.y, padCtx.lineWidth / 2, 0, Math.PI * 2);
  padCtx.fill();
  padInk = true;
});
pad.addEventListener("pointermove", (e) => {
  if (!padLast) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of events.length ? events : [e]) {
    const pt = padPoint(ev);
    const mid = { x: (padLast.x + pt.x) / 2, y: (padLast.y + pt.y) / 2 };
    padCtx.beginPath();
    padCtx.moveTo(padLast.mx ?? padLast.x, padLast.my ?? padLast.y);
    padCtx.quadraticCurveTo(padLast.x, padLast.y, mid.x, mid.y);
    padCtx.stroke();
    padLast = { ...pt, mx: mid.x, my: mid.y };
  }
});
const padUp = () => (padLast = null);
pad.addEventListener("pointerup", padUp);
pad.addEventListener("pointercancel", padUp);

function trimCanvas(src) {
  const { width, height } = src;
  const data = src.getContext("2d").getImageData(0, 0, width, height).data;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad2 = 6;
  x0 = Math.max(0, x0 - pad2);
  y0 = Math.max(0, y0 - pad2);
  x1 = Math.min(width - 1, x1 + pad2);
  y1 = Math.min(height - 1, y1 + pad2);
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext("2d").drawImage(src, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

async function addSignature() {
  const source = padImage || (padInk ? trimCanvas(pad) : null);
  if (!source) {
    toast("Draw a signature or pick an image.", { error: true });
    return;
  }
  const png = await canvasToBytes(source, "image/png");
  const url = URL.createObjectURL(new Blob([png], { type: "image/png" }));
  const { vw, vh } = pageFrame || { vw: 612, vh: 792 };
  const w = 0.32;
  const h = Math.min(0.4, (w * vw * source.height) / source.width / vh);
  const it = { id: uid("o"), type: "image", png, url, x: 0.55, y: 0.78, w: (h * vh * source.width) / source.height / vw, h };
  itemsFor(currentPage()).push(it);
  activeOv = it.id;
  $("#pad-dialog").close();
  renderOverlays();
}

$("#sig-input").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    const img = await loadImage(f);
    const k = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    padImage = c;
    const shown = $("#pad-img");
    shown.src = c.toDataURL("image/png");
    shown.hidden = false;
  } catch {
    toast(`${f.name} can't be read. Use a JPG or PNG.`, { error: true });
  }
});

// ---------- forms ----------

async function fieldsFor(src) {
  if (!fieldCache.has(src)) {
    let list = [];
    try {
      list = ops.listFields(L, await L.PDFDocument.load(state.files.get(src).bytes, { updateMetadata: false }));
    } catch {}
    fieldCache.set(src, list);
  }
  return fieldCache.get(src);
}

const shortName = (name) => name.split(".").pop().replace(/\[\d+\]/g, "") || name;

let formsToken = 0;
async function renderForms() {
  const token = ++formsToken;
  const box = $("#form-fields");
  const srcs = [...new Set(state.pages.map((p) => p.src))];
  const groups = [];
  for (const src of srcs) {
    const fields = await fieldsFor(src);
    if (fields.length) groups.push({ src, fields });
  }
  if (token !== formsToken) return;
  const has = groups.length > 0;
  $("#form-go").disabled = !has;
  $("#form-flatten").closest(".check").hidden = !has;
  if (!has) {
    box.innerHTML = `<p class="hint">${state.pages.length ? "No form fields in these pages." : "Open a PDF with form fields."}</p>`;
    return;
  }
  const multi = groups.length > 1;
  box.innerHTML = groups
    .map(({ src, fields }) => {
      const vals = state.formValues[src] || {};
      const rows = fields.map((f) => {
        const v = f.name in vals ? vals[f.name] : f.value;
        const attrs = `data-src="${src}" data-name="${esc(f.name)}" title="${esc(f.name)}"`;
        const label = esc(shortName(f.name));
        if (f.type === "checkbox") return `<label class="check"><input type="checkbox" ${attrs} ${v ? "checked" : ""}><span>${label}</span></label>`;
        if (f.type === "dropdown" || f.type === "radio") {
          const opts = ["", ...f.options].map((o) => `<option value="${esc(o)}" ${o === v ? "selected" : ""}>${esc(o || "None")}</option>`).join("");
          return `<label class="field">${label}<select ${attrs}>${opts}</select></label>`;
        }
        if (f.multiline) return `<label class="field">${label}<textarea ${attrs}>${esc(v)}</textarea></label>`;
        return `<label class="field">${label}<input type="text" ${attrs} value="${esc(v)}" autocomplete="off"></label>`;
      });
      return `${multi ? `<h3>${esc(state.files.get(src).name)}</h3>` : ""}${rows.join("")}`;
    })
    .join("");
}

$("#form-fields").addEventListener("input", (e) => {
  const el = e.target;
  if (!el.dataset.src) return;
  const vals = (state.formValues[el.dataset.src] ||= {});
  vals[el.dataset.name] = el.type === "checkbox" ? el.checked : el.value;
});

async function doForms() {
  needPages();
  const flatten = $("#form-flatten").checked;
  if (!Object.keys(state.formValues).length && !flatten) throw userError("Change a field first.");
  await bake(null, { forms: state.formValues, flatten });
  return flatten ? "Form filled and flattened" : "Form filled";
}

// ---------- wiring ----------

$("#open").addEventListener("click", () => {
  afterOpen = null;
  $("#file-input").click();
});
$("#empty").addEventListener("click", () => {
  afterOpen = null;
  $("#file-input").click();
});
for (const b of $$("[data-quick]")) {
  b.addEventListener("click", () => {
    afterOpen = b.dataset.quick;
    $("#file-input").click();
  });
}
$("#file-input").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  openFiles(files);
});
$("#img-add").addEventListener("click", () => $("#image-input").click());
$("#image-input").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  openFiles(files);
});
$("#save").addEventListener("click", () => run("Saving", doSave));
$("#undo").addEventListener("click", undo);
$("#print").addEventListener("click", () => run("Preparing to print", doPrint));
$("#cmp-go").addEventListener("click", () => run("Compressing", doCompress));
$("#ann-go").addEventListener("click", () => run("Applying", doAnnotate));
$("#ann-color").addEventListener("input", editMark);
$("#ann-width").addEventListener("input", () => {
  $("#ann-width-out").textContent = $("#ann-width").value;
  editMark();
});
for (const r of $$('input[name="ann-kind"]')) {
  r.addEventListener("change", () => {
    if (activeOv) selectOv(null);
    syncMarkProps(null);
  });
}
$("#sel-all").addEventListener("click", () => {
  state.selected = new Set(state.pages.map((p) => p.id));
  render();
});
$("#sel-none").addEventListener("click", () => {
  state.selected.clear();
  render();
});
for (const b of $$("[data-act]")) b.addEventListener("click", () => act(b.dataset.act));
for (const b of $$(".tools [data-tool]")) {
  b.addEventListener("click", () => {
    closeMore(false);
    requestTool(b.dataset.tool);
  });
}
$("#rd-find-go").addEventListener("click", () => run("Finding", findRedactions));
$("#rd-find").addEventListener("keydown", (e) => {
  if (e.key === "Enter") run("Finding", findRedactions);
});
$("#rd-go").addEventListener("click", () => run("Redacting", doRedact));
$("#crop-go").addEventListener("click", () => run("Cropping", doCrop));
$("#rs-go").addEventListener("click", () => run("Resizing", doResize));
$("#rs-size").addEventListener("change", () => ($("#rs-custom").hidden = $("#rs-size").value !== "custom"));
$("#fl-go").addEventListener("click", () => run("Flattening", doFlatten));
$("#ocr-go").addEventListener("click", () => run("Loading OCR", doOcr));
$("#pr-go").addEventListener("click", () => run("Protecting", doProtect));
$("#ul-go").addEventListener("click", () => {
  afterOpen = null;
  $("#file-input").click();
});
$("#sheet-toggle").addEventListener("click", () => setSheet(document.body.classList.contains("sheet-min")));
$("#hf-go").addEventListener("click", () => run("Adding header and footer", doHeaderFooter));
$("#export-checked").addEventListener("click", () => run("Saving", doExportChecked));
$("#sel-export").addEventListener("click", () => run("Saving", doExportChecked));
$("#sel-check").addEventListener("click", applySelRanges);
$("#sel-ranges").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    applySelRanges();
  }
});
$("#files").addEventListener("change", (e) => {
  const box = e.target.closest("[data-check-src]");
  if (!box) return;
  const id = box.dataset.checkSrc;
  const ofFile = state.pages.filter((p) => p.src === id);
  if (box.checked) ofFile.forEach((p) => state.selected.add(p.id));
  else ofFile.forEach((p) => state.selected.delete(p.id));
  render();
});
$("#files").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-remove]");
  if (!b) return;
  if (unsaved()) {
    const choice = await ask("Unsaved changes", "This document has changes that haven't been saved.", [
      { label: "Cancel", value: "cancel" },
      { label: "Remove", value: "remove", primary: true },
    ]);
    if (choice !== "remove") return;
  }
  commit(state.pages.filter((p) => p.src !== b.dataset.remove));
  if (!state.pages.length) {
    dirty.clear();
    render();
  }
});

for (const el of $$('input[name="split-mode"], #split-n, #split-ranges')) el.addEventListener("input", updateSplitInfo);
$("#split-go").addEventListener("click", () => run("Splitting", doSplit));
$("#toimg-go").addEventListener("click", () => run("Rendering", doToImages));
$("#num-go").addEventListener("click", () => run("Adding numbers", doNumbers));
$("#wm-go").addEventListener("click", () => run("Adding watermark", doWatermark));
$("#sign-go").addEventListener("click", () => run("Applying", doSign));
$("#text-go").addEventListener("click", () => run("Applying", doText));
$("#form-go").addEventListener("click", () => run("Filling form", doForms));
$("#img-size").addEventListener("change", () => ($("#img-orient-field").hidden = $("#img-size").value === "fit"));
$("#img-orient-field").hidden = true;

const bindOut = (id, out, fmt) => {
  const input = $(id);
  const sync = () => ($(out).textContent = fmt(input.value));
  input.addEventListener("input", sync);
  sync();
};
bindOut("#wm-size", "#wm-size-out", (v) => v);
bindOut("#wm-op", "#wm-op-out", (v) => `${v}%`);
bindOut("#wm-angle", "#wm-angle-out", (v) => `${v}°`);

$("#sign-prev").addEventListener("click", () => {
  state.signIndex--;
  activeOv = null;
  renderEditor();
});
$("#sign-next").addEventListener("click", () => {
  state.signIndex++;
  activeOv = null;
  renderEditor();
});
$("#add-text").addEventListener("click", () => addText(0.1, 0.1));
$("#add-sig").addEventListener("click", openPad);
$("#pad-clear").addEventListener("click", clearPad);
$("#pad-cancel").addEventListener("click", () => $("#pad-dialog").close());
$("#pw-cancel").addEventListener("click", () => $("#pw-dialog").close("cancel"));
$("#pad-ok").addEventListener("click", addSignature);
$("#pad-upload").addEventListener("click", () => $("#sig-input").click());

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.tool === "sign" && state.pages.length && renderEditor(), 150);
});

// Drag and drop files anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  $("#veil").hidden = false;
});
window.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("#veil").hidden = true;
});
window.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("#veil").hidden = true;
  openFiles(e.dataTransfer.files);
});

document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t.closest && t.closest("input, textarea, select, [contenteditable], dialog")) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undo();
  } else if (mod && e.key.toLowerCase() === "a" && state.pages.length && state.tool !== "sign") {
    e.preventDefault();
    state.selected = new Set(state.pages.map((p) => p.id));
    render();
  } else if ((e.key === "Delete" || e.key === "Backspace") && state.selected.size && state.tool === "organize") {
    e.preventDefault();
    act("del");
  } else if (e.key === "Escape" && state.selected.size) {
    state.selected.clear();
    render();
  }
});

function openHelp(id) {
  const dlg = $("#help-dialog");
  const prev = document.activeElement;
  const already = dlg.open;
  if (!already) dlg.showModal();
  const body = $("#help-body");
  for (const sec of $$("section", body)) sec.classList.remove("on");
  const sec = id && document.getElementById(`help-${id}`);
  if (sec) {
    sec.classList.add("on");
    sec.scrollIntoView({ block: "start" });
  } else {
    body.scrollTop = 0;
  }
  $("#help-close").focus();
  if (!already) {
    dlg.addEventListener(
      "close",
      () => {
        for (const s of $$("section", body)) s.classList.remove("on");
        if (prev && prev.focus) prev.focus();
      },
      { once: true },
    );
  }
}

function trapFocus(dlg) {
  dlg.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const list = [...dlg.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")].filter((el) => !el.disabled && !el.closest("[hidden]"));
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

trapFocus($("#help-dialog"));
trapFocus($("#confirm-dialog"));
$("#help-open").addEventListener("click", () => openHelp());
$("#help-close").addEventListener("click", () => $("#help-dialog").close());
$("#help-dialog").addEventListener("click", (e) => {
  if (e.target === $("#help-dialog")) $("#help-dialog").close();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-help]");
  if (!b) return;
  e.preventDefault();
  openHelp(b.dataset.help);
});

window.addEventListener("beforeunload", (e) => {
  if (!unsaved()) return;
  e.preventDefault();
  e.returnValue = "";
});

render();

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
