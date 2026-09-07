# webmcp-storefront-demo

A self-contained demo of **WebMCP**, the browser API proposed by the Chrome and Edge
teams that lets a web page declare its actions as callable tools, so that a visiting
agent can call `add_to_cart({productId: "sku-1001"})` instead of hunting for the right
button and clicking it.

The demo is a tiny fake storefront (products, a cart, a flight-search form) written as
static HTML/JS with no build step. It shows:

* **imperative tools** registered from JavaScript with
  `document.modelContext.registerTool({...})`: `list_products`, `add_to_cart`,
  `get_cart`, `remove_from_cart`, and `checkout`;
* a **declarative tool**: a plain `<form toolname="search_flights" tooldescription="...">`
  whose JSON Schema the browser infers from the inputs;
* a tool list that **follows page state**: `checkout` only exists while the user is
  signed in (a fake "Sign in" button toggles it, and the agent sees the change live);
* a **shim** (`site/webmcp-shim.js`) that polyfills `document.modelContext` in browsers
  that do not ship WebMCP yet and renders an **Agent panel**, i.e. what the browser's
  agent would see: the live tool list with schemas, and a JSON box to invoke any tool;
* an **offline Python agent** (`agent/agent.py`) that builds the same tool manifest
  from the HTML and a JSON export, renders it as the tool list an LLM would receive,
  and runs a scripted plan against a Python re-implementation of the storefront, so
  the whole thing is testable without a browser or a model.

Official documentation: [WebMCP on developer.chrome.com](https://developer.chrome.com/docs/ai/webmcp)
([imperative API](https://developer.chrome.com/docs/ai/webmcp/imperative-api),
[declarative API](https://developer.chrome.com/docs/ai/webmcp/declarative-api)),
the [WebMCP explainer](https://github.com/webmachinelearning/webmcp) in the W3C Web
Machine Learning Community Group, and Google's
[webmcp-tools demos](https://github.com/GoogleChromeLabs/webmcp-tools).

## Why this matters: six ways an agent can reach an app

| # | Route | Who has to build something | Where it runs | Weak spot |
|---|-------|----------------------------|---------------|-----------|
| 1 | **Raw API** (REST/GraphQL) | The site must publish and document an API; the agent needs credentials | Agent's backend | API keys, OAuth flows, no UI for the user to watch |
| 2 | **Backend MCP server** ([Model Context Protocol](https://modelcontextprotocol.io)) | Someone wraps the API as MCP tools | A separate process next to the model | Still needs credentials; tool list is static; the user's browser session is not involved |
| 3 | **Computer use** (screenshots + clicks) | Nothing on the site | Agent drives a screen | Slow, brittle, expensive; every step is an interpretation |
| 4 | **Browser automation** (DOM scraping, Playwright-style) | Nothing on the site | Agent drives a browser | Selectors break, bot detection, CAPTCHAs, no notion of "what is this button for" |
| 5 | **WebMCP** (this demo) | The site adds `registerTool` calls or `toolname` attributes | **The user's own browser tab** | Early: one browser family, standard not final |
| 6 | **Site's built-in assistant** | The site builds and hosts its own chat + model | Inside the site | Locked to the site's model; the user's own agent cannot use it |

Where WebMCP sits:

* **It runs in the user's signed-in session.** No API key, no OAuth dance: the tool
  executes in the page, with the user's cookies and permissions, exactly as if they had
  clicked.
* **The tool list follows page state.** Sign in and `checkout` appears; sign out and it is
  gone. The agent is never offered something the page cannot do right now.
* **The UI stays in front of the user.** Tools run visibly in the page (the cart updates,
  the form gets filled), so the user can watch, intervene, and trust what happened.
  Sensitive tools can be flagged with `consequentialHint` so the agent confirms first.
* **Any model can call it.** Tools are described with JSON Schema, the same format MCP,
  OpenAI-style and Anthropic-style tool calling already use. `agent/manifest.py` renders
  the manifest in all three shapes.
* **It is a progressive enhancement.** Pages without tools keep working; agents without
  WebMCP fall back to routes 3 and 4.

Early status (as of the docs linked above): the API ships in Chromium-based browsers
behind `chrome://flags/#enable-webmcp-testing` and an origin trial; the explainer is a
community-group proposal, not a finished standard, and names/details may still change.
That is why this repo ships a shim: the demo works in any modern browser today, and when
the native API is present the shim steps aside and only renders the panel.

## Code map

```
webmcp-storefront-demo/
├── site/                     static site, no build step
│   ├── index.html            product / cart / flight-search UI; the <form toolname="search_flights"> declarative tool
│   ├── styles.css            page styles (the agent panel injects its own)
│   ├── products.js           product catalog as a JSON array on window.STOREFRONT_PRODUCTS (shared with Python)
│   ├── app.js                page state, rendering, registerTool() calls, login toggle that adds/removes `checkout`
│   ├── webmcp-shim.js        polyfill for document.modelContext + declarative schema inference + Agent panel
│   └── tools.json            mirror of the imperative tool definitions (name, description, inputSchema, annotations)
├── agent/                    offline agent side (stdlib only)
│   ├── manifest.py           html.parser-based <form toolname> parser, tools.json loader, manifest builder, arg validator
│   ├── storefront.py         Python re-implementation of the storefront state machine (same rules, same fake flights)
│   └── agent.py              CLI: build manifest -> print tool list -> run scripted plan -> transcript
├── tests/
│   ├── test_manifest.py      schema inference (types, labels, required, enums, ignored forms), login-state manifest
│   ├── test_plan.py          the scripted plan signed out / signed in, storefront rules, CLI JSON output
│   ├── test_shim_cross_check.py  JS shim and Python parser must infer identical schemas (skips without jsdom)
│   ├── shim.test.mjs         runtime tests of the shim + app.js in jsdom (npm test)
│   ├── load_site.mjs         jsdom loader used by the Node tests
│   └── dump_tools.mjs        prints the shim's tool list as JSON for the cross-check
├── package.json              `npm run check` (node --check), `npm test` (jsdom), `npm run serve`
├── requirements.txt          pytest (the code itself needs only the standard library)
└── pytest.ini
```

How the pieces fit:

* `app.js` owns the state and registers tools; it never talks to the panel directly.
* `webmcp-shim.js` is loaded first. If `document.modelContext` is missing it installs one
  (`registerTool`, `unregisterTool`, `listTools`, `getTools`, `executeTool`, the
  `toolchange` event, AbortSignal-based unregistration) and watches the DOM for
  `<form toolname tooldescription>` elements. Either way it renders the Agent panel,
  which re-reads the tool list on every `toolchange`.
* `tools.json` is the offline export of the imperative tools. `tests/shim.test.mjs` fails
  if it drifts from what `app.js` actually registers.
* `agent/manifest.py` re-implements the shim's schema inference in Python so that the
  offline agent (and CI) sees exactly the same manifest as the browser.

```mermaid
flowchart LR
  subgraph Page["Storefront page (site/)"]
    UI["index.html<br/>products, cart, flight form"]
    APP["app.js<br/>state + registerTool()"]
    FORM["form toolname=search_flights<br/>(declarative)"]
    UI --> APP
  end
  subgraph MC["document.modelContext"]
    NATIVE["native (Chrome/Edge, flag or origin trial)"]
    SHIM["webmcp-shim.js polyfill<br/>+ Agent panel"]
  end
  APP -- "registerTool(tool, AbortSignal)" --> MC
  FORM -- "schema inferred from inputs" --> MC
  MC -- "tool list + JSON Schema" --> AGENT["browser agent / LLM"]
  AGENT -- "executeTool(name, JSON)" --> MC
  MC -- "execute() or fill form + submit" --> APP
  subgraph Offline["Offline agent (agent/)"]
    HTML["index.html"] --> MAN["manifest.py"]
    TJ["tools.json"] --> MAN
    MAN -- "same manifest" --> PLAN["agent.py scripted plan"]
    PLAN -- "validated calls" --> SF["storefront.py"]
  end
```

## Running it

Serve the site over HTTP and open it in any modern browser:

```bash
python -m http.server -d site 8000
# then open http://localhost:8000
```

What to try in the page:

1. The **Agent panel** on the right lists five tools. Expand `inputSchema` on
   `search_flights` to see the schema inferred from the form (`from`/`to` required,
   `passengers` as a bounded number, `cabin` as an enum built from the `<select>`).
2. Pick `add_to_cart`, keep the pre-filled JSON, press **Call tool**: the cart updates in
   the page and the call appears in the Activity feed as an agent action.
3. Press **Sign in**: `checkout` appears in the tool list; press **Sign out** and it
   disappears. That is the `toolchange` event doing its job.
4. Call `search_flights`: the form is filled and submitted, and the page hands the results
   back through `SubmitEvent.respondWith()`.

To see the *native* API instead of the shim, use a Chromium browser with
`chrome://flags/#enable-webmcp-testing` enabled; the panel badge switches from `shim` to
`native modelContext`. The Chrome team's
[Model Context Tool Inspector extension](https://developer.chrome.com/docs/ai/webmcp#imitate-agent-chat-with-the-inspector-extension)
is the official equivalent of the panel.

Offline agent (no browser needed):

```bash
python agent/agent.py                      # signed-out manifest + plan (checkout is skipped)
python agent/agent.py --logged-in          # checkout becomes available and succeeds
python agent/agent.py --format openai      # render the tool list in OpenAI function format
python agent/agent.py --json --logged-in   # machine-readable manifest + transcript
```

Tests:

```bash
pip install -r requirements.txt
python -m pytest                           # Python: schema inference, manifest, plan (jsdom cross-check skips if absent)
npm run check                              # node --check on the three scripts
npm install && npm test                    # jsdom runtime tests of the shim, the panel and tools.json mirroring
```

## Sample output

`python agent/agent.py` (trimmed):

```
== Tool manifest (signed out): 5 tools, mcp format ==
  add_to_cart       [imperative ] (productId*:string, quantity:number) - Add a product to the shopping cart by product id.
  get_cart          [imperative ] () - Return the current cart: line items, item count and total.
  list_products     [imperative ] (category:string) - List the products in the catalog with id, name, price, category and stock.
  remove_from_cart  [imperative ] (productId*:string, quantity:number) - Remove a product from the cart (all units unless quantity is given).
  search_flights    [declarative] (from*:string, to*:string, date:string, passengers:number, cabin:string) - Search available flights between two cities

Rendered for the model:
[
  {
    "name": "add_to_cart",
    "description": "Add a product to the shopping cart by product id.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "productId": { "type": "string", "description": "Product id from list_products, e.g. sku-1001.", "examples": ["sku-1001"] },
        "quantity": { "type": "number", "description": "How many units to add (default 1).", "minimum": 1 }
      },
      "required": ["productId"]
    }
  },
  ...
]

== Scripted plan ==
  1. list_products({}) -> ok: {"products":[{"id":"sku-1001","name":"Trail Running Shoes","price":89.0,...
  2. add_to_cart({"productId":"sku-1001","quantity":2}) -> ok: {"added":{"productId":"sku-1001","name":"Trail Running Shoes","quantity":2},...
  3. get_cart({}) -> ok: {"items":[{"productId":"sku-1001","name":"Trail Running Shoes","unitPrice":89.0,"quantity":2,"lineTotal":178.0}],...
  4. search_flights({"from":"Denver","to":"Reno","passengers":2,"cabin":"economy"}) -> ok: {"query":{...},"flights":[{"flightId":...
  5. checkout({}) -> skipped: "tool not offered in the current page state"
```

With `--logged-in`, step 5 becomes
`checkout({"shippingSpeed":"standard"}) -> ok: {"order":{"orderId":"ORD-1001",...}}` and
the cart is empty afterwards.

`npm test`:

```
ok 1 - the shim installs document.modelContext and lists imperative + declarative tools
ok 2 - tools.json mirrors the imperative registrations in app.js
ok 3 - checkout appears on sign-in and disappears on sign-out (toolchange fires)
ok 4 - executeTool validates input against the schema and runs the tool
ok 5 - declarative search_flights fills the form, submits it and returns respondWith() data
ok 6 - the agent panel renders the tool list and updates live
ok 7 - declarative tools follow DOM changes
```

## Notes and limitations

* The shim implements the subset of the proposal needed for the demo. It does not model
  cross-origin `exposedTo`/`fromOrigins`, the `tools` permissions policy, origin
  isolation, or the `:tool-form-active` pseudo-class (a CSS class of the same name stands
  in for it).
* `SubmitEvent.agentInvoked` and `respondWith()` are emulated by dispatching a synthetic
  submit event; a real browser also navigates when the page does not call
  `preventDefault()`.
* Schema inference follows the rules described in the declarative API docs
  (`toolparamdescription` > `<label>` > `aria-description`; `required` from the attribute;
  `<select>`/radio groups as enums; number/date/email types). Browsers may infer more or
  differently as the proposal evolves.
* The storefront is fake: no network, no persistence; reloading the page resets it.
