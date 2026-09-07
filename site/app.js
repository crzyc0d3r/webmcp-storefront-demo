/*
 * app.js - the storefront itself: page state, rendering, and WebMCP tool registration.
 *
 * Imperative tools (registered with document.modelContext.registerTool):
 *   list_products, add_to_cart, get_cart, remove_from_cart  - always available
 *   checkout                                                - only while signed in
 * Declarative tool (the <form toolname="search_flights"> in index.html): the browser
 * (or the shim) infers its schema; this file only handles the submit event.
 *
 * The tool definitions below are mirrored in tools.json so that an offline agent
 * (agent/agent.py) can build the same manifest without a browser.
 */
(function () {
  "use strict";

  const state = {
    products: window.STOREFRONT_PRODUCTS || [],
    cart: new Map(),        // productId -> quantity
    loggedIn: false,
    user: null,
    orders: [],
    flights: [],
  };

  const $ = (selector) => document.querySelector(selector);
  const money = (value) => `$${value.toFixed(2)}`;

  // ---------------------------------------------------------------------------
  // Storefront logic (shared by the UI handlers and the tools)
  // ---------------------------------------------------------------------------

  function findProduct(productId) {
    const product = state.products.find((p) => p.id === productId);
    if (!product) { throw new Error(`Unknown product id "${productId}". Call list_products for valid ids.`); }
    return product;
  }

  function listProducts(category) {
    const items = category ? state.products.filter((p) => p.category === category) : state.products;
    return { products: items.map((p) => ({ ...p, inStock: p.stock > 0 })) };
  }

  function addToCart(productId, quantity = 1) {
    const product = findProduct(productId);
    if (!Number.isInteger(quantity) || quantity < 1) { throw new Error("quantity must be a positive integer"); }
    const current = state.cart.get(productId) || 0;
    if (product.stock === 0) { throw new Error(`"${product.name}" is out of stock`); }
    if (current + quantity > product.stock) {
      throw new Error(`Only ${product.stock} x "${product.name}" in stock (cart already has ${current})`);
    }
    state.cart.set(productId, current + quantity);
    return { added: { productId, name: product.name, quantity }, cart: cartSummary() };
  }

  function removeFromCart(productId, quantity) {
    const product = findProduct(productId);
    const current = state.cart.get(productId) || 0;
    if (current === 0) { throw new Error(`"${product.name}" is not in the cart`); }
    const toRemove = quantity === undefined ? current : quantity;
    if (!Number.isInteger(toRemove) || toRemove < 1) { throw new Error("quantity must be a positive integer"); }
    const remaining = Math.max(0, current - toRemove);
    if (remaining === 0) { state.cart.delete(productId); } else { state.cart.set(productId, remaining); }
    return { removed: { productId, name: product.name, quantity: current - remaining }, cart: cartSummary() };
  }

  function cartSummary() {
    const items = Array.from(state.cart, ([productId, quantity]) => {
      const product = findProduct(productId);
      return { productId, name: product.name, unitPrice: product.price, quantity, lineTotal: product.price * quantity };
    });
    const total = items.reduce((sum, item) => sum + item.lineTotal, 0);
    return { items, itemCount: items.reduce((n, item) => n + item.quantity, 0), total: Math.round(total * 100) / 100 };
  }

  function checkout(shippingSpeed = "standard") {
    if (!state.loggedIn) { throw new Error("Sign in before checking out"); }
    const summary = cartSummary();
    if (!summary.items.length) { throw new Error("The cart is empty"); }
    const shipping = shippingSpeed === "express" ? 15 : 0;
    const order = {
      orderId: `ORD-${1000 + state.orders.length + 1}`,
      user: state.user,
      items: summary.items,
      shippingSpeed,
      total: Math.round((summary.total + shipping) * 100) / 100,
    };
    for (const item of summary.items) { findProduct(item.productId).stock -= item.quantity; }
    state.orders.push(order);
    state.cart.clear();
    return { order, cart: cartSummary() };
  }

  /** 32-bit FNV-1a hash, also implemented in agent/storefront.py so both sides agree. */
  function fnv1a(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash;
  }

  function searchFlights({ from, to, date = "", passengers = 1, cabin = "economy" }) {
    if (!from || !to) { throw new Error("Both from and to are required"); }
    const base = cabin === "business" ? 420 : 140;
    const key = `${from.trim().toLowerCase()}|${to.trim().toLowerCase()}|${date}`;
    const carriers = ["AX", "BV", "CN"];
    const flights = carriers.map((carrier, i) => {
      const hash = fnv1a(`${key}#${i}`);
      const hour = 6 + (hash % 14);
      const minute = ((hash >>> 8) % 4) * 15;
      const durationMin = 60 + ((hash >>> 12) % 480);
      const price = base + ((hash >>> 4) % 250);
      return {
        flightId: `${carrier}${100 + (hash % 900)}`,
        from, to, date: date || null,
        depart: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
        durationMin,
        cabin,
        pricePerPassenger: price,
        totalPrice: price * passengers,
      };
    });
    flights.sort((a, b) => a.pricePerPassenger - b.pricePerPassenger);
    return { query: { from, to, date: date || null, passengers, cabin }, flights };
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined) { node.textContent = text; }
    return node;
  }

  function logActivity(who, message) {
    const item = el("li");
    item.appendChild(el("span", `who ${who}`, who === "agent" ? "agent" : "you"));
    item.appendChild(document.createTextNode(message));
    $("#activity").prepend(item);
  }

  function renderProducts() {
    const list = $("#product-list");
    list.replaceChildren();
    for (const product of state.products) {
      const li = el("li");
      const info = el("div");
      info.appendChild(el("div", "name", product.name));
      info.appendChild(el("div", "meta", `${product.id} - ${product.category} - ${money(product.price)}`));
      if (product.stock === 0) { info.appendChild(el("div", "meta out-of-stock", "out of stock")); }
      const button = el("button", "secondary", "Add");
      button.disabled = product.stock === 0;
      button.addEventListener("click", () => {
        try { addToCart(product.id, 1); logActivity("you", ` added ${product.name}`); }
        catch (err) { window.alert(err.message); }
        renderAll();
      });
      li.append(info, button);
      list.appendChild(li);
    }
  }

  function renderCart() {
    const list = $("#cart-items");
    const summary = cartSummary();
    list.replaceChildren();
    if (!summary.items.length) { list.appendChild(el("li", "meta", "Your cart is empty.")); }
    for (const item of summary.items) {
      const li = el("li");
      const info = el("div");
      info.appendChild(el("div", "name", `${item.name} x ${item.quantity}`));
      info.appendChild(el("div", "meta", money(item.lineTotal)));
      const button = el("button", "danger", "Remove");
      button.addEventListener("click", () => {
        removeFromCart(item.productId);
        logActivity("you", ` removed ${item.name}`);
        renderAll();
      });
      li.append(info, button);
      list.appendChild(li);
    }
    $("#cart-total").textContent = money(summary.total);
    const checkoutBtn = $("#checkout-btn");
    checkoutBtn.disabled = !state.loggedIn || !summary.items.length;
    checkoutBtn.textContent = state.loggedIn ? "Check out" : "Sign in to check out";
    const orders = $("#orders");
    orders.replaceChildren(...state.orders.map((o) => el("li", "", `${o.orderId}: ${o.items.length} line(s), ${money(o.total)} (${o.shippingSpeed})`)));
  }

  function renderAuth() {
    $("#auth-status").textContent = state.loggedIn ? `Signed in as ${state.user}` : "Browsing as guest";
    $("#login-btn").textContent = state.loggedIn ? "Sign out" : "Sign in";
  }

  function renderFlights() {
    const list = $("#flight-results");
    list.replaceChildren();
    for (const flight of state.flights) {
      const li = el("li");
      li.appendChild(el("div", "name", `${flight.flightId} ${flight.from} -> ${flight.to} at ${flight.depart}`));
      li.appendChild(el("div", "meta", `${flight.durationMin} min, ${flight.cabin}, ${money(flight.totalPrice)} total`));
      list.appendChild(li);
    }
  }

  function renderAll() {
    renderProducts();
    renderCart();
    renderAuth();
    renderFlights();
  }

  // ---------------------------------------------------------------------------
  // WebMCP: imperative tool registration
  // ---------------------------------------------------------------------------

  /** Wrap a tool implementation so every agent call shows up in the Activity feed. */
  function traced(name, fn) {
    return async (args, context) => {
      logActivity("agent", ` called ${name}(${JSON.stringify(args)})`);
      try {
        const result = await fn(args, context);
        renderAll();
        return result;
      } catch (err) {
        renderAll();
        throw err;
      }
    };
  }

  const BASE_TOOLS = [
    {
      name: "list_products",
      description: "List the products in the catalog with id, name, price, category and stock.",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["footwear", "apparel", "gear"], description: "Optional category filter." },
        },
      },
      annotations: { readOnlyHint: true },
      execute: traced("list_products", ({ category } = {}) => listProducts(category)),
    },
    {
      name: "add_to_cart",
      description: "Add a product to the shopping cart by product id.",
      inputSchema: {
        type: "object",
        properties: {
          productId: { type: "string", description: "Product id from list_products, e.g. sku-1001.", examples: ["sku-1001"] },
          quantity: { type: "number", description: "How many units to add (default 1).", minimum: 1 },
        },
        required: ["productId"],
      },
      annotations: { readOnlyHint: false },
      execute: traced("add_to_cart", ({ productId, quantity = 1 }) => addToCart(productId, quantity)),
    },
    {
      name: "get_cart",
      description: "Return the current cart: line items, item count and total.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: traced("get_cart", () => cartSummary()),
    },
    {
      name: "remove_from_cart",
      description: "Remove a product from the cart (all units unless quantity is given).",
      inputSchema: {
        type: "object",
        properties: {
          productId: { type: "string", description: "Product id of the cart line to remove.", examples: ["sku-1001"] },
          quantity: { type: "number", description: "Units to remove; omit to remove the whole line.", minimum: 1 },
        },
        required: ["productId"],
      },
      annotations: { readOnlyHint: false },
      execute: traced("remove_from_cart", ({ productId, quantity }) => removeFromCart(productId, quantity)),
    },
  ];

  const CHECKOUT_TOOL = {
    name: "checkout",
    description: "Place an order for everything in the cart. Only available while the user is signed in.",
    inputSchema: {
      type: "object",
      properties: {
        shippingSpeed: { type: "string", enum: ["standard", "express"], description: "Express adds a flat $15." },
      },
    },
    annotations: { readOnlyHint: false, consequentialHint: true },
    execute: traced("checkout", ({ shippingSpeed = "standard" } = {}) => checkout(shippingSpeed)),
  };

  let checkoutController = null;

  /** Keep the tool list in step with page state: `checkout` exists only while signed in. */
  async function syncCheckoutTool() {
    const mc = document.modelContext;
    if (state.loggedIn && !checkoutController) {
      checkoutController = new AbortController();
      await mc.registerTool(CHECKOUT_TOOL, { signal: checkoutController.signal });
    } else if (!state.loggedIn && checkoutController) {
      checkoutController.abort(); // aborting the signal unregisters the tool
      checkoutController = null;
    }
  }

  async function registerBaseTools() {
    for (const tool of BASE_TOOLS) { await document.modelContext.registerTool(tool); }
  }

  // ---------------------------------------------------------------------------
  // UI events
  // ---------------------------------------------------------------------------

  function toggleLogin() {
    state.loggedIn = !state.loggedIn;
    state.user = state.loggedIn ? "demo-user" : null;
    logActivity("you", state.loggedIn ? " signed in" : " signed out");
    renderAll();
    syncCheckoutTool();
  }

  function onCheckoutClick() {
    try { const { order } = checkout("standard"); logActivity("you", ` placed ${order.orderId}`); }
    catch (err) { window.alert(err.message); }
    renderAll();
  }

  /**
   * Submit handler for the declarative tool. `event.agentInvoked` is true when an agent
   * called the tool; `event.respondWith(promise)` hands the result back to the agent.
   */
  function onFlightSubmit(event) {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const args = {
      from: String(data.get("from") || ""),
      to: String(data.get("to") || ""),
      date: String(data.get("date") || ""),
      passengers: Number(data.get("passengers") || 1),
      cabin: String(data.get("cabin") || "economy"),
    };
    const who = event.agentInvoked ? "agent" : "you";
    try {
      const result = searchFlights(args);
      state.flights = result.flights;
      logActivity(who, ` searched flights ${args.from} -> ${args.to}`);
      renderFlights();
      if (event.agentInvoked) { event.respondWith(Promise.resolve(result)); }
    } catch (err) {
      if (event.agentInvoked) { event.respondWith(Promise.reject(err)); } else { window.alert(err.message); }
    }
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function init() {
    if (!document.modelContext) {
      window.alert("document.modelContext is missing: load webmcp-shim.js before app.js");
      return;
    }
    $("#login-btn").addEventListener("click", toggleLogin);
    $("#checkout-btn").addEventListener("click", onCheckoutClick);
    $("#flight-form").addEventListener("submit", onFlightSubmit);
    renderAll();
    await registerBaseTools();
    await syncCheckoutTool();
    window.dispatchEvent(new Event("storefront-ready"));
  }

  window.storefront = { state, listProducts, addToCart, removeFromCart, cartSummary, checkout, searchFlights, toggleLogin };
  init();
})();
