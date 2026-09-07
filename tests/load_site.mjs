// Helper for the Node tests: load site/index.html in jsdom with its scripts running.
import { fileURLToPath } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";

const here = path.dirname(fileURLToPath(import.meta.url));
export const INDEX_HTML = path.join(here, "..", "site", "index.html");
export const TOOLS_JSON = path.join(here, "..", "site", "tools.json");

/** Resolve once app.js has registered its tools. */
export async function loadSite() {
  const dom = await JSDOM.fromFile(INDEX_HTML, {
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.alert = (message) => { throw new Error(`alert(): ${message}`); };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("storefront-ready never fired")), 10000);
    window.addEventListener("storefront-ready", () => { clearTimeout(timer); resolve(); });
    window.addEventListener("error", (event) => { clearTimeout(timer); reject(event.error || new Error(event.message)); });
  });
  return dom;
}
