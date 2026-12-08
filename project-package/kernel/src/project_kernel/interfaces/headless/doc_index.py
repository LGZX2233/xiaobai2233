"""Generic document/skill index and role-scoped retrieval for hosts (2026-11-02).



This is the first kernel-side implementation of the pattern the web research

confirmed (progressive disclosure + role/layer filter + retrieval + on-demand

body read), generalized beyond skills:



* architecture / requirements / plans (L0)

* module docs (L1)

* error records (governance)

* knowledge/rules (governance)

* skills (shared / project / module-level when present)

* index/navigation files



The index reads only a bounded prefix of each whitelisted asset (4 KiB) and

stores metadata/summary/headings/keywords/digest — never the full body. A host

asks for a role + optional module + query; this module returns a bounded

manifest (selected paths, summaries, scores, excluded reasons) and only reads

full text when ``detail="full"`` is explicitly requested. The output ``selected``

list is directly usable as the MCP ``asset_manifest`` shape.



No third-party dependency: BM25 over metadata is the default; an embedding

retriever can be plugged in by a host later without changing the manifest

contract.

"""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

from .assets import ASSET_URI_PREFIX, list_asset_files

INDEX_SCHEMA = "kernel-doc-index/1"

MANIFEST_SCHEMA = "role-context-manifest/2"

DETAIL_LEVELS = ("index", "summary", "full")

ROLES = ("design", "execution", "closeout")

_PREFIX_BYTES = 4096

_SCAN_BYTES = 65536

_HEADING = re.compile(r"^#{1,4}\s+(.+?)\s*$", re.MULTILINE)

_TITLE_FM = re.compile(r"^title:\s*(.+?)\s*$", re.MULTILINE)

_SUMMARY_FM = re.compile(r"^(?:summary|description):\s*(.+?)\s*$", re.MULTILINE)

_MODULE_NODE_PATH = re.compile(r"project-package/docs/modules/nodes/[^/]+\.md")

_MODULE_SECTION_START = re.compile(r"^(?:#{2,6}[ \t]|`{3,}|~{3,})", re.MULTILINE)

_MODULE_IDENTITY = re.compile(
    r"^\|[^|\r\n]+\|[^|\r\n]+\|[ \t]*\r?\n"
    r"\|[ \t]*:?-+:?[ \t]*\|[ \t]*:?-+:?[ \t]*\|[ \t]*\r?\n"
    r"\|[ \t]*node_id[ \t]*\|[ \t]*`(K-[A-Z0-9-]+)`[ \t]*\|[ \t]*\r?$",
    re.MULTILINE,
)

_MODULE_NON_PROSE = re.compile(
    r"^(?:#|\||<|>|[-+*]\s|\d+[.)]\s|\[(?:toc|目录)\]$|(?:-{3,}|\*{3,}|_{3,})$)",
    re.IGNORECASE,
)

_LATIN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}")

_CJK = re.compile(r"[\u3400-\u9fff]+")

_PROBLEM_LINE = re.compile(r"\*\*Problem statement\*\*:\s*(.+)$", re.MULTILINE)

_CONSTRAINT_LINE = re.compile(
    r"(must|must not|do not|never|only|required|forbidden|不得|必须|禁止|只能|仅|"
    r"不要|不允许|应|须)",
    re.IGNORECASE,
)

_ERROR_CODE = re.compile(
    r"\b(?:INVALID_INPUT|PERMISSION_DENIED|STALE_REVISION|SCOPE_MISMATCH|"
    r"CAPABILITY_UNAVAILABLE|REQUIRED_FACT_UNKNOWN|RESULT_TOO_LARGE|"
    r"TEMPORARY_UNAVAILABLE|UNSUPPORTED_COMMAND)\b"
)


#: Class / layer / role relevance. Entries are metadata-only; paths are still

#: filtered by the asset whitelist before anything is read.

_CLASS_RULES: tuple[tuple[str, str, str], ...] = (
    ("project-package/docs/architecture/", "architecture", "L0"),
    ("project-package/docs/requirements/", "requirement", "L0"),
    ("project-package/docs/plans/", "plan", "L0"),
    ("project-package/docs/modules/", "module", "L1"),
    ("kernel-management/errors/", "error", "governance"),
    ("kernel-management/knowledge/", "knowledge", "governance"),
    ("kernel-management/rules/", "rule", "governance"),
    ("kernel-management/skills/shared/", "skill", "skill-shared"),
    ("kernel-management/skills/project/", "skill", "skill-project"),
    ("project-package/skills/", "skill", "skill-framework"),
    ("kernel-management/skills/", "skill", "skill-module"),
    ("kernel-management/project-index/", "index", "index"),
    ("AGENTS.md", "index", "index"),
)

_ALL_CLASSES = frozenset(
    {
        "architecture",
        "requirement",
        "plan",
        "module",
        "error",
        "knowledge",
        "rule",
        "skill",
        "index",
    }
)
_ROLE_CLASSES: dict[str, frozenset[str]] = {
    "design": _ALL_CLASSES - {"module"},
    "execution": _ALL_CLASSES,
    "closeout": _ALL_CLASSES,
}
_ROLE_WEIGHTS = {
    "architecture": 3.0,
    "requirement": 2.5,
    "plan": 2.0,
    "module": 2.0,
    "error": 2.5,
    "knowledge": 1.5,
    "rule": 2.0,
    "skill": 1.5,
    "index": 1.0,
}


def _classify(rel: str) -> tuple[str, str]:
    if rel == "project-package/docs/modules/README.md":
        return "index", "L0"
    for prefix, kind, layer in _CLASS_RULES:
        if rel == prefix or rel.startswith(prefix):
            if kind == "skill" and not rel.endswith("SKILL.md"):
                return "reference", "skill-meta"
            return kind, layer
    return "reference", "other"


def _module_prose_summary(text: str) -> str:
    """Find the first prose paragraph in a module node's Markdown prefix."""
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        end = next((i for i, line in enumerate(lines[1:], 1) if line.strip() == "---"), len(lines))
        lines = lines[end + 1 :]

    paragraph = []
    fence = ""
    for line in lines:
        stripped = line.strip()
        if fence:
            if stripped.startswith(fence):
                fence = ""
            continue
        if stripped.startswith(("```", "~~~")):
            if paragraph:
                break
            fence = stripped[:3]
            continue
        if not stripped or _MODULE_NON_PROSE.match(stripped):
            if paragraph:
                break
            continue
        paragraph.append(stripped)

    return " ".join(paragraph)[:240]


def _extract_meta(
    text: str,
    rel: str,
    *,
    full_scan_text: str | None = None,
    kind: str = "other",
) -> dict[str, Any]:

    title_match = _TITLE_FM.search(text[:2048])

    title = title_match.group(1) if title_match else None

    scan = (full_scan_text if full_scan_text is not None else text)[:_SCAN_BYTES]

    headings = [item.strip() for item in _HEADING.findall(scan)]

    if not title:
        title = headings[0] if headings else Path(rel).stem

    summary_match = _SUMMARY_FM.search(text[:2048])

    summary = summary_match.group(1) if summary_match else None

    is_module_node = _MODULE_NODE_PATH.fullmatch(rel) is not None

    if is_module_node:
        summary = summary or _module_prose_summary(text)

    elif not summary:
        body = []

        for line in text.splitlines():
            stripped = line.strip()

            if not stripped or stripped.startswith("#") or stripped.startswith("---"):
                continue

            body.append(stripped)

            if len(" ".join(body)) >= 220:
                break

        summary = " ".join(body)[:240]

    if not is_module_node and (summary is None or summary.startswith(">")):
        problem_match = _PROBLEM_LINE.search(text[:_PREFIX_BYTES])
        if problem_match:
            summary = problem_match.group(1).strip()

    keywords = sorted(
        {token.lower() for token in _LATIN.findall(" ".join([title, summary, " ".join(headings)]))}
    )

    cjk = " ".join([title, summary, " ".join(headings)])

    for run in _CJK.findall(cjk):
        for index in range(len(run) - 1):
            keywords.append(run[index : index + 2])

    constraints: list[str] = []
    for line in scan.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if _CONSTRAINT_LINE.search(stripped) or (kind == "error" and _ERROR_CODE.search(stripped)):
            constraints.append(stripped[:240])
            if len(constraints) >= 8:
                break

    return {
        "title": title[:160],
        "summary": summary[:280],
        "headings": headings[:20],
        "keywords": sorted(set(keywords))[:120],
        "constraints": constraints,
    }


def _tokens(text: str) -> list[str]:

    out = [token.lower() for token in _LATIN.findall(text)]

    for run in _CJK.findall(text):
        out.extend(run[index : index + 2] for index in range(max(0, len(run) - 1)))

    return out


class DocIndex:
    def __init__(self, asset_root: Path, *, documents: Mapping[str, bytes] | None = None):
        """Index the default assets or only the document bytes supplied by the caller."""

        self.asset_root = Path(asset_root).resolve()

        self.entries: list[dict[str, Any]] = []

        self._by_path: dict[str, dict[str, Any]] = {}

        self._df: dict[str, int] = {}

        self._avg_len = 0.0

        if documents is None:
            self._build_workspace()
        else:
            self._build(sorted(documents.items()), {})

    def _build_workspace(self) -> None:

        registry_versions: dict[str, str] = {}
        for base in (
            "kernel-management/skills/project",
            "kernel-management/skills/shared",
            "project-package/skills",
        ):
            try:
                registry = json.loads((self.asset_root / base / "registry.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            skills = registry.get("skills") if isinstance(registry, dict) else None
            if not isinstance(skills, list):
                continue
            for skill in skills:
                if not isinstance(skill, dict):
                    continue
                source, version = skill.get("source"), skill.get("version")
                if isinstance(source, str) and source.startswith(base + "/") and isinstance(version, str):
                    registry_versions[source] = version

        documents = (
            (rel, (self.asset_root / Path(*rel.split("/"))).read_bytes())
            for rel in list_asset_files(self.asset_root)
        )
        self._build(documents, registry_versions)

    def _build(
        self, documents: Iterable[tuple[str, bytes]], registry_versions: Mapping[str, str]
    ) -> None:
        for rel, raw in documents:

            digest = hashlib.sha256(raw).hexdigest()

            text = raw[:_PREFIX_BYTES].decode("utf-8", errors="ignore")

            kind, layer = _classify(rel)

            scan_text = raw[:_SCAN_BYTES].decode("utf-8", errors="ignore") if kind == "error" else text

            meta = _extract_meta(text, rel, full_scan_text=scan_text, kind=kind)

            tokens = _tokens(" ".join([meta["title"], meta["summary"], " ".join(meta["headings"]), " ".join(meta["constraints"])]))
            tokens += _tokens(text)

            identity = None
            if _MODULE_NODE_PATH.fullmatch(rel):
                header = _MODULE_SECTION_START.split(text, maxsplit=1)[0]
                identity = _MODULE_IDENTITY.search(header)

            entry = {
                "path": rel,
                "uri": ASSET_URI_PREFIX + rel,
                "class": kind,
                "layer": layer,
                "scope": "module"
                if kind == "module"
                else ("skill-shared" if layer == "skill-shared" else "project"),
                "bytes": len(raw),
                "sha256": digest,
                "title": meta["title"],
                "summary": meta["summary"],
                "headings": meta["headings"],
                "keywords": meta["keywords"],
                "constraints": meta["constraints"],
                "tokens": tokens,
                "skill_version": registry_versions.get(rel),
                "module_id": rel.split("/nodes/", 1)[1].removesuffix(".md")
                if "/nodes/" in rel
                else None,
                "node_id": identity.group(1) if identity else None,
            }

            self.entries.append(entry)

            self._by_path[rel] = entry

            for token in set(tokens):
                self._df[token] = self._df.get(token, 0) + 1

        self._avg_len = (
            (sum(len(entry["tokens"]) for entry in self.entries) / len(self.entries))
            if self.entries
            else 0.0
        )

    def as_index(self) -> dict[str, Any]:

        public = [
            {
                key: entry[key]
                for key in (
                    "path",
                    "uri",
                    "class",
                    "layer",
                    "scope",
                    "bytes",
                    "sha256",
                    "title",
                    "summary",
                    "headings",
                    "keywords",
                    "constraints",
                    "skill_version",
                    "module_id",
                )
            }
            for entry in self.entries
        ]

        return {"schema": INDEX_SCHEMA, "asset_root": str(self.asset_root), "entries": public}

    def _score(self, entry: Mapping[str, Any], query_tokens: Iterable[str]) -> float:

        tokens = set(entry["tokens"])

        score = 0.0

        n = len(self.entries)

        for token in query_tokens:
            if token not in tokens:
                continue

            df = self._df.get(token, 0)

            idf = math.log(1 + (n - df + 0.5) / (df + 0.5))

            tf = entry["tokens"].count(token)

            denom = tf + 1.2 * (1 - 0.75 + 0.75 * len(entry["tokens"]) / max(self._avg_len, 1.0))

            score += idf * (tf * 2.2) / denom

        return score

    def retrieve(
        self,
        *,
        role: str,
        query: str = "",
        modules: Iterable[str] = (),
        top_k: int = 10,
        classes: Iterable[str] | None = None,
        include_errors: bool = True,
    ) -> dict[str, Any]:

        if role not in ROLES:
            raise ValueError(f"role must be one of {ROLES}")

        modules = tuple(dict.fromkeys(modules))

        allowed = _ROLE_CLASSES[role]

        if classes:
            allowed = allowed & frozenset(classes)

        query_tokens = _tokens(query) if query.strip() else []

        scored = []

        excluded = []

        for entry in self.entries:
            if entry["class"] not in allowed:
                excluded.append({"path": entry["path"], "reason": "role_class_filter"})

                continue

            if entry["class"] == "error" and not include_errors:
                excluded.append({"path": entry["path"], "reason": "errors_disabled"})

                continue

            if role == "design" and entry["class"] == "module":
                excluded.append({"path": entry["path"], "reason": "design_uses_module_index_only"})

                continue

            module_match = entry["class"] == "module" and any(
                identity is not None and identity in modules
                for identity in (entry["module_id"], entry["node_id"])
            )
            if entry["class"] == "module" and modules and not module_match:
                excluded.append({"path": entry["path"], "reason": "module_filter"})

                continue

            base = _ROLE_WEIGHTS.get(entry["class"], 1.0)

            if query_tokens:
                score = self._score(entry, query_tokens) * base

            else:
                # Role default: prefer baseline/role specs; errors are recent-only optional.

                score = base

                if role == "design" and entry["path"].endswith(
                    (
                        "current-state.md",
                        "project-intent.md",
                        "execution-flow-mapping.md",
                        "kernel-boundaries.md",
                    )
                ):
                    score += 2.0

                if role == "execution" and entry["path"].endswith(
                    (
                        "current-state.md",
                        "execution-flow-mapping.md",
                        "kernel-boundaries.md",
                        "document-information-architecture.md",
                    )
                ):
                    score += 2.0

            if score <= 0:
                excluded.append({"path": entry["path"], "reason": "no_match"})

                continue

            if entry["path"] in _required_paths(role):
                score += 5.0
            if module_match:
                score += 5.0
            scored.append((score, entry))

        scored.sort(key=lambda item: (-item[0], item[1]["path"]))

        selected = []

        for score, entry in scored[: max(1, top_k)]:
            selected.append(
                {
                    "path": entry["path"],
                    "uri": entry["uri"],
                    "class": entry["class"],
                    "layer": entry["layer"],
                    "scope": entry["scope"],
                    "title": entry["title"],
                    "summary": entry["summary"],
                    "headings": entry["headings"],
                    "keywords": entry["keywords"],
                    "constraints": entry["constraints"],
                    "bytes": entry["bytes"],
                    "sha256": entry["sha256"],
                    "score": round(score, 4),
                    "required_for_role": entry["path"] in _required_paths(role),
                }
            )

        for score, entry in scored[max(1, top_k) :]:
            excluded.append({"path": entry["path"], "reason": "top_k"})

        return {
            "schema": MANIFEST_SCHEMA,
            "role": role,
            "query": query,
            "modules": list(modules),
            "top_k": top_k,
            "index_size": len(self.entries),
            "selected": selected,
            "excluded_count": len(excluded),
            "excluded_sample": excluded[:20],
            "skills": {
                "index": [
                    {
                        "path": entry["path"],
                        "id": "skill-" + hashlib.sha256(entry["path"].encode()).hexdigest()[:16],
                        "scope": entry["scope"],
                        "version": entry["skill_version"],
                        "title": entry["title"],
                        "description": entry["summary"],
                    }
                    for entry in self.entries
                    if entry["class"] == "skill"
                ],
                "note": "shared/project/module scopes are metadata; bodies are read on demand",
            },
            "not_loaded": {
                "total_index_entries": len(self.entries),
                "selected_entries": len(selected),
                "policy": "metadata index only; full body requires detail=full",
            },
        }


def _required_paths(role: str) -> set[str]:

    common = {
        "AGENTS.md",
        "project-package/docs/architecture/current-state.md",
        "project-package/docs/architecture/execution-flow-mapping.md",
        "project-package/docs/requirements/2026-10-12-kernel-boundaries.md",
        "project-package/docs/architecture/document-information-architecture.md",
    }

    if role == "design":
        return common | {
            "project-package/docs/architecture/project-intent.md",
            "project-package/docs/modules/README.md",
        }

    if role == "execution":
        return common

    return common | {
        "project-package/docs/architecture/lifecycle-record-sync.md",
        "project-package/docs/architecture/semantic-records.md",
    }


def build_brief(
    asset_root: Path, selected: Iterable[Mapping[str, Any]], *, max_chars: int = 12000
) -> str:
    """Compact selected facts into a budgeted brief (summaries + constraint lines)."""

    header = "# Kernel role brief (compact; generated from doc index metadata)"
    if max_chars <= len(header):
        return header[: max(0, max_chars)]
    lines = [header]
    used = len(header)

    for entry in selected:
        heading = f"\n## {entry['title']} ({entry['path']})"
        summary = (entry.get("summary") or "")[:280]
        entry_cost = 1 + len(heading) + 1 + len(summary)
        if used + entry_cost > max_chars:
            break

        lines.append(heading)
        lines.append(summary)
        used += entry_cost

        for constraint in entry.get("constraints", [])[:3]:
            bullet = f"- {constraint[:220]}"
            bullet_cost = 1 + len(bullet)
            if used + bullet_cost > max_chars:
                break
            lines.append(bullet)
            used += bullet_cost

    return "\n".join(lines)


def main(argv=None) -> int:

    import argparse

    parser = argparse.ArgumentParser(description="Kernel doc/skill index + role retrieval")

    parser.add_argument("--asset-root", required=True, type=Path)

    parser.add_argument("--role", required=True, choices=ROLES)

    parser.add_argument("--query", default="")

    parser.add_argument("--module", action="append", default=[])

    parser.add_argument("--top-k", type=int, default=10)

    parser.add_argument("--class", action="append", dest="classes", default=[])

    parser.add_argument("--out", type=Path)

    parser.add_argument("--brief-out", type=Path)
    parser.add_argument("--brief-max-chars", type=int, default=12000)

    parser.add_argument("--index-out", type=Path)

    parser.add_argument("--detail", choices=DETAIL_LEVELS, default="summary")

    args = parser.parse_args(argv)

    root = args.asset_root.resolve()

    index = DocIndex(root)

    manifest = index.retrieve(
        role=args.role,
        query=args.query,
        modules=args.module,
        top_k=args.top_k,
        classes=args.classes or None,
    )

    if args.detail == "full":
        for entry in manifest["selected"]:
            path = root / Path(*entry["path"].split("/"))

            entry["content"] = path.read_text(encoding="utf-8", errors="ignore")

    if args.brief_out:
        args.brief_out.parent.mkdir(parents=True, exist_ok=True)

        args.brief_out.write_text(
            build_brief(root, manifest["selected"], max_chars=args.brief_max_chars),
            encoding="utf-8",
        )

    if args.index_out:
        args.index_out.parent.mkdir(parents=True, exist_ok=True)

        args.index_out.write_text(
            json.dumps(index.as_index(), ensure_ascii=False, indent=2), encoding="utf-8"
        )

    text = json.dumps(manifest, ensure_ascii=False, indent=2)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)

        args.out.write_text(text + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "role": manifest["role"],
                "query": manifest["query"],
                "index_size": manifest["index_size"],
                "selected": len(manifest["selected"]),
                "excluded": manifest["excluded_count"],
            },
            ensure_ascii=False,
        )
    )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
