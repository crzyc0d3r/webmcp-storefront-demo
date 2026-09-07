"""The scripted plan against the Python storefront, signed out and signed in."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from agent.agent import PlanStep, main, run_plan
from agent.manifest import build_manifest
from agent.storefront import Storefront, ToolError, ToolUnavailable, fnv1a

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"


def test_plan_signed_out_skips_checkout() -> None:
    store = Storefront.from_site(SITE)
    transcript = run_plan(build_manifest(SITE, logged_in=False), store)
    statuses = [(s.tool, s.status) for s in transcript.steps]
    assert statuses == [
        ("list_products", "ok"),
        ("add_to_cart", "ok"),
        ("get_cart", "ok"),
        ("search_flights", "ok"),
        ("checkout", "skipped"),
    ]
    cart = transcript.steps[2].detail
    assert cart["itemCount"] == 2
    assert cart["items"][0]["productId"] == "sku-1001"
    assert cart["total"] == pytest.approx(2 * 89.0)
    assert store.cart == {"sku-1001": 2}
    assert len(transcript.steps[3].detail["flights"]) == 3


def test_plan_signed_in_checks_out_and_clears_cart() -> None:
    store = Storefront.from_site(SITE, logged_in=True)
    transcript = run_plan(build_manifest(SITE, logged_in=True), store)
    assert [s.status for s in transcript.steps] == ["ok"] * 5
    order = transcript.steps[-1].detail["order"]
    assert order["orderId"] == "ORD-1001"
    assert order["total"] == pytest.approx(178.0)
    assert store.cart == {}
    assert store.find_product("sku-1001").stock == 10


def test_invalid_args_are_caught_before_dispatch() -> None:
    store = Storefront.from_site(SITE)
    plan = [PlanStep("add_to_cart", lambda ctx: {"quantity": 1}, "missing productId")]
    (step,) = run_plan(build_manifest(SITE), store, plan).steps
    assert step.status == "invalid_args"
    assert step.detail == ['missing required property "productId"']
    assert store.cart == {}


def test_storefront_rules() -> None:
    store = Storefront.from_site(SITE)
    with pytest.raises(ToolError, match="Unknown product id"):
        store.add_to_cart("nope")
    with pytest.raises(ToolError, match="out of stock"):
        store.add_to_cart("sku-1005")
    with pytest.raises(ToolError, match="Only 8"):
        store.add_to_cart("sku-1003", 9)
    with pytest.raises(ToolError, match="positive integer"):
        store.add_to_cart("sku-1003", 0)
    store.add_to_cart("sku-1003", 3)
    assert store.remove_from_cart("sku-1003", 1)["cart"]["itemCount"] == 2
    assert store.remove_from_cart("sku-1003")["cart"]["items"] == []
    with pytest.raises(ToolError, match="not in the cart"):
        store.remove_from_cart("sku-1003")
    with pytest.raises(ToolUnavailable):
        store.call("checkout")
    store.login()
    with pytest.raises(ToolError, match="empty"):
        store.call("checkout")


def test_available_tools_track_login() -> None:
    store = Storefront.from_site(SITE)
    assert "checkout" not in store.available_tools()
    store.login()
    assert "checkout" in store.available_tools()
    store.logout()
    assert "checkout" not in store.available_tools()


def test_search_flights_is_deterministic_and_matches_js_hash() -> None:
    assert fnv1a("") == 2166136261
    assert fnv1a("a") == 0xE40C292C  # well-known FNV-1a test vector
    store = Storefront.from_site(SITE)
    first = store.call("search_flights", {"from": "Denver", "to": "Reno", "passengers": 2})
    second = store.call("search_flights", {"from": "denver ", "to": "RENO", "passengers": 2})
    assert [f["flightId"] for f in first["flights"]] == [f["flightId"] for f in second["flights"]]
    assert all(f["totalPrice"] == 2 * f["pricePerPassenger"] for f in first["flights"])
    prices = [f["pricePerPassenger"] for f in first["flights"]]
    assert prices == sorted(prices)
    with pytest.raises(ToolError):
        store.call("search_flights", {"from": "", "to": "Reno"})


def test_cli_json_output(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["--site-dir", str(SITE), "--logged-in", "--format", "openai", "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["logged_in"] is True
    assert payload["tools"][0]["type"] == "function"
    assert payload["transcript"]["steps"][-1]["status"] == "ok"
