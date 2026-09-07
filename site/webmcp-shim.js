/*
 * webmcp-shim.js - a small, framework-free polyfill for the proposed WebMCP
 * `document.modelContext` API, plus an "Agent panel" that shows what a browser
 * agent would see.
 *
 * Installed only when the browser does not provide `document.modelContext`.
 * When the native API exists (Chrome/Edge behind a flag or origin trial) the
 * shim leaves it alone and just renders the panel on top of it.
 *
 * Surface (a superset of the names used by the explainer and by Chrome):
 *   registerTool(tool, { signal })   -> Promise<void>   (abort the signal to unregister)
 *   unregisterTool(name)             -> boolean         (older explainer name, kept for convenience)
 *   listTools()                      -> ToolInfo[]      (synchronous)
 *   getTools()                       -> Promise<ToolInfo[]>   (Chrome's name)
 *   executeTool(toolOrName, json)    -> Promise<any>    (validates input against the JSON Schema)
 *   "toolchange" event               -> fired whenever the tool list changes
 *
 * Declarative tools: every <form toolname="..." tooldescription="..."> is turned into a tool
 * whose input schema is inferred from its fields (see inferFormSchema). A MutationObserver keeps
 * the list in sync when forms or their attributes change.
 */
(function (global) {
  "use strict";

  const doc = global.document;
  if (!doc) { return; }
  const hasNative = Boolean(doc.modelContext);

  // ----------------------------------------------------------------------------
  // Declarative schema inference
  // ----------------------------------------------------------------------------

  const SKIPPED_INPUT_TYPES = new Set(["submit", "button", "reset", "image", "hidden", "file"]);
  const STRING_FORMATS = {
    date: "date",
    email: "email",
    url: "uri",
    time: "time",
    "datetime-local": "date-time",
  };

  /** Collapse whitespace the way a rendered label would. */
  function cleanText(text) {
    return (text || "").replace(/\s+/g, " ").trim();
  }

  /** Numbers as JSON would print them (so "1" -> 1, "0.5" -> 0.5). */
  function numberAttr(el, attr) {
    if (!el.hasAttribute(attr)) { return undefined; }
    const value = Number(el.getAttribute(attr));
    return Number.isFinite(value) ? value : undefined;
  }

  /** toolparamdescription > associated <label> text > aria-description. */
  function fieldDescription(field) {
    const explicit = field.getAttribute("toolparamdescription");
    if (explicit) { return cleanText(explicit); }
    const labels = field.labels ? Array.from(field.labels) : [];
    for (const label of labels) {
      const text = cleanText(label.textContent);
      if (text) { return text; }
    }
    const aria = field.getAttribute("aria-description");
    return aria ? cleanText(aria) : "";
  }

  function selectSchema(select) {
    const options = Array.from(select.options);
    const schema = { type: "string" };
    if (options.length) {
      schema.anyOf = options.map((o) => ({ type: "string", const: o.value, title: cleanText(o.textContent) }));
      schema.enum = options.map((o) => o.value);
    }
    return schema;
  }

  function inputSchema(input) {
    const type = (input.getAttribute("type") || "text").toLowerCase();
    if (type === "number" || type === "range") {
      const schema = { type: "number" };
      const min = numberAttr(input, "min");
      const max = numberAttr(input, "max");
      if (min !== undefined) { schema.minimum = min; }
      if (max !== undefined) { schema.maximum = max; }
      return schema;
    }
    if (type === "checkbox") { return { type: "boolean" }; }
    const schema = { type: "string" };
    if (STRING_FORMATS[type]) { schema.format = STRING_FORMATS[type]; }
    return schema;
  }

  /**
   * Build a JSON Schema for a <form toolname> from its fields, in document order.
   * Radio groups collapse into one enum property; fields without a name are ignored.
   */
  function inferFormSchema(form) {
    const properties = {};
    const required = [];
    const radios = new Map();
    for (const field of Array.from(form.elements)) {
      const tag = field.tagName.toLowerCase();
      const name = field.getAttribute("name");
      if (!name || !["input", "select", "textarea"].includes(tag)) { continue; }
      const type = (field.getAttribute("type") || "text").toLowerCase();
      if (tag === "input" && SKIPPED_INPUT_TYPES.has(type)) { continue; }

      if (tag === "input" && type === "radio") {
        if (!radios.has(name)) {
          radios.set(name, { type: "string", enum: [] });
          properties[name] = radios.get(name);
        }
        radios.get(name).enum.push(field.value);
        if (field.required && !required.includes(name)) { required.push(name); }
        continue;
      }
      if (properties[name]) { continue; } // duplicate names keep the first definition

      let schema;
      if (tag === "select") { schema = selectSchema(field); }
      else if (tag === "textarea") { schema = { type: "string" }; }
      else { schema = inputSchema(field); }

      const description = fieldDescription(field);
      if (description) { schema.description = description; }
      properties[name] = schema;
      if (field.required) { required.push(name); }
    }
    const result = { type: "object", properties };
    if (required.length) { result.required = required; }
    return result;
  }

  function isDeclarativeForm(el) {
    return el && el.tagName === "FORM" && el.hasAttribute("toolname") && el.hasAttribute("tooldescription");
  }

  // ----------------------------------------------------------------------------
  // Tiny JSON Schema validator (enough for tool inputs: required, type, enum)
  // ----------------------------------------------------------------------------

  function typeMatches(value, type) {
    switch (type) {
      case "string": return typeof value === "string";
      case "number": return typeof value === "number" && Number.isFinite(value);
      case "integer": return Number.isInteger(value);
      case "boolean": return typeof value === "boolean";
      case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
      case "array": return Array.isArray(value);
      case "null": return value === null;
      default: return true;
    }
  }

  /** Return a list of human-readable problems; empty when the input is acceptable. */
  function validateArgs(schema, args) {
    const problems = [];
    if (!schema || schema.type !== "object") { return problems; }
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return ["input must be a JSON object"];
    }
    for (const key of schema.required || []) {
      if (!(key in args)) { problems.push(`missing required property "${key}"`); }
    }
    const props = schema.properties || {};
    for (const [key, value] of Object.entries(args)) {
      const prop = props[key];
      if (!prop) {
        if (schema.additionalProperties === false) { problems.push(`unexpected property "${key}"`); }
        continue;
      }
      if (prop.type && !typeMatches(value, prop.type)) {
        problems.push(`property "${key}" should be ${prop.type}`);
      }
      if (prop.enum && !prop.enum.includes(value)) {
        problems.push(`property "${key}" must be one of ${JSON.stringify(prop.enum)}`);
      }
      if (typeof value === "number") {
        if (prop.minimum !== undefined && value < prop.minimum) { problems.push(`"${key}" must be >= ${prop.minimum}`); }
        if (prop.maximum !== undefined && value > prop.maximum) { problems.push(`"${key}" must be <= ${prop.maximum}`); }
      }
    }
    return problems;
  }

  function parseInput(input) {
    if (input === undefined || input === null || input === "") { return {}; }
    if (typeof input === "string") { return JSON.parse(input); }
    return input;
  }

  // ----------------------------------------------------------------------------
  // The ModelContext polyfill
  // ----------------------------------------------------------------------------

  function makeSubmitEvent() {
    const init = { bubbles: true, cancelable: true };
    return typeof global.SubmitEvent === "function" ? new global.SubmitEvent("submit", init) : new global.Event("submit", init);
  }

  function fireToolEvent(type, toolName) {
    const event = new global.Event(type);
    event.toolName = toolName;
    global.dispatchEvent(event);
  }

  function setFieldValue(field, value) {
    if (typeof global.RadioNodeList === "function" && field instanceof global.RadioNodeList) {
      field.value = String(value);
      return;
    }
    const type = (field.getAttribute("type") || "").toLowerCase();
    if (type === "checkbox") { field.checked = Boolean(value); return; }
    field.value = value === null || value === undefined ? "" : String(value);
    field.dispatchEvent(new global.Event("input", { bubbles: true }));
    field.dispatchEvent(new global.Event("change", { bubbles: true }));
  }

  class ModelContext extends global.EventTarget {
    constructor() {
      super();
      this._imperative = new Map();   // name -> { tool, controller }
      this._declarative = new Map();  // name -> form element
      this._observer = null;
    }

    /** Register an imperative tool. Abort `options.signal` to unregister it later. */
    async registerTool(tool, options = {}) {
      if (!tool || typeof tool !== "object") { throw new TypeError("registerTool: tool must be an object"); }
      if (typeof tool.name !== "string" || !tool.name) { throw new TypeError("registerTool: tool.name is required"); }
      if (typeof tool.description !== "string") { throw new TypeError("registerTool: tool.description is required"); }
      if (typeof tool.execute !== "function") { throw new TypeError("registerTool: tool.execute must be a function"); }
      if (this._imperative.has(tool.name) || this._declarative.has(tool.name)) {
        throw new TypeError(`registerTool: a tool named "${tool.name}" is already registered`);
      }
      const entry = { tool, signal: options.signal || null };
      this._imperative.set(tool.name, entry);
      if (entry.signal) {
        if (entry.signal.aborted) { this._imperative.delete(tool.name); return; }
        entry.signal.addEventListener("abort", () => this.unregisterTool(tool.name), { once: true });
      }
      this._emitChange();
    }

    /** Remove an imperative tool by name. Returns true when something was removed. */
    unregisterTool(name) {
      const removed = this._imperative.delete(name);
      if (removed) { this._emitChange(); }
      return removed;
    }

    /** Remove every imperative tool (declarative forms stay, they belong to the DOM). */
    clearContext() {
      if (this._imperative.size) {
        this._imperative.clear();
        this._emitChange();
      }
    }

    /** Alphabetical list of the tools an agent could call right now. */
    listTools() {
      const tools = [];
      for (const [name, entry] of this._imperative) {
        tools.push({
          name,
          description: entry.tool.description,
          inputSchema: entry.tool.inputSchema || { type: "object", properties: {} },
          annotations: entry.tool.annotations || {},
          source: "imperative",
        });
      }
      for (const [name, form] of this._declarative) {
        tools.push({
          name,
          description: cleanText(form.getAttribute("tooldescription")),
          inputSchema: inferFormSchema(form),
          annotations: { autosubmit: form.hasAttribute("toolautosubmit") },
          source: "declarative",
        });
      }
      tools.sort((a, b) => a.name.localeCompare(b.name));
      return tools;
    }

    async getTools() { return this.listTools(); }

    /** Execute a tool with a JSON string (or object) of arguments. */
    async executeTool(toolOrName, input, options = {}) {
      const name = typeof toolOrName === "string" ? toolOrName : toolOrName && toolOrName.name;
      const info = this.listTools().find((t) => t.name === name);
      if (!info) { throw new Error(`executeTool: tool "${name}" is not available in the current page state`); }
      const args = parseInput(input);
      const problems = validateArgs(info.inputSchema, args);
      if (problems.length) { throw new TypeError(`executeTool(${name}): ${problems.join("; ")}`); }
      if (info.source === "imperative") {
        const { tool } = this._imperative.get(name);
        return tool.execute(args, { signal: options.signal || null });
      }
      return this._executeDeclarative(name, this._declarative.get(name), args);
    }

    /** Fill the form's fields, then either submit it (toolautosubmit) or hand over to the user. */
    _executeDeclarative(name, form, args) {
      for (const [key, value] of Object.entries(args)) {
        const field = form.elements.namedItem(key);
        if (field) { setFieldValue(field, value); }
      }
      form.classList.add("tool-form-active"); // stand-in for the :tool-form-active pseudo-class
      fireToolEvent("toolactivated", name);
      const done = () => form.classList.remove("tool-form-active");

      if (!form.hasAttribute("toolautosubmit")) {
        const submit = form.querySelector('button[type="submit"], input[type="submit"]');
        if (submit) { submit.focus(); }
        return Promise.resolve({ status: "filled", message: `Form "${name}" was filled in; the user must press Submit.` });
      }

      return new Promise((resolve, reject) => {
        let responded = false;
        const event = makeSubmitEvent();
        Object.defineProperty(event, "agentInvoked", { value: true });
        event.respondWith = (promise) => {
          responded = true;
          Promise.resolve(promise).then(resolve, reject);
        };
        const notPrevented = form.dispatchEvent(event);
        if (!responded) {
          resolve({
            status: "submitted",
            message: notPrevented
              ? `Form "${name}" was submitted (a real browser would navigate now).`
              : `Form "${name}" was submitted; the page handled it without respondWith().`,
          });
        }
      }).finally(done);
    }

    _emitChange() {
      this.dispatchEvent(new global.Event("toolchange"));
    }

    /** Re-scan the DOM for <form toolname tooldescription> elements. */
    _syncDeclarative() {
      const next = new Map();
      for (const form of Array.from(doc.querySelectorAll("form[toolname][tooldescription]"))) {
        const name = form.getAttribute("toolname");
        if (name && !next.has(name) && !this._imperative.has(name)) { next.set(name, form); }
      }
      const changed = next.size !== this._declarative.size ||
        Array.from(next).some(([name, form]) => this._declarative.get(name) !== form);
      if (changed) {
        this._declarative = next;
        this._emitChange();
      }
    }

    _watchDom() {
      this._syncDeclarative();
      if (typeof global.MutationObserver !== "function") { return; }
      this._observer = new global.MutationObserver(() => this._syncDeclarative());
      this._observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["toolname", "tooldescription", "toolautosubmit", "name", "required"],
      });
      doc.addEventListener("reset", (event) => {
        if (isDeclarativeForm(event.target)) { fireToolEvent("toolcancel", event.target.getAttribute("toolname")); }
      }, true);
    }
  }

  // ----------------------------------------------------------------------------
  // Agent panel - what the browser's agent would see
  // ----------------------------------------------------------------------------

  const PANEL_CSS = `
    html.webmcp-panel-open body { margin-right: 380px; }
    #webmcp-agent-panel { position: fixed; top: 0; right: 0; width: 380px; height: 100vh; overflow: auto;
      background: #0f172a; color: #e2e8f0; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      border-left: 1px solid #334155; padding: 12px 14px; z-index: 9999; box-sizing: border-box; }
    #webmcp-agent-panel h2 { margin: 0 0 4px; font-size: 14px; color: #f8fafc; }
    #webmcp-agent-panel h3 { margin: 14px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #94a3b8; }
    #webmcp-agent-panel .badge { display: inline-block; padding: 0 6px; border-radius: 999px; font-size: 11px; margin-left: 4px; }
    #webmcp-agent-panel .badge.native { background: #14532d; color: #bbf7d0; }
    #webmcp-agent-panel .badge.shim { background: #713f12; color: #fde68a; }
    #webmcp-agent-panel .badge.imperative { background: #1e3a8a; color: #bfdbfe; }
    #webmcp-agent-panel .badge.declarative { background: #581c87; color: #e9d5ff; }
    #webmcp-agent-panel .badge.hint { background: #334155; color: #cbd5e1; }
    #webmcp-agent-panel .hintline { color: #94a3b8; margin: 0 0 8px; }
    #webmcp-agent-panel ul { list-style: none; margin: 0; padding: 0; }
    #webmcp-agent-panel li.tool { border: 1px solid #334155; border-radius: 8px; padding: 8px; margin-bottom: 8px; }
    #webmcp-agent-panel li.tool .name { color: #f8fafc; font-weight: 700; }
    #webmcp-agent-panel li.tool p { margin: 4px 0; color: #cbd5e1; }
    #webmcp-agent-panel details summary { cursor: pointer; color: #94a3b8; }
    #webmcp-agent-panel pre { margin: 4px 0 0; white-space: pre-wrap; word-break: break-word; background: #020617;
      border-radius: 6px; padding: 6px; color: #e2e8f0; }
    #webmcp-agent-panel label { display: block; margin-top: 8px; color: #94a3b8; }
    #webmcp-agent-panel select, #webmcp-agent-panel textarea { width: 100%; box-sizing: border-box; margin-top: 4px;
      background: #020617; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 6px; font: inherit; }
    #webmcp-agent-panel textarea { min-height: 90px; }
    #webmcp-agent-panel button { margin-top: 8px; padding: 6px 12px; border-radius: 6px; border: 1px solid #22d3ee;
      background: #0e7490; color: #fff; font: inherit; cursor: pointer; }
    #webmcp-agent-panel button.small { padding: 2px 8px; margin: 4px 0 0; font-size: 11px; background: #1e293b; border-color: #475569; }
    #webmcp-agent-panel .error { color: #fca5a5; }
    #webmcp-agent-panel ol.log { margin: 0; padding-left: 18px; }
    #webmcp-agent-panel ol.log li { margin-bottom: 6px; }
    @media (max-width: 900px) {
      html.webmcp-panel-open body { margin-right: 0; }
      #webmcp-agent-panel { position: static; width: auto; height: auto; border-left: 0; border-top: 1px solid #334155; }
    }
  `;

  function h(tag, attrs, children) {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === "text") { el.textContent = value; }
      else if (key === "class") { el.className = value; }
      else { el.setAttribute(key, value); }
    }
    for (const child of children || []) { el.appendChild(child); }
    return el;
  }

  /** Build a plausible example input from a schema so the textarea is never empty. */
  function exampleFor(schema) {
    const out = {};
    for (const [key, prop] of Object.entries((schema && schema.properties) || {})) {
      if (prop.examples && prop.examples.length) { out[key] = prop.examples[0]; }
      else if (prop.default !== undefined) { out[key] = prop.default; }
      else if (prop.enum && prop.enum.length) { out[key] = prop.enum[0]; }
      else if (prop.type === "number" || prop.type === "integer") { out[key] = prop.minimum !== undefined ? prop.minimum : 1; }
      else if (prop.type === "boolean") { out[key] = true; }
      else if (prop.type === "string") { out[key] = prop.format === "date" ? "2026-10-01" : `<${key}>`; }
    }
    return out;
  }

  function installPanel(mc) {
    if (doc.getElementById("webmcp-agent-panel")) { return; }
    doc.head.appendChild(h("style", { id: "webmcp-panel-style", text: PANEL_CSS }));
    doc.documentElement.classList.add("webmcp-panel-open");

    const title = h("h2", { text: "Agent panel" });
    title.appendChild(h("span", { class: `badge ${hasNative ? "native" : "shim"}`, text: hasNative ? "native modelContext" : "shim" }));
    const toolList = h("ul", { id: "webmcp-tool-list" });
    const select = h("select", { id: "webmcp-tool-select", "aria-label": "Tool to call" });
    const textarea = h("textarea", { id: "webmcp-input", "aria-label": "Tool input as JSON" });
    const callBtn = h("button", { id: "webmcp-call", type: "button", text: "Call tool" });
    const result = h("pre", { id: "webmcp-result", text: "(no call yet)" });
    const log = h("ol", { id: "webmcp-log", class: "log" });

    const panel = h("aside", { id: "webmcp-agent-panel", "aria-label": "Simulated browser agent view" }, [
      title,
      h("p", { class: "hintline", text: "What a browser agent sees: the tools this page registers, with their JSON Schemas. The list updates live as page state changes (try signing in)." }),
      h("h3", { text: "Available tools" }),
      toolList,
      h("h3", { text: "Invoke a tool" }),
      h("label", { text: "Tool" }, [select]),
      h("label", { text: "Input (JSON)" }, [textarea]),
      callBtn,
      h("h3", { text: "Result" }),
      result,
      h("h3", { text: "Call log" }),
      log,
    ]);
    doc.body.appendChild(panel);

    let cached = [];

    function fillExample() {
      const tool = cached.find((t) => t.name === select.value);
      textarea.value = JSON.stringify(exampleFor(tool && tool.inputSchema), null, 2);
    }

    function renderToolItem(tool) {
      const li = h("li", { class: "tool" });
      const head = h("div", {});
      head.appendChild(h("span", { class: "name", text: tool.name }));
      head.appendChild(h("span", { class: `badge ${tool.source || "imperative"}`, text: tool.source || "imperative" }));
      const ann = tool.annotations || {};
      if (ann.readOnlyHint) { head.appendChild(h("span", { class: "badge hint", text: "read-only" })); }
      if (ann.consequentialHint) { head.appendChild(h("span", { class: "badge hint", text: "consequential" })); }
      li.appendChild(head);
      li.appendChild(h("p", { text: tool.description }));
      li.appendChild(h("details", {}, [
        h("summary", { text: "inputSchema" }),
        h("pre", { text: JSON.stringify(tool.inputSchema, null, 2) }),
      ]));
      const use = h("button", { class: "small", type: "button", text: "use" });
      use.addEventListener("click", () => { select.value = tool.name; fillExample(); textarea.focus(); });
      li.appendChild(use);
      return li;
    }

    async function refresh() {
      cached = typeof mc.getTools === "function" ? await mc.getTools() : mc.listTools();
      const previous = select.value;
      toolList.replaceChildren(...cached.map(renderToolItem));
      if (!cached.length) { toolList.appendChild(h("li", { text: "(no tools registered)" })); }
      select.replaceChildren(...cached.map((t) => h("option", { value: t.name, text: t.name })));
      if (cached.some((t) => t.name === previous)) { select.value = previous; } else { fillExample(); }
    }

    function appendLog(name, args, outcome, isError) {
      const li = h("li", {});
      li.appendChild(h("span", { text: `${name}(${JSON.stringify(args)}) -> ` }));
      li.appendChild(h("span", { class: isError ? "error" : "", text: outcome }));
      log.prepend(li);
    }

    async function call() {
      const name = select.value;
      let args;
      try { args = parseInput(textarea.value); }
      catch (err) { result.textContent = `Invalid JSON: ${err.message}`; result.className = "error"; return; }
      try {
        const value = await mc.executeTool(name, JSON.stringify(args));
        const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
        result.textContent = text;
        result.className = "";
        appendLog(name, args, text.length > 120 ? `${text.slice(0, 120)}...` : text, false);
      } catch (err) {
        result.textContent = `Error: ${err.message}`;
        result.className = "error";
        appendLog(name, args, `Error: ${err.message}`, true);
      }
    }

    select.addEventListener("change", fillExample);
    callBtn.addEventListener("click", call);
    if (typeof mc.addEventListener === "function") { mc.addEventListener("toolchange", refresh); }
    refresh();
    return { refresh, call };
  }

  // ----------------------------------------------------------------------------
  // Install
  // ----------------------------------------------------------------------------

  let modelContext = doc.modelContext;
  if (!hasNative) {
    modelContext = new ModelContext();
    Object.defineProperty(doc, "modelContext", { value: modelContext, configurable: true, enumerable: true });
    modelContext._watchDom();
  }

  const onReady = () => installPanel(modelContext);
  if (doc.readyState === "loading") { doc.addEventListener("DOMContentLoaded", onReady); }
  else { onReady(); }

  // Exposed for tests and curious developers.
  global.WebMCPShim = { hasNative, inferFormSchema, validateArgs, ModelContext };
})(window);
