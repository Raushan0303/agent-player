"""Per-session optimization advice, derived only from what the transcript proves.

Each tip: level (bad|warn|good), title (≤ 5 words), metric (the number behind
it), action (one imperative line). Ordered worst first. No tip without a number.
"""

from __future__ import annotations

import time
from collections import Counter

CACHE_TTL_MS = 60 * 60_000  # Claude Code writes 1h-TTL cache entries


def _k(n: float) -> str:
    return f"{n / 1e6:.1f}M" if n >= 1e6 else f"{n / 1e3:.0f}k" if n >= 1e3 else str(int(n))


def coach(s, summary: dict) -> list[dict]:
    from .sessions import price_for  # local import: avoid cycle

    tips: list[dict] = []
    add = lambda level, title, metric, action: tips.append(dict(level=level, title=title, metric=metric, action=action))
    t = s.tokens
    price = price_for(s.model)
    ctx, window = summary["ctx"], summary["ctxWindow"]
    fill = ctx / window if window else 0
    reread = ctx * price["read"] / 1e6  # what every next turn pays just to re-read context

    # 1. context weight
    if fill >= 0.75:
        add("bad", "Context nearly full", f"{fill:.0%} · {_k(ctx)}", "Write a handoff note, then start a fresh session from it.")
    elif fill >= 0.4 or ctx >= 300_000:
        add("warn", "Heavy context", f"{_k(ctx)} · ${reread:.2f}/turn", "Run /compact with a focus line, or split the next feature into a new session.")

    # 2. cache health
    cin = t["cacheRead"] + t["cacheWrite"] + t["input"]
    if cin > 50_000:
        hit = t["cacheRead"] / cin
        if hit < 0.6:
            add("warn", "Cache churn", f"{hit:.0%} hit", "Keep model, effort, MCP servers and CLAUDE.md stable mid-session; each change re-writes the prefix.")
        elif hit >= 0.85:
            add("good", "Cache healthy", f"{hit:.0%} hit", "Keep the prefix stable.")

    # 3. cache about to go cold while you're away
    now = time.time() * 1000
    idle = now - summary["updatedAt"] if summary.get("updatedAt") else 0
    if summary["status"] == "waiting" and ctx > 80_000:
        left = (CACHE_TTL_MS - idle) / 60_000
        rewrite = ctx * price["write"] / 1e6
        if 0 < left < 20:
            add("warn", "Cache expiring", f"{left:.0f} min left", f"Reply now, or the next turn re-writes {_k(ctx)} (≈${rewrite:.2f}).")
    elif summary["status"] == "idle" and ctx > 80_000 and idle > CACHE_TTL_MS:
        add("warn", "Cold cache", f"resume ≈ ${ctx * price['write'] / 1e6:.2f}", "Resuming re-writes the whole context; start fresh with a summary if the old history isn't needed.")

    # 4. re-reading the same files
    rereads = sorted(((f["r"], p) for p, f in s.files.items() if f["r"] >= 3), reverse=True)
    if rereads:
        n, p = rereads[0]
        name = p.rsplit("/", 1)[-1]
        add("warn", "Re-reading files", f"{name} ×{n}" + (f" +{len(rereads) - 1}" if len(rereads) > 1 else ""),
            "Ask for targeted reads (offset/limit) or keep the key facts in the prompt.")

    # 5. failing tools
    tools = sum(s.tool_counts.values())
    if tools >= 8 and s.errors >= 3 and s.errors / tools > 0.12:
        failing = Counter(st["tool"] for st in s.steps if st.get("tool") and st.get("ok") is False).most_common(1)
        top = f" · mostly {failing[0][0]}" if failing else ""
        add("bad" if s.errors / tools > 0.25 else "warn", "Steps failing", f"{s.errors}/{tools}{top}",
            "Check the failing step below; fix the env or permission once instead of letting it retry.")

    # 6. huge tool outputs
    if s.big_outputs:
        add("warn", "Huge tool outputs", f"{s.big_outputs} × >20k chars", "Pipe through head/grep or ask for summaries; raw dumps stay in context forever.")

    # 7. exploration that belongs in a subagent
    reads = sum(n for k, n in s.tool_counts.items() if k in ("Read", "Grep", "Glob", "WebFetch", "WebSearch"))
    if reads >= 40 and not s.subagents:
        add("warn", "Exploring in main thread", f"{reads} reads", "Delegate broad searches to a subagent; only its conclusion lands in your context.")

    # 8. one session, many topics
    if s.prompts >= 25:
        add("warn", "Long multi-topic session", f"{s.prompts} prompts", "One session per feature keeps context small and the history useful.")

    # 9. user interrupts = misaligned plan
    if s.interrupts >= 3:
        add("warn", "Frequent corrections", f"{s.interrupts} interrupts", "Agree the plan first (Discuss mode), then switch to Build.")

    order = {"bad": 0, "warn": 1, "good": 2}
    return sorted(tips, key=lambda x: order[x["level"]])
