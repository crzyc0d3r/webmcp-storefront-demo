"""A tiny Python re-implementation of the storefront state in ``site/app.js``.

It exists so the offline agent (and the tests) can execute the same tools the
page registers, with the same argument names and the same rules: unknown ids
fail, stock is enforced, and ``checkout`` only exists while signed in. The flight
search uses the same FNV-1a hash as the JavaScript, so both sides return the
same fake flights for the same query.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

JsonDict = dict[str, Any]


class ToolError(ValueError):
    """The tool ran but rejected its arguments or the current state."""


class ToolUnavailable(LookupError):
    """The tool is not offered in the current page state (e.g. checkout while signed out)."""


@dataclass
class Product:
    id: str
    name: str
    price: float
    category: str
    stock: int


def load_products_js(path: Path) -> list[Product]:
    """Parse ``site/products.js`` (a JSON array assigned to a window global)."""
    text = Path(path).read_text(encoding="utf-8")
    start, end = text.index("["), text.rindex("]") + 1
    return [Product(**item) for item in json.loads(text[start:end])]


def fnv1a(text: str) -> int:
    """32-bit FNV-1a, identical to ``fnv1a`` in app.js."""
    value = 2166136261
    for char in text:
        value ^= ord(char)
        value = (value * 16777619) & 0xFFFFFFFF
    return value


def _positive_int(value: Any, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value) or value < 1:
        raise ToolError(f"{what} must be a positive integer")
    return int(value)


class Storefront:
    """Products, cart, login state and orders - the same state machine as the page."""

    def __init__(self, products: list[Product], *, logged_in: bool = False) -> None:
        self.products = products
        self.cart: dict[str, int] = {}
        self.logged_in = False
        self.user: str | None = None
        self.orders: list[JsonDict] = []
        if logged_in:
            self.login()
        self._handlers: dict[str, Callable[[JsonDict], Any]] = {
            "list_products": lambda a: self.list_products(a.get("category")),
            "add_to_cart": lambda a: self.add_to_cart(a["productId"], a.get("quantity", 1)),
            "get_cart": lambda a: self.get_cart(),
            "remove_from_cart": lambda a: self.remove_from_cart(a["productId"], a.get("quantity")),
            "checkout": lambda a: self.checkout(a.get("shippingSpeed", "standard")),
            "search_flights": lambda a: self.search_flights(
                a["from"], a["to"], a.get("date", ""), a.get("passengers", 1), a.get("cabin", "economy")
            ),
        }

    @classmethod
    def from_site(cls, site_dir: Path, *, logged_in: bool = False) -> "Storefront":
        return cls(load_products_js(Path(site_dir) / "products.js"), logged_in=logged_in)

    # -- session -------------------------------------------------------------
    def login(self, user: str = "demo-user") -> None:
        self.logged_in, self.user = True, user

    def logout(self) -> None:
        self.logged_in, self.user = False, None

    def available_tools(self) -> list[str]:
        """Names of the tools the page would register in the current state."""
        names = ["add_to_cart", "get_cart", "list_products", "remove_from_cart", "search_flights"]
        if self.logged_in:
            names.append("checkout")
        return sorted(names)

    def call(self, name: str, args: JsonDict | None = None) -> Any:
        """Dispatch a tool call by name, enforcing state-dependent availability."""
        if name not in self.available_tools():
            raise ToolUnavailable(f'tool "{name}" is not available in the current page state')
        return self._handlers[name](args or {})

    # -- products and cart -----------------------------------------------------
    def find_product(self, product_id: str) -> Product:
        for product in self.products:
            if product.id == product_id:
                return product
        raise ToolError(f'Unknown product id "{product_id}". Call list_products for valid ids.')

    def list_products(self, category: str | None = None) -> JsonDict:
        items = [p for p in self.products if category is None or p.category == category]
        return {"products": [{**asdict(p), "inStock": p.stock > 0} for p in items]}

    def add_to_cart(self, product_id: str, quantity: Any = 1) -> JsonDict:
        product = self.find_product(product_id)
        count = _positive_int(quantity, "quantity")
        current = self.cart.get(product_id, 0)
        if product.stock == 0:
            raise ToolError(f'"{product.name}" is out of stock')
        if current + count > product.stock:
            raise ToolError(f'Only {product.stock} x "{product.name}" in stock (cart already has {current})')
        self.cart[product_id] = current + count
        return {"added": {"productId": product_id, "name": product.name, "quantity": count}, "cart": self.get_cart()}

    def remove_from_cart(self, product_id: str, quantity: Any = None) -> JsonDict:
        product = self.find_product(product_id)
        current = self.cart.get(product_id, 0)
        if current == 0:
            raise ToolError(f'"{product.name}" is not in the cart')
        count = current if quantity is None else _positive_int(quantity, "quantity")
        remaining = max(0, current - count)
        if remaining:
            self.cart[product_id] = remaining
        else:
            del self.cart[product_id]
        return {
            "removed": {"productId": product_id, "name": product.name, "quantity": current - remaining},
            "cart": self.get_cart(),
        }

    def get_cart(self) -> JsonDict:
        items = []
        for product_id, quantity in self.cart.items():
            product = self.find_product(product_id)
            items.append(
                {
                    "productId": product_id,
                    "name": product.name,
                    "unitPrice": product.price,
                    "quantity": quantity,
                    "lineTotal": product.price * quantity,
                }
            )
        total = round(sum(item["lineTotal"] for item in items), 2)
        return {"items": items, "itemCount": sum(item["quantity"] for item in items), "total": total}

    def checkout(self, shipping_speed: str = "standard") -> JsonDict:
        if not self.logged_in:
            raise ToolError("Sign in before checking out")
        summary = self.get_cart()
        if not summary["items"]:
            raise ToolError("The cart is empty")
        shipping = 15 if shipping_speed == "express" else 0
        order = {
            "orderId": f"ORD-{1000 + len(self.orders) + 1}",
            "user": self.user,
            "items": summary["items"],
            "shippingSpeed": shipping_speed,
            "total": round(summary["total"] + shipping, 2),
        }
        for item in summary["items"]:
            self.find_product(item["productId"]).stock -= item["quantity"]
        self.orders.append(order)
        self.cart.clear()
        return {"order": order, "cart": self.get_cart()}

    # -- flights (declarative tool) -------------------------------------------
    def search_flights(
        self, origin: str, destination: str, date: str = "", passengers: Any = 1, cabin: str = "economy"
    ) -> JsonDict:
        if not origin or not destination:
            raise ToolError("Both from and to are required")
        count = _positive_int(passengers, "passengers")
        base = 420 if cabin == "business" else 140
        key = f"{origin.strip().lower()}|{destination.strip().lower()}|{date}"
        flights = []
        for index, carrier in enumerate(["AX", "BV", "CN"]):
            digest = fnv1a(f"{key}#{index}")
            hour = 6 + digest % 14
            minute = ((digest >> 8) % 4) * 15
            price = base + ((digest >> 4) % 250)
            flights.append(
                {
                    "flightId": f"{carrier}{100 + digest % 900}",
                    "from": origin,
                    "to": destination,
                    "date": date or None,
                    "depart": f"{hour:02d}:{minute:02d}",
                    "durationMin": 60 + ((digest >> 12) % 480),
                    "cabin": cabin,
                    "pricePerPassenger": price,
                    "totalPrice": price * count,
                }
            )
        flights.sort(key=lambda f: f["pricePerPassenger"])
        query = {"from": origin, "to": destination, "date": date or None, "passengers": count, "cabin": cabin}
        return {"query": query, "flights": flights}
