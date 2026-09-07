// Runtime tests for site/webmcp-shim.js + site/app.js, executed in jsdom (npm test).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadSite, TOOLS_JSON } from "./load_site.mjs";

const mirror = JSON.parse(readFileSync(TOOLS_JSON, "utf8")).tools;

/** Values produced inside the jsdom realm have foreign prototypes; normalise before deep-equal. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const byName = (a, b) => a.name.localeCompare(b.name);

function stripExecute(tool) {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations };
}

test("the shim installs document.modelContext and lists imperative + declarative tools", async () => {
  const { window } = await loadSite();
  const mc = window.document.modelContext;
  assert.equal(window.WebMCPShim.hasNative, false);
  const tools = plain(mc.listTools());
  assert.deepEqual(tools.map((t) => t.name), ["add_to_cart", "get_cart", "list_products", "remove_from_cart", "search_flights"]);
  assert.deepEqual(plain(await mc.getTools()), tools);
  const flights = tools.find((t) => t.name === "search_flights");
  assert.equal(flights.source, "declarative");
  assert.deepEqual(flights.inputSchema.required, ["from", "to"]);
  assert.deepEqual(Object.keys(flights.inputSchema.properties), ["from", "to", "date", "passengers", "cabin"]);
  assert.deepEqual(flights.inputSchema.properties.passengers, {
    type: "number", minimum: 1, maximum: 9, description: "Number of travellers, 1-9",
  });
  assert.deepEqual(flights.inputSchema.properties.cabin.enum, ["economy", "business"]);
  assert.equal(flights.inputSchema.properties.date.format, "date");
});

test("tools.json mirrors the imperative registrations in app.js", async () => {
  const { window } = await loadSite();
  const mc = window.document.modelContext;
  const live = plain(mc.listTools()).filter((t) => t.source === "imperative").map(stripExecute);
  const expected = mirror.filter((t) => t.availability === "always").map(stripExecute).sort(byName);
  assert.deepEqual(live, expected);
  window.storefront.toggleLogin();
  const liveSignedIn = plain(mc.listTools()).filter((t) => t.source === "imperative").map(stripExecute);
  assert.deepEqual(liveSignedIn, mirror.map(stripExecute).sort(byName));
});

test("checkout appears on sign-in and disappears on sign-out (toolchange fires)", async () => {
  const { window } = await loadSite();
  const mc = window.document.modelContext;
  let changes = 0;
  mc.addEventListener("toolchange", () => { changes += 1; });
  window.storefront.toggleLogin();
  assert.ok(mc.listTools().some((t) => t.name === "checkout"));
  window.storefront.toggleLogin();
  assert.ok(!mc.listTools().some((t) => t.name === "checkout"));
  assert.equal(changes, 2);
  await assert.rejects(mc.executeTool("checkout", "{}"), /not available in the current page state/);
});

test("executeTool validates input against the schema and runs the tool", async () => {
  const { window } = await loadSite();
  const mc = window.document.modelContext;
  await assert.rejects(mc.executeTool("add_to_cart", "{}"), /missing required property "productId"/);
  await assert.rejects(mc.executeTool("add_to_cart", '{"productId": "sku-1001", "quantity": "2"}'), /should be number/);
  await assert.rejects(mc.executeTool("add_to_cart", '{"productId": "sku-1005"}'), /out of stock/);
  const added = plain(await mc.executeTool("add_to_cart", '{"productId": "sku-1001", "quantity": 2}'));
  assert.equal(added.cart.itemCount, 2);
  const cart = plain(await mc.executeTool("get_cart", "{}"));
  assert.equal(cart.total, 178);
  assert.equal(window.document.querySelector("#cart-total").textContent, "$178.00");
  const activity = window.document.querySelector("#activity").textContent;
  assert.match(activity, /agent called add_to_cart/);
});

test("declarative search_flights fills the form, submits it and returns respondWith() data", async () => {
  const { window } = await loadSite();
  const mc = window.document.modelContext;
  const activated = [];
  window.addEventListener("toolactivated", (event) => activated.push(event.toolName));
  const result = plain(await mc.executeTool("search_flights", '{"from": "Denver", "to": "Reno", "passengers": 2}'));
  assert.deepEqual(activated, ["search_flights"]);
  assert.equal(result.flights.length, 3);
  assert.equal(result.query.passengers, 2);
  assert.equal(window.document.querySelector("#flight-from").value, "Denver");
  assert.equal(window.document.querySelectorAll("#flight-results li").length, 3);
  await assert.rejects(mc.executeTool("search_flights", '{"from": "Denver"}'), /missing required property "to"/);
  await assert.rejects(mc.executeTool("search_flights", '{"from": "Denver", "to": "Reno", "cabin": "first"}'), /must be one of/);
});

test("the agent panel renders the tool list and updates live", async () => {
  const { window } = await loadSite();
  const doc = window.document;
  const panel = doc.getElementById("webmcp-agent-panel");
  assert.ok(panel, "panel is rendered");
  const names = () => Array.from(doc.querySelectorAll("#webmcp-tool-list li.tool .name")).map((n) => n.textContent);
  assert.deepEqual(names(), ["add_to_cart", "get_cart", "list_products", "remove_from_cart", "search_flights"]);
  window.storefront.toggleLogin();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(names().includes("checkout"));
  doc.getElementById("webmcp-tool-select").value = "list_products";
  doc.getElementById("webmcp-input").value = '{"category": "gear"}';
  doc.getElementById("webmcp-call").click();
  await new Promise((r) => setTimeout(r, 10));
  const shown = JSON.parse(doc.getElementById("webmcp-result").textContent);
  assert.equal(shown.products.length, 3);
  assert.match(doc.getElementById("webmcp-log").textContent, /list_products\(/);
});

test("declarative tools follow DOM changes", async () => {
  const { window } = await loadSite();
  const doc = window.document;
  const mc = doc.modelContext;
  const form = doc.getElementById("flight-form");
  form.removeAttribute("tooldescription");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!mc.listTools().some((t) => t.name === "search_flights"), "unregistered when tooldescription is removed");
  form.setAttribute("tooldescription", "Search flights");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(mc.listTools().some((t) => t.name === "search_flights"), "re-registered when it is restored");
});
