"""Schema inference for declarative <form toolname> tools and the combined manifest."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from agent.manifest import (
    ToolSpec,
    build_manifest,
    load_imperative_tools,
    parse_declarative_tools,
    to_llm_tools,
    validate_args,
)

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"

MINIMAL_FORM = """
<form toolname="search_flights" tooldescription="Search available flights between two cities">
  <input name="from"><input name="to"><button type="submit">Search</button>
</form>
"""

RICH_FORM = """
<form toolname="book_table" tooldescription="  Book a table   at the bistro " toolautosubmit>
  <label for="guest">Guest name</label>
  <input id="guest" name="guest" type="text" required>
  <label>Party size <input name="size" type="number" min="1" max="12" required></label>
  <input name="email" type="email" aria-description="Confirmation email">
  <input name="when" type="date">
  <input name="window" type="checkbox">
  <label for="seating">Seating</label>
  <select id="seating" name="seating" toolparamdescription="Where to sit">
    <option value="inside">Inside</option>
    <option value="patio">Patio</option>
  </select>
  <input type="radio" name="course" value="two">
  <input type="radio" name="course" value="three">
  <textarea name="notes"></textarea>
  <input type="hidden" name="csrf" value="x">
  <input type="submit" value="Book">
</form>
<form tooldescription="not a tool: no toolname"><input name="x"></form>
<form toolname="no_description"><input name="y"></form>
"""


def test_minimal_form_from_the_spec_example() -> None:
    (tool,) = parse_declarative_tools(MINIMAL_FORM)
    assert tool.name == "search_flights"
    assert tool.source == "declarative"
    assert tool.description == "Search available flights between two cities"
    assert tool.input_schema == {
        "type": "object",
        "properties": {"from": {"type": "string"}, "to": {"type": "string"}},
    }


def test_rich_form_types_labels_required_and_ignored_forms() -> None:
    tools = parse_declarative_tools(RICH_FORM)
    assert [t.name for t in tools] == ["book_table"]
    tool = tools[0]
    assert tool.description == "Book a table at the bistro"
    assert tool.annotations == {"autosubmit": True}
    props = tool.input_schema["properties"]
    assert list(props) == ["guest", "size", "email", "when", "window", "seating", "course", "notes"]
    assert props["guest"] == {"type": "string", "description": "Guest name"}
    assert props["size"] == {"type": "number", "minimum": 1, "maximum": 12, "description": "Party size"}
    assert props["email"] == {"type": "string", "format": "email", "description": "Confirmation email"}
    assert props["when"] == {"type": "string", "format": "date"}
    assert props["window"] == {"type": "boolean"}
    assert props["seating"]["enum"] == ["inside", "patio"]
    assert props["seating"]["anyOf"][1] == {"type": "string", "const": "patio", "title": "Patio"}
    assert props["seating"]["description"] == "Where to sit"  # toolparamdescription beats the label
    assert props["course"] == {"type": "string", "enum": ["two", "three"]}
    assert props["notes"] == {"type": "string"}
    assert "csrf" not in props
    assert tool.input_schema["required"] == ["guest", "size"]


def test_site_index_declares_search_flights() -> None:
    tools = parse_declarative_tools((SITE / "index.html").read_text(encoding="utf-8"))
    assert [t.name for t in tools] == ["search_flights"]
    schema = tools[0].input_schema
    assert schema["required"] == ["from", "to"]
    assert list(schema["properties"]) == ["from", "to", "date", "passengers", "cabin"]
    assert schema["properties"]["passengers"] == {
        "type": "number",
        "minimum": 1,
        "maximum": 9,
        "description": "Number of travellers, 1-9",
    }
    assert schema["properties"]["cabin"]["enum"] == ["economy", "business"]
    assert schema["properties"]["date"] == {"type": "string", "format": "date", "description": "Departure date"}


def test_tools_json_mirrors_app_js_tool_names() -> None:
    mirrored = {t.name for t in load_imperative_tools(SITE / "tools.json")}
    app_js = (SITE / "app.js").read_text(encoding="utf-8")
    registered = set(re.findall(r'^\s*name:\s*"([a-z_]+)",$', app_js, flags=re.MULTILINE))
    assert registered == mirrored == {"list_products", "add_to_cart", "get_cart", "remove_from_cart", "checkout"}


def test_imperative_schemas_are_well_formed() -> None:
    for tool in load_imperative_tools(SITE / "tools.json"):
        schema = tool.input_schema
        assert schema["type"] == "object"
        assert isinstance(schema.get("properties"), dict)
        assert set(schema.get("required", [])) <= set(schema["properties"])
        assert tool.availability in ("always", "logged_in")


def test_manifest_follows_login_state() -> None:
    signed_out = [t.name for t in build_manifest(SITE, logged_in=False)]
    signed_in = [t.name for t in build_manifest(SITE, logged_in=True)]
    assert signed_out == ["add_to_cart", "get_cart", "list_products", "remove_from_cart", "search_flights"]
    assert signed_in == ["add_to_cart", "checkout", "get_cart", "list_products", "remove_from_cart", "search_flights"]


def test_to_llm_tools_flavors() -> None:
    tool = ToolSpec("t", "desc", {"type": "object", "properties": {}})
    assert to_llm_tools([tool], "mcp") == [{"name": "t", "description": "desc", "inputSchema": tool.input_schema}]
    assert to_llm_tools([tool], "anthropic")[0]["input_schema"] == tool.input_schema
    assert to_llm_tools([tool], "openai")[0] == {
        "type": "function",
        "function": {"name": "t", "description": "desc", "parameters": tool.input_schema},
    }
    with pytest.raises(ValueError):
        to_llm_tools([tool], "nope")


def test_validate_args_reports_problems() -> None:
    schema = json.loads((SITE / "tools.json").read_text(encoding="utf-8"))["tools"][1]["inputSchema"]
    assert validate_args(schema, {"productId": "sku-1001", "quantity": 2}) == []
    assert validate_args(schema, {}) == ['missing required property "productId"']
    assert 'property "quantity" should be number' in validate_args(schema, {"productId": "x", "quantity": "2"})
    assert '"quantity" must be >= 1' in validate_args(schema, {"productId": "x", "quantity": 0})
    assert validate_args(schema, ["not", "an", "object"]) == ["input must be a JSON object"]
