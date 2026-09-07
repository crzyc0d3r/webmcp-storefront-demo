"""Build the WebMCP tool manifest an LLM would receive, without a browser.

Two sources feed the manifest:

* declarative tools: ``<form toolname="..." tooldescription="...">`` elements in
  ``site/index.html``; their JSON Schema is inferred from the form fields with the
  same rules the shim uses in the browser (stdlib ``html.parser``, no bs4);
* imperative tools: ``site/tools.json``, a mirror of the ``registerTool`` calls
  in ``site/app.js`` (name, description, inputSchema, annotations, availability).

The result is a list of :class:`ToolSpec` objects that can be rendered in the
format any tool-calling model expects (:func:`to_llm_tools`).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

SKIPPED_INPUT_TYPES = frozenset({"submit", "button", "reset", "image", "hidden", "file"})
FIELD_TAGS = frozenset({"input", "select", "textarea"})
STRING_FORMATS = {
    "date": "date",
    "email": "email",
    "url": "uri",
    "time": "time",
    "datetime-local": "date-time",
}

JsonDict = dict[str, Any]


@dataclass
class ToolSpec:
    """One callable tool as an agent would see it."""

    name: str
    description: str
    input_schema: JsonDict
    annotations: JsonDict = field(default_factory=dict)
    source: str = "imperative"  # "imperative" | "declarative"
    availability: str = "always"  # "always" | "logged_in"

    def to_dict(self) -> JsonDict:
        """MCP-style dictionary (camelCase ``inputSchema``)."""
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema,
            "annotations": self.annotations,
            "source": self.source,
            "availability": self.availability,
        }


# ---------------------------------------------------------------------------
# HTML parsing
# ---------------------------------------------------------------------------


@dataclass
class FieldNode:
    """A form control collected while parsing."""

    tag: str
    attrs: dict[str, str | None]
    label_text: str = ""
    options: list[tuple[str, str]] = field(default_factory=list)  # (value, title)
    text: list[str] = field(default_factory=list)

    @property
    def name(self) -> str | None:
        return self.attrs.get("name")

    @property
    def input_type(self) -> str:
        return (self.attrs.get("type") or "text").lower()

    @property
    def required(self) -> bool:
        return "required" in self.attrs


@dataclass
class FormNode:
    """A ``<form toolname>`` element and its controls, in document order."""

    attrs: dict[str, str | None]
    fields: list[FieldNode] = field(default_factory=list)

    @property
    def toolname(self) -> str | None:
        return self.attrs.get("toolname")

    @property
    def description(self) -> str:
        return _clean(self.attrs.get("tooldescription") or "")


def _clean(text: str) -> str:
    """Collapse whitespace the way rendered label text would."""
    return " ".join(text.split())


class DeclarativeToolParser(HTMLParser):
    """Collect ``<form toolname tooldescription>`` elements, their fields, labels and options."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.forms: list[FormNode] = []
        self._form: FormNode | None = None
        self._label: dict[str, Any] | None = None
        self._select: FieldNode | None = None
        self._option: dict[str, Any] | None = None
        self._textarea: FieldNode | None = None
        self._labels_for: dict[str, str] = {}
        self._all_fields: list[FieldNode] = []

    # -- start tags ---------------------------------------------------------
    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        if tag == "form":
            if attr_map.get("toolname") is not None and attr_map.get("tooldescription") is not None:
                self._form = FormNode(attrs=attr_map)
            return
        if tag == "label":
            self._label = {"for": attr_map.get("for"), "text": [], "fields": []}
            return
        if tag == "option" and self._select is not None:
            self._option = {"value": attr_map.get("value"), "text": []}
            return
        if tag in FIELD_TAGS and self._form is not None:
            node = FieldNode(tag=tag, attrs=attr_map)
            self._form.fields.append(node)
            self._all_fields.append(node)
            if self._label is not None and self._label["for"] is None:
                self._label["fields"].append(node)
            if tag == "select":
                self._select = node
            elif tag == "textarea":
                self._textarea = node

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    # -- end tags -----------------------------------------------------------
    def handle_endtag(self, tag: str) -> None:
        if tag == "form" and self._form is not None:
            self.forms.append(self._form)
            self._form = None
        elif tag == "label" and self._label is not None:
            text = _clean("".join(self._label["text"]))
            if self._label["for"]:
                self._labels_for[self._label["for"]] = text
            for node in self._label["fields"]:
                node.label_text = node.label_text or text
            self._label = None
        elif tag == "option" and self._option is not None and self._select is not None:
            title = _clean("".join(self._option["text"]))
            value = self._option["value"] if self._option["value"] is not None else title
            self._select.options.append((value, title))
            self._option = None
        elif tag == "select":
            self._select = None
        elif tag == "textarea":
            self._textarea = None

    # -- text ---------------------------------------------------------------
    def handle_data(self, data: str) -> None:
        if self._option is not None:
            self._option["text"].append(data)
        elif self._label is not None:
            self._label["text"].append(data)
        elif self._textarea is not None:
            self._textarea.text.append(data)

    # -- post-processing ----------------------------------------------------
    def finish(self) -> list[FormNode]:
        """Resolve ``<label for=id>`` associations and return the forms."""
        for node in self._all_fields:
            if not node.label_text:
                node_id = node.attrs.get("id")
                if node_id and node_id in self._labels_for:
                    node.label_text = self._labels_for[node_id]
        return self.forms


# ---------------------------------------------------------------------------
# Schema inference (mirrors inferFormSchema in site/webmcp-shim.js)
# ---------------------------------------------------------------------------


def _number(value: str | None) -> float | int | None:
    if value is None:
        return None
    try:
        number = float(value)
    except ValueError:
        return None
    return int(number) if number.is_integer() else number


def _description(node: FieldNode) -> str:
    """toolparamdescription > associated label text > aria-description."""
    explicit = node.attrs.get("toolparamdescription")
    if explicit:
        return _clean(explicit)
    if node.label_text:
        return node.label_text
    aria = node.attrs.get("aria-description")
    return _clean(aria) if aria else ""


def _field_schema(node: FieldNode) -> JsonDict:
    schema: JsonDict
    if node.tag == "select":
        schema = {"type": "string"}
        if node.options:
            schema["anyOf"] = [{"type": "string", "const": v, "title": t} for v, t in node.options]
            schema["enum"] = [v for v, _ in node.options]
    elif node.tag == "textarea":
        schema = {"type": "string"}
    elif node.input_type in ("number", "range"):
        schema = {"type": "number"}
        minimum, maximum = _number(node.attrs.get("min")), _number(node.attrs.get("max"))
        if minimum is not None:
            schema["minimum"] = minimum
        if maximum is not None:
            schema["maximum"] = maximum
    elif node.input_type == "checkbox":
        schema = {"type": "boolean"}
    else:
        schema = {"type": "string"}
        fmt = STRING_FORMATS.get(node.input_type)
        if fmt:
            schema["format"] = fmt
    description = _description(node)
    if description:
        schema["description"] = description
    return schema


def infer_input_schema(form: FormNode) -> JsonDict:
    """Turn a form's controls into a JSON Schema object (document order, radio groups merged)."""
    properties: JsonDict = {}
    required: list[str] = []
    for node in form.fields:
        name = node.name
        if not name:
            continue
        if node.tag == "input" and node.input_type in SKIPPED_INPUT_TYPES:
            continue
        if node.tag == "input" and node.input_type == "radio":
            group = properties.setdefault(name, {"type": "string", "enum": []})
            group["enum"].append(node.attrs.get("value") or "on")
            if node.required and name not in required:
                required.append(name)
            continue
        if name in properties:
            continue
        properties[name] = _field_schema(node)
        if node.required:
            required.append(name)
    schema: JsonDict = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    return schema


def parse_declarative_tools(html: str) -> list[ToolSpec]:
    """Extract every ``<form toolname tooldescription>`` from an HTML document as a tool."""
    parser = DeclarativeToolParser()
    parser.feed(html)
    parser.close()
    tools: list[ToolSpec] = []
    seen: set[str] = set()
    for form in parser.finish():
        name = form.toolname
        if not name or name in seen:
            continue
        seen.add(name)
        tools.append(
            ToolSpec(
                name=name,
                description=form.description,
                input_schema=infer_input_schema(form),
                annotations={"autosubmit": "toolautosubmit" in form.attrs},
                source="declarative",
            )
        )
    return tools


# ---------------------------------------------------------------------------
# Imperative tools and the combined manifest
# ---------------------------------------------------------------------------


def load_imperative_tools(path: Path) -> list[ToolSpec]:
    """Read the ``tools.json`` mirror of the ``registerTool`` calls in app.js."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    tools = data["tools"] if isinstance(data, dict) else data
    return [
        ToolSpec(
            name=item["name"],
            description=item["description"],
            input_schema=item.get("inputSchema", {"type": "object", "properties": {}}),
            annotations=item.get("annotations", {}),
            source="imperative",
            availability=item.get("availability", "always"),
        )
        for item in tools
    ]


def build_manifest(site_dir: Path, *, logged_in: bool = False) -> list[ToolSpec]:
    """Combine declarative and imperative tools for the given page state, sorted by name."""
    site_dir = Path(site_dir)
    declarative = parse_declarative_tools((site_dir / "index.html").read_text(encoding="utf-8"))
    imperative = load_imperative_tools(site_dir / "tools.json")
    tools = [t for t in imperative if t.availability == "always" or logged_in] + declarative
    return sorted(tools, key=lambda t: t.name)


def to_llm_tools(tools: list[ToolSpec], flavor: str = "mcp") -> list[JsonDict]:
    """Render the manifest in the wire format of a tool-calling API.

    ``mcp``       -> ``{"name", "description", "inputSchema"}``
    ``anthropic`` -> ``{"name", "description", "input_schema"}``
    ``openai``    -> ``{"type": "function", "function": {"name", "description", "parameters"}}``
    """
    rendered: list[JsonDict] = []
    for tool in tools:
        if flavor == "anthropic":
            rendered.append({"name": tool.name, "description": tool.description, "input_schema": tool.input_schema})
        elif flavor == "openai":
            rendered.append(
                {
                    "type": "function",
                    "function": {"name": tool.name, "description": tool.description, "parameters": tool.input_schema},
                }
            )
        elif flavor == "mcp":
            rendered.append({"name": tool.name, "description": tool.description, "inputSchema": tool.input_schema})
        else:
            raise ValueError(f"unknown flavor {flavor!r}; expected mcp, anthropic or openai")
    return rendered


# ---------------------------------------------------------------------------
# Argument validation (mirrors validateArgs in the shim)
# ---------------------------------------------------------------------------

_TYPE_CHECKS = {
    "string": lambda v: isinstance(v, str),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "null": lambda v: v is None,
}


def validate_args(schema: JsonDict, args: Any) -> list[str]:
    """Return human-readable problems with ``args``; an empty list means it is acceptable."""
    if schema.get("type") != "object":
        return []
    if not isinstance(args, dict):
        return ["input must be a JSON object"]
    problems: list[str] = []
    for key in schema.get("required", []):
        if key not in args:
            problems.append(f'missing required property "{key}"')
    properties = schema.get("properties", {})
    for key, value in args.items():
        prop = properties.get(key)
        if prop is None:
            if schema.get("additionalProperties") is False:
                problems.append(f'unexpected property "{key}"')
            continue
        check = _TYPE_CHECKS.get(prop.get("type", ""))
        if check and not check(value):
            problems.append(f'property "{key}" should be {prop["type"]}')
        if "enum" in prop and value not in prop["enum"]:
            problems.append(f'property "{key}" must be one of {json.dumps(prop["enum"])}')
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if "minimum" in prop and value < prop["minimum"]:
                problems.append(f'"{key}" must be >= {prop["minimum"]}')
            if "maximum" in prop and value > prop["maximum"]:
                problems.append(f'"{key}" must be <= {prop["maximum"]}')
    return problems
