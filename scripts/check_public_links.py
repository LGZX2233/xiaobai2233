"""Validate all local Markdown links and enforce public-boundary hygiene."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
LINK_RE = re.compile(r"!\[[^\]]*\]\(([^)]+)\)|\[[^\]]+\]\(([^)]+)\)")
FORBIDDEN_PATTERNS = (
    ("private_dir", re.compile(r"kernel-management/private")),
    ("uncertain_dir", re.compile(r"\buncertain/")),
    ("bare_private_repo", re.compile(r"https://github\.com/LGZX2233/xiaobai(?!/|2233)(?=[\s'\)\]>]|$)|https://github\.com/LGZX2233/xiaobai/")),
)


def main() -> int:
    broken: list[str] = []
    leaks: list[str] = []
    checked_md = 0

    for md in sorted(ROOT.rglob("*.md")):
        rel_parts = md.relative_to(ROOT).parts
        if ".git" in rel_parts or ".validation-tmp" in rel_parts:
            continue
        checked_md += 1
        text = md.read_text(encoding="utf-8", errors="replace")
        for line_no, line in enumerate(text.splitlines(), start=1):
            for match in LINK_RE.finditer(line):
                raw_target = (match.group(1) or match.group(2) or "").strip()
                if not raw_target or raw_target.startswith(("http://", "https://", "mailto:", "#")):
                    continue
                target_path = raw_target.split("#", 1)[0].split("?", 1)[0]
                if not target_path:
                    continue
                resolved = (md.parent / target_path).resolve()
                if not resolved.is_relative_to(ROOT) or not resolved.exists():
                    broken.append(f"{md.relative_to(ROOT).as_posix()}:{line_no} -> {raw_target}")

    for path in sorted(ROOT.rglob("*")):
        if not path.is_file():
            continue
        rel_path = path.relative_to(ROOT)
        if ".git" in rel_path.parts or ".validation-tmp" in rel_path.parts:
            continue
        rel = rel_path.as_posix()
        if any(bad in rel for bad in ("__pycache__/", "node_modules/", ".pytest_cache/")):
            leaks.append(f"forbidden_cache:{rel}")
            continue
        if rel == "scripts/check_public_links.py":
            continue
        if path.suffix.lower() not in {".md", ".py", ".mjs", ".js", ".json", ".yml", ".yaml", ".toml", ".html"}:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        if "17788389268" in text:
            leaks.append(f"personal_phone:{rel}")
        for label, rx in FORBIDDEN_PATTERNS:
            if not rx.search(text):
                continue
            if label == "private_dir":
                leaks.append(f"{label}:{rel}")
            elif label == "bare_private_repo":
                leaks.append(f"{label}:{rel}")
            elif label == "uncertain_dir" and rel.endswith((".md", ".html", ".yml", ".yaml")):
                leaks.append(f"{label}:{rel}")

    if broken or leaks:
        print(json.dumps({"ok": False, "checked_markdown_files": checked_md, "broken_links": broken, "leaks": leaks}, ensure_ascii=True, indent=2))
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "checked_markdown_files": checked_md,
                "broken_links": 0,
                "leaks": 0,
            },
            ensure_ascii=True,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
