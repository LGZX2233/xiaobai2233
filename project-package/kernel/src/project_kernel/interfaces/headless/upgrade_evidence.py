"""Match upgrade goals to citable evidence in already-loaded public module documents."""

from __future__ import annotations

import posixpath
import re
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import NamedTuple
from urllib.parse import unquote

from .doc_index import _PREFIX_BYTES, DocIndex, _tokens

MODULES = PurePosixPath("project-package/docs/modules")
MODULE_DIRECTORY = MODULES / "README.md"
CONTEXT_SELECTION = MODULES / "context-selection.md"

_HEADING = re.compile(r"^#{1,6}[ \t]+(.+?)\s*$")
_DOC_LINK = re.compile(r"\[([^]\n]+)\]\(([^()\s]+)\)")
_NUMBERED_STEP = re.compile(r"^[0-9]+\.[ \t]+")
_NAMED_ENTRY = re.compile(r"[a-z][a-z0-9]*(?:[._][a-z0-9]+)+|[a-z]{2,}[0-9]+")
_SENTENCE_END = re.compile(r"[。；！？!?]|\.(?=\s|$)")
_ANCHOR = re.compile(r"""<a\s+id=["']([^"']+)["']""")
_MAX_CANDIDATES = 3


class Selection(NamedTuple):
    rows: list[tuple[dict, str, list[dict]]]
    hints_only: bool
    text_matched: bool


class PassageRank(NamedTuple):
    strength: int = 0
    symbol_matches: int = 0
    role_matches: int = 0
    specific_matches: int = 0
    rarity: int = 0
    total_matches: int = 0


def document_lines(text: str) -> Iterator[tuple[int, str, str]]:
    heading = ""
    fence = ""
    for line_number, raw_line in enumerate(text.splitlines(), 1):
        line = raw_line.strip()
        if fence:
            if line.startswith(fence):
                fence = ""
            continue
        if line.startswith(("```", "~~~")):
            fence = line[:3]
            continue
        if match := _HEADING.fullmatch(line):
            heading = match[1]
        yield line_number, heading, line


def _terms(text: str) -> set[str]:
    return {token.rstrip(".:-") for token in _tokens(text)}


def _evidence(
    raw: bytes, path: str, goal_terms: set[str], digest: str, *, required: set[str] | None = None
) -> tuple[dict, list[str]]:
    strongest = ((), 1, "", "")
    best_rank = (-1, False)
    # A named operation in the node's declared role can be explained later in its document.
    content = raw if required else raw[:_PREFIX_BYTES]
    for number, heading, line in document_lines(content.decode("utf-8", errors="ignore")):
        if not line or line.startswith(("|", "<", "---")):
            continue
        snippet = line[:280]
        matched = tuple(sorted(goal_terms & _terms(_visible_prose(line)[:280])))
        if required and not required.intersection(matched):
            continue
        rank = (len(matched), not bool(_HEADING.fullmatch(line)))
        if rank > best_rank:
            best_rank = rank
            strongest = (matched, number, heading, snippet)
    terms, number, heading, snippet = strongest
    source = {"path": path, "sha256": digest, "heading": heading, "line": number, "snippet": snippet}
    return source, list(terms)


def _link_target(path: str, href: str) -> str:
    return posixpath.normpath(posixpath.join(posixpath.dirname(path), href.split("#", 1)[0]))


def _visible_prose(line: str, *, include_labels: bool = True) -> str:
    def mask(link: re.Match[str]) -> str:
        label = f" {link[1]}" if include_labels else ""
        return label.ljust(len(link[0]))

    return _DOC_LINK.sub(mask, line)


def _is_implementation_source(target: str) -> bool:
    path = PurePosixPath(target)
    return (
        target.startswith(("project-package/kernel/src/", "project-package/extensions/"))
        and path.suffix in {".py", ".mjs", ".js", ".ts", ".tsx"}
        and not {"test", "tests", "__tests__", "spec", "specs", "fixtures"}.intersection(path.parts)
        and not path.name.startswith("test_")
        and not path.name.endswith("_test.py")
        and ".test." not in path.name
        and ".spec." not in path.name
    )


def _source_passage(
    raw: bytes,
    path: str,
    terms: set[str],
    specific: set[str],
    title_terms: set[str],
    summary_terms: set[str],
    frequencies: Counter[str],
    *,
    corroborating_role: set[str] | None = None,
) -> tuple[PassageRank, dict]:
    """Prefer a documented implementation entry or a passage grounded in the node's role."""
    best_rank = PassageRank()
    best = {}
    role = corroborating_role or (title_terms | summary_terms)
    title_terms = title_terms & specific
    summary_terms = summary_terms & specific
    for number, heading, line in document_lines(raw.decode("utf-8")):
        links = [(link, _link_target(path, link[2])) for link in _DOC_LINK.finditer(line)]
        links = [(link, target) for link, target in links if _is_implementation_source(target)]
        if not links:
            continue
        prose = _visible_prose(line, include_labels=False)
        ends = [match.end() for match in _SENTENCE_END.finditer(prose)]
        sentence_ids = [bisect_right(ends, link.start()) for link, _ in links]
        link_counts = Counter(sentence_ids)
        for (link, target), sentence_id in zip(links, sentence_ids, strict=True):
            # Include the complete link, even when it occurs after a long table cell or paragraph.
            start = max(0, link.start() - 300)
            end = link.end() + 150
            snippet = line[start:end]
            # Strip complete adjacent links before slicing, so their paths and anchors never count.
            before = prose[start:link.start()]
            after = prose[link.end():end]
            symbol_terms = terms & _terms(f"{link[1]} {PurePosixPath(target).stem}")
            passage_terms = terms & _terms(f"{before} {link[1]} {after}")
            left = [part for part in _SENTENCE_END.split(before) if part.strip(" \t·|")]
            right = _SENTENCE_END.split(after, maxsplit=1)[0]
            local_terms = (terms & _terms(f"{left[-1] if left else ''} {right}")) | symbol_terms
            local_specific = specific & local_terms
            section_terms = title_terms & _terms(heading)
            summary_at_source = summary_terms & local_specific
            title_at_source = title_terms & (local_specific | section_terms)
            named_entry = any(term.isascii() and len(term) >= 4 and frequencies[term] <= 1 for term in symbol_terms)
            # A named expression in prose can be assigned directly only if this is
            # the sole implementation link in its sentence.
            sole_link = link_counts[sentence_id] == 1
            if sole_link:
                named_entry |= any(_NAMED_ENTRY.fullmatch(term) and frequencies[term] <= 1
                                   for term in local_terms)
            if named_entry:
                strength = 3
                matches = local_terms
            elif sole_link and (len(summary_at_source) >= 2 or (
                title_at_source and local_specific and len(local_specific | section_terms) >= 2
            )):
                strength = 2
                matches = local_terms
            elif specific.intersection(symbol_terms) and title_terms.intersection(passage_terms) and (
                len(specific.intersection(passage_terms)) >= 2
            ):
                # A matching implementation label can bind a code link to the wider paragraph.
                strength = 2
                matches = passage_terms | symbol_terms
            else:
                strength = 1
                matches = passage_terms | symbol_terms
            if not matches:
                continue
            specific_terms = specific & matches
            rarity = -min((frequencies[term] for term in specific_terms), default=len(frequencies) + 1)
            rank = PassageRank(
                strength=strength,
                symbol_matches=len(specific & symbol_terms),
                role_matches=len(summary_at_source) if strength >= 2 else len(role & matches),
                specific_matches=len(specific_terms),
                rarity=rarity,
                total_matches=len(matches),
            )
            if rank > best_rank:
                best_rank = rank
                best = {"path": path, "heading": heading, "line": number, "snippet": snippet,
                        "code_path": target, "matched_terms": sorted(matches)}
    return best_rank, best


def _responsibility_evidence(
    raw: bytes, entry: dict, terms: set[str], title_terms: set[str], summary_terms: set[str], frequencies: Counter[str]
) -> tuple[dict, list[str]]:
    exact = {term for term in title_terms | summary_terms if _NAMED_ENTRY.fullmatch(term) and frequencies[term] <= 1}
    if exact:
        # An exact declared operation may have no implementation link on its own evidence line.
        return _evidence(raw, entry["path"], terms, entry["sha256"], required=exact)
    if title_terms and len(summary_terms - title_terms) >= 2:
        # Require the declaring paragraph itself, so matches elsewhere cannot supply the role.
        summary = entry["summary"]
        for number, heading, line in document_lines(raw[:_PREFIX_BYTES].decode("utf-8", errors="ignore")):
            if line and (summary.startswith(line) or line.startswith(summary)):
                snippet = line[:280]
                matched = sorted(terms & _terms(_visible_prose(line)[:280]))
                if len(summary_terms.intersection(matched) - title_terms) >= 2:
                    return {"path": entry["path"], "sha256": entry["sha256"], "heading": heading, "line": number,
                            "snippet": snippet}, matched
    return {}, []


def _navigation_evidence(
    navigation: tuple[list[tuple[int, str, str]], str] | None,
    documents: dict[str, bytes],
    directory_title: str,
    terms: set[str],
    specific: set[str],
) -> dict[str, dict]:
    """A single linked node on a matching work step can corroborate a lead."""
    if navigation is None:
        return {}
    lines, digest = navigation
    path = CONTEXT_SELECTION.as_posix()
    evidence = {}
    for number, heading, line in lines:
        if not _NUMBERED_STEP.match(line):
            continue
        links = list(_DOC_LINK.finditer(line))
        node_links = [link for link in links if _link_target(path, link[2]) in documents]
        if len(node_links) != 1:
            continue
        node_link = node_links[0]
        target = _link_target(path, node_link[2])
        fragment = unquote(node_link[2].partition("#")[2])
        if fragment and not any(
            fragment in _ANCHOR.findall(doc_line) or (
                _HEADING.fullmatch(doc_line)
                and fragment == re.sub(r"[^\w\- ]", "", heading_text.casefold()).replace(" ", "-")
            )
            for _, heading_text, doc_line in document_lines(documents[target].decode("utf-8"))
        ):
            continue
        # The verified module directory title is part of the navigation step. Other link
        # labels, code spans and destination paths cannot donate terms to its target node.
        prose = _DOC_LINK.sub(
            lambda item: item[1] if _link_target(path, item[2]) == MODULE_DIRECTORY.as_posix()
            and item[1] == directory_title else "", line
        )
        prose = re.sub(r"`[^`]*`", "", prose)
        matches = terms & _terms(prose)
        if len(matches) >= 2 and specific.intersection(matches):
            evidence.setdefault(target, {
                "path": path, "sha256": digest, "heading": heading, "line": number, "snippet": line,
                "matched_terms": sorted(matches),
            })
    return evidence


def _automatic_selection(
    index: DocIndex,
    documents: dict[str, bytes],
    selected: list[dict],
    terms: set[str],
    navigation: tuple[list[tuple[int, str, str]], str] | None,
    directory_title: str,
) -> tuple[list[tuple[dict, str, list[dict]]], bool]:
    """Check evidence before applying the result cap. A weak match can aid a manual lookup."""
    frequencies = Counter(term for entry in index.entries
                          for term in terms.intersection(token.rstrip(".:-") for token in entry["tokens"]))
    specific = {term for term in terms if frequencies[term] <= 1 or frequencies[term] * 4 < 3 * len(documents)}
    navigation_by_path = _navigation_evidence(navigation, documents, directory_title, terms, specific)
    candidates = []
    hints = []
    for entry in selected:
        path = entry["path"]
        raw = documents[path]
        title = _terms(entry["title"])
        summary = _terms(entry["summary"])
        role_matches = terms & (title | summary)
        title_terms, summary_terms = specific & title, specific & summary
        summary_first = _SENTENCE_END.split(entry["summary"], maxsplit=1)[0]
        rank, passage = _source_passage(
            raw, path, terms, specific, terms & title, terms & _terms(summary_first), frequencies,
            corroborating_role=role_matches,
        )
        source = {**passage, "sha256": entry["sha256"]} if passage else None
        if rank.strength >= 2:
            candidates.append((rank, entry, "lexical_match", [source]))
            continue
        excerpt, matched = _responsibility_evidence(raw, entry, terms, title_terms, summary_terms, frequencies)
        if matched:
            count = len(matched)
            rank = PassageRank(strength=2, role_matches=count, specific_matches=count, total_matches=count)
            candidates.append((rank, entry, "responsibility_match", [{**excerpt, "matched_terms": matched}]))
            continue
        guide = navigation_by_path.get(path)
        if guide and source and role_matches.intersection(source["matched_terms"]):
            candidates.append((rank, entry, "navigation_match", [source, guide]))
        elif rank.strength and (specific & role_matches or len(role_matches) >= 2):
            hints.append((entry, "weak_lexical_match", [source]))
        elif specific & role_matches:
            excerpt, matched = _evidence(raw, path, specific & role_matches, entry["sha256"])
            if matched:
                hints.append((entry, "weak_lexical_match", [{**excerpt, "matched_terms": matched}]))
    if candidates:
        candidates.sort(key=lambda item: (item[0], item[1]["score"]), reverse=True)
        return [(entry, reason, sources) for _, entry, reason, sources in candidates[:_MAX_CANDIDATES]], False
    # More weak leads add reading cost without supplying independent implementation evidence.
    return sorted(hints, key=lambda item: item[0]["score"], reverse=True)[:1], bool(hints)


def select_candidates(
    index: DocIndex,
    documents: dict[str, bytes],
    goal: str,
    terms: set[str],
    navigation: tuple[list[tuple[int, str, str]], str] | None,
    directory_title: str,
    *,
    explicit: bool,
) -> Selection:
    """Return supported candidates or a bounded reading hint using the same source bytes."""
    entries = index.retrieve(role="execution", top_k=len(documents))["selected"]
    if explicit:
        selected = []
        for entry in entries:
            path = entry["path"]
            raw = documents[path]
            _, passage = _source_passage(raw, path, terms, terms, set(), set(), Counter())
            if passage:
                evidence = {**passage, "sha256": entry["sha256"]}
            else:
                excerpt, matched = _evidence(raw, path, terms, entry["sha256"])
                evidence = {**excerpt, "matched_terms": matched}
            selected.append((entry, "explicit_id", [evidence]))
        return Selection(selected, hints_only=False, text_matched=False)

    lexical = index.retrieve(role="execution", query=goal, top_k=len(documents))["selected"]
    scores = {entry["path"]: entry["score"] for entry in lexical}
    for entry in entries:
        entry["score"] = scores.get(entry["path"], 0)
    selected, hints_only = _automatic_selection(index, documents, entries, terms, navigation, directory_title)
    return Selection(selected, hints_only=hints_only, text_matched=bool(lexical))
