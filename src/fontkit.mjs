// Loads the vendored UMD fontkit bundle in the browser and in Node.
// The ESM build still imports pako, so this uses the UMD file instead.

let loading;

export async function loadFontkit() {
  if (globalThis.fontkit?.create) return globalThis.fontkit;
  if (loading) return loading;
  loading = load();
  try {
    return await loading;
  } finally {
    loading = undefined;
  }
}

async function load() {
  if (typeof document !== "undefined") {
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = new URL("../vendor/fontkit/fontkit.umd.min.js", import.meta.url).href;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Could not load fontkit"));
      document.head.append(s);
    });
    if (!globalThis.fontkit?.create) throw new Error("fontkit failed to load");
    return globalThis.fontkit;
  }
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { createRequire } = await import("node:module");
  const path = fileURLToPath(new URL("../vendor/fontkit/fontkit.umd.min.js", import.meta.url));
  const module = { exports: {} };
  const fn = new Function("module", "exports", "require", `${readFileSync(path, "utf8")}\nreturn module.exports;`);
  const fk = fn(module, module.exports, createRequire(import.meta.url));
  if (!fk?.create) throw new Error("fontkit failed to load");
  globalThis.fontkit = fk;
  return fk;
}

export async function loadFontFile(name) {
  const url = new URL(`../vendor/fonts/${name}`, import.meta.url);
  if (typeof document !== "undefined") {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Missing font ${name}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  return new Uint8Array(readFileSync(fileURLToPath(url)));
}
