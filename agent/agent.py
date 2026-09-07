"""Offline WebMCP "agent": build the tool manifest, then run a scripted plan against it.

This mirrors what a browser agent does, minus the browser and minus the model:

1. discover tools - declarative ``<form toolname>`` elements parsed from ``site/index.html``
   and the imperative tools mirrored in ``site/tools.json`` (``agent/manifest.py``);
2. render them as the JSON-Schema tool list a model would receive;
3. run a fixed plan (``list_products -> add_to_cart -> get_cart -> search_flights -> checkout``)
   where a scripted planner stands in for the LLM, and every call is validated against the
   tool's schema before it is dispatched to the Python storefront (``agent/storefront.py``).

Run: ``python agent/agent.py [--logged-in] [--format mcp|anthropic|openai] [--json]``
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

if __package__ in (None, ""):  # allow `python agent/agent.py` as well as `python -m agent.agent`
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.manifest import ToolSpec, build_manifest, to_llm_tools, validate_args  # noqa: E402
from agent.storefront import Storefront, ToolError, ToolUnavailable  # noqa: E402

JsonDict = dict[str, Any]
ArgsBuilder = Callable[[dict[str, Any]], JsonDict]


@dataclass
class PlanStep:
    """One intended tool call; ``build_args`` may use earlier results (keyed by tool name)."""

    tool: str
    build_args: ArgsBuilder
    why: str


@dataclass
class StepResult:
    tool: str
    args: JsonDict
    status: str  # ok | skipped | invalid_args | error
    detail: Any = None

    def to_dict(self) -> JsonDict:
        return {"tool": self.tool, "args": self.args, "status": self.status, "detail": self.detail}


@dataclass
class Transcript:
    tools_offered: list[str]
    steps: list[StepResult] = field(default_factory=list)

    def to_dict(self) -> JsonDict:
        return {"tools_offered": self.tools_offered, "steps": [s.to_dict() for s in self.steps]}


def scripted_plan() -> list[PlanStep]:
    """The plan a model would produce for: 'buy two of the first product, then look for flights'."""
    return [
        PlanStep("list_products", lambda ctx: {}, "discover valid product ids"),
        PlanStep(
            "add_to_cart",
            lambda ctx: {"productId": ctx["list_products"]["products"][0]["id"], "quantity": 2},
            "add two units of the first product",
        ),
        PlanStep("get_cart", lambda ctx: {}, "confirm the cart contents and total"),
        PlanStep(
            "search_flights",
            lambda ctx: {"from": "Denver", "to": "Reno", "passengers": 2, "cabin": "economy"},
            "declarative form tool: search flights to the trailhead",
        ),
        PlanStep("checkout", lambda ctx: {"shippingSpeed": "standard"}, "place the order (needs sign-in)"),
    ]


def run_plan(tools: list[ToolSpec], store: Storefront, plan: list[PlanStep] | None = None) -> Transcript:
    """Execute the plan: skip tools the page does not offer, validate args, dispatch, record."""
    by_name = {t.name: t for t in tools}
    transcript = Transcript(tools_offered=sorted(by_name))
    context: dict[str, Any] = {}
    for step in plan or scripted_plan():
        spec = by_name.get(step.tool)
        if spec is None:
            transcript.steps.append(StepResult(step.tool, {}, "skipped", "tool not offered in the current page state"))
            continue
        args = step.build_args(context)
        problems = validate_args(spec.input_schema, args)
        if problems:
            transcript.steps.append(StepResult(step.tool, args, "invalid_args", problems))
            continue
        try:
            result = store.call(step.tool, args)
        except (ToolError, ToolUnavailable) as err:
            transcript.steps.append(StepResult(step.tool, args, "error", str(err)))
            continue
        context[step.tool] = result
        transcript.steps.append(StepResult(step.tool, args, "ok", result))
    return transcript


# ---------------------------------------------------------------------------
# Presentation
# ---------------------------------------------------------------------------


def _summarise(value: Any, limit: int = 110) -> str:
    text = json.dumps(value, separators=(",", ":"))
    return text if len(text) <= limit else text[: limit - 3] + "..."


def print_manifest(tools: list[ToolSpec], flavor: str, logged_in: bool) -> None:
    state = "signed in" if logged_in else "signed out"
    print(f"== Tool manifest ({state}): {len(tools)} tools, {flavor} format ==")
    for tool in tools:
        props = tool.input_schema.get("properties", {})
        required = set(tool.input_schema.get("required", []))
        params = ", ".join(f"{k}{'*' if k in required else ''}:{v.get('type', '?')}" for k, v in props.items())
        print(f"  {tool.name:<17} [{tool.source:<11}] ({params}) - {tool.description}")
    print()
    print("Rendered for the model:")
    print(json.dumps(to_llm_tools(tools, flavor), indent=2))
    print()


def print_transcript(transcript: Transcript) -> None:
    print("== Scripted plan ==")
    for index, step in enumerate(transcript.steps, start=1):
        print(f"  {index}. {step.tool}({_summarise(step.args)}) -> {step.status}: {_summarise(step.detail)}")
    print()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--site-dir",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "site",
        help="folder containing index.html, tools.json and products.js (default: ../site)",
    )
    parser.add_argument("--logged-in", action="store_true", help="simulate a signed-in session (enables checkout)")
    parser.add_argument("--format", choices=["mcp", "anthropic", "openai"], default="mcp", help="tool list format")
    parser.add_argument("--json", action="store_true", help="print a single JSON document instead of text")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    tools = build_manifest(args.site_dir, logged_in=args.logged_in)
    store = Storefront.from_site(args.site_dir, logged_in=args.logged_in)
    transcript = run_plan(tools, store)
    if args.json:
        payload = {
            "logged_in": args.logged_in,
            "tools": to_llm_tools(tools, args.format),
            "transcript": transcript.to_dict(),
        }
        print(json.dumps(payload, indent=2))
    else:
        print_manifest(tools, args.format, args.logged_in)
        print_transcript(transcript)
    failed = [s for s in transcript.steps if s.status in ("invalid_args", "error")]
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
