"""Deterministic Python-only static checks over immutable byte snapshots."""

from __future__ import annotations

import ast
import json

from ...contracts import sha256_digest
from .root_snapshot import canonical_path, file_bytes

CHECKER_VERSION = "execution-flow-python-static.0.2.0"
CHECKER_SCHEMA = "execution_flow.checker.v0.1.0"


def covers(pattern, path):
    literal = pattern[:-3] if pattern.endswith("/**") else pattern
    canonical_path(literal)
    return path.startswith(literal + "/") if pattern.endswith("/**") else path == literal


def analyze(snapshot, modules, architecture):
    files = file_bytes(snapshot)
    by_id = {m["module_id"]: m for m in modules}
    declarations = {m["module_id"]: m for m in architecture.get("modules", [])}
    issues = []

    def issue(check, status, detail, path=None):
        issues.append({"check_id": check, "status": status, "detail": detail, "path": path})

    if len(by_id) != len(modules) or len(declarations) != len(architecture.get("modules", [])):
        issue("owner", "fail", "duplicate module identities")
    if set(by_id) != set(declarations):
        issue("metadata", "stale", "architecture/module contract identities differ")
    prefixes = {}

    def function_signature(node):
        return {"kind": "async_function" if isinstance(node, ast.AsyncFunctionDef) else "function",
                "arguments": ast.dump(node.args, include_attributes=False),
                "returns": ast.dump(node.returns, include_attributes=False) if node.returns else None,
                "decorators": [ast.dump(item, include_attributes=False) for item in node.decorator_list],
                "type_parameters": [ast.dump(item, include_attributes=False) for item in getattr(node, "type_params", [])]}
    for mid, declared in sorted(declarations.items()):
        prefix = declared.get("python_prefix", "")
        if prefix is None or prefix == "":
            issue("metadata", "unknown", "Python package mapping is not declared")
        elif not isinstance(prefix, str) or any(not p.isidentifier() for p in prefix.split(".")):
            issue("metadata", "fail", "invalid or duplicate Python module prefix")
        elif prefix in prefixes:
            issue("metadata", "fail", "invalid or duplicate Python module prefix")
        else:
            prefixes[prefix] = mid
        metadata_path = declared.get("metadata_path")
        if metadata_path is None or metadata_path == "":
            issue("metadata", "unknown", "module metadata path is not declared")
            continue
        try:
            metadata = json.loads(files[metadata_path])
        except (KeyError, ValueError, TypeError, UnicodeError):
            issue("metadata", "stale", "module metadata missing or invalid", metadata_path)
            continue
        expected = by_id.get(mid, {})
        keys = ("module_id", "owner", "paths", "public_interfaces", "allowed_dependencies", "forbidden_dependencies")
        if any(metadata.get(key) != expected.get(key) for key in keys):
            issue("metadata", "stale", "actual metadata differs from exact module contract", metadata_path)

    owners = {}
    python_modules = {}
    trees = {}
    interfaces = {}
    for path, data in sorted(files.items()):
        matched = [m["module_id"] for m in modules if any(covers(p, path) for p in m["paths"])]
        if len(matched) != 1:
            issue("owner", "fail", "path must have exactly one module owner", path)
            continue
        owners[path] = mid = matched[0]
        if not path.endswith(".py"):
            continue
        prefix = declarations.get(mid, {}).get("python_prefix", "")
        roots = [p[:-3] for p in by_id[mid]["paths"] if p.endswith("/**") and path.startswith(p[:-2])]
        if len(roots) != 1 or not prefix:
            issue("imports", "unknown", "cannot resolve Python source root", path)
            continue
        suffix = path[len(roots[0]) + 1:-3].replace("/", ".")
        if suffix == "__init__":
            suffix = ""
        elif suffix.endswith(".__init__"):
            suffix = suffix[:-9]
        name = prefix + ("." + suffix if suffix else "")
        if name in python_modules:
            issue("imports", "fail", "duplicate Python import name", path)
        python_modules[name] = (mid, path)
        try:
            tree = ast.parse(data, filename=path)
        except (SyntaxError, ValueError, UnicodeError):
            issue("syntax", "unknown", "Python source cannot be statically parsed", path)
            continue
        trees[path] = (name, tree)
        interfaces[name] = {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):
                interfaces[name][node.name] = function_signature(node)
            elif isinstance(node, ast.ClassDef) and not node.name.startswith("_"):
                interfaces[name][node.name] = {"kind": "class", "bases": [ast.dump(item, include_attributes=False) for item in node.bases],
                    "keywords": [ast.dump(item, include_attributes=False) for item in node.keywords],
                    "decorators": [ast.dump(item, include_attributes=False) for item in node.decorator_list],
                    "type_parameters": [ast.dump(item, include_attributes=False) for item in getattr(node, "type_params", [])],
                    "methods": {method.name: function_signature(method)
                                for method in node.body if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef))
                                and (not method.name.startswith("_") or (method.name.startswith("__") and method.name.endswith("__")))}}

    actual_interfaces = set(python_modules)
    actual_interfaces.update(name + "." + member for name, members in interfaces.items() for member in members)
    for module in modules:
        for declared in module["public_interfaces"]:
            if declared not in actual_interfaces:
                issue("interface", "unknown", f"declared public interface is not statically present: {declared}")

    dependencies = set()
    imports = []
    for path, (name, tree) in sorted(trees.items()):
        source = owners[path]
        package = name if path.endswith("/__init__.py") else name.rpartition(".")[0]

        def visit_import(target):
            matches = [(p, mid) for p, mid in prefixes.items() if target == p or target.startswith(p + ".")]
            if not matches:
                imports.append({"path": path, "target": target, "kind": "external"})
                return
            _, destination = max(matches, key=lambda value: len(value[0]))
            imports.append({"path": path, "target": target, "kind": "internal", "module_id": destination})
            if source == destination:
                return
            dependencies.add((source, destination))
            contract = by_id[source]
            if destination in contract["forbidden_dependencies"] or destination not in contract["allowed_dependencies"]:
                issue("dependency", "fail", f"disallowed dependency {source} -> {destination}", path)
            if any(part.startswith("_") for part in target.split(".")):
                issue("private_access", "fail", f"private cross-module access {target}", path)
            public = by_id[destination]["public_interfaces"]
            if target not in public:
                issue("interface", "fail", f"undeclared cross-module interface {target}", path)

        aliases = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    visit_import(alias.name)
                    aliases[alias.asname or alias.name.split(".")[0]] = alias.name if alias.asname else alias.name.split(".")[0]
            elif isinstance(node, ast.ImportFrom):
                if node.level:
                    parts = package.split(".") if package else []
                    if node.level > len(parts):
                        issue("imports", "unknown", "unresolved relative import", path)
                        continue
                    base = ".".join(parts[:len(parts) - node.level + 1])
                    target = base + ("." + node.module if node.module else "")
                else:
                    target = node.module or ""
                for alias in node.names:
                    if alias.name == "*":
                        issue("imports", "unknown", "star imports have incomplete static coverage", path)
                    else:
                        imported = target + "." + alias.name
                        visit_import(imported)
                        aliases[alias.asname or alias.name] = imported
        dynamic_calls = {"__import__", "eval", "exec", "getattr", "setattr", "globals", "locals"}
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            call = ast.unparse(node.func)
            first, separator, rest = call.partition(".")
            canonical = aliases.get(first, first) + (separator + rest if separator else "")
            if canonical.removeprefix("builtins.") in dynamic_calls or canonical.endswith((".import_module", ".exec_module", ".load_module")):
                issue("dynamic", "unknown", f"dynamic/reflection operation {canonical}", path)
        for node in ast.walk(tree):
            if not isinstance(node, ast.Attribute):
                continue
            text = ast.unparse(node)
            first, _, rest = text.partition(".")
            if first in aliases:
                visit_import(aliases[first] + ("." + rest if rest else ""))

    graph = {mid: set() for mid in by_id}
    for source, destination in dependencies:
        graph[source].add(destination)
    visited, active = set(), set()

    def walk(mid):
        if mid in active:
            issue("cycle", "fail", f"dependency cycle contains {mid}")
            return
        if mid in visited:
            return
        active.add(mid)
        for dependency in sorted(graph[mid]):
            walk(dependency)
        active.remove(mid)
        visited.add(mid)

    for mid in sorted(graph):
        walk(mid)
    edges = [list(edge) for edge in sorted(dependencies)]
    return {
        "owners": dict(sorted(owners.items())), "interfaces": interfaces,
        "dependencies": edges, "dependency_graph_digest": sha256_digest(edges),
        "imports": sorted(imports, key=lambda item: (item["path"], item["target"])),
        "issues": sorted(issues, key=lambda item: (item["check_id"], item["path"] or "", item["detail"])),
        "coverage": {"profile": "python-static.v1", "files": len(files), "python_parsed": len(trees),
                     "not_covered": ["runtime behavior", "OS isolation", "external imports", "generated/non-Python behavior"]},
    }


def build_results(before, after, modules, architecture, requirements_valid, checks, sync_status):
    prior = analyze(before, modules, architecture)
    current = analyze(after, modules, architecture)
    old = {item["path"]: item for item in before["files"]}
    new = {item["path"]: item for item in after["files"]}
    changes = []
    for path in sorted(old.keys() | new.keys()):
        if old.get(path) == new.get(path):
            continue
        changes.append({"path": path, "change": "added" if path not in old else "deleted" if path not in new else "modified",
                        "before_digest": old.get(path, {}).get("digest"), "after_digest": new.get(path, {}).get("digest"),
                        "module_id": current["owners"].get(path, prior["owners"].get(path))})
    issues = list(current["issues"])
    if not requirements_valid:
        issues.append({"check_id": "requirements", "status": "unknown", "detail": "requirements mapping incomplete or invalid", "path": None})
    if sync_status != "complete":
        issues.append({"check_id": "synchronization", "status": "stale", "detail": "architecture synchronization incomplete", "path": None})
    if any(not item["path"].endswith((".py", ".json", ".md", ".txt")) for item in changes):
        issues.append({"check_id": "non_python", "status": "unknown", "detail": "changed executable/non-Python behavior is not checked", "path": None})
    statuses = {item["status"] for item in issues + checks}
    verdict = next((s for s in ("fail", "stale", "unknown", "not_run") if s in statuses), "pass")
    if not checks:
        verdict = "not_run" if verdict == "pass" else verdict
    manifest = {"changes": changes, "interface_changes": {
        name: {"before": prior["interfaces"].get(name), "after": current["interfaces"].get(name)}
        for name in sorted(prior["interfaces"].keys() | current["interfaces"].keys())
        if prior["interfaces"].get(name) != current["interfaces"].get(name)},
        "dependency_delta": {"added": [e for e in current["dependencies"] if e not in prior["dependencies"]],
                             "removed": [e for e in prior["dependencies"] if e not in current["dependencies"]]}}
    return {"manifest": manifest, "architecture": current,
            "impact": {"changed_modules": sorted({c["module_id"] for c in changes if c["module_id"]}),
                       "requirements": architecture.get("requirements", [])},
            "verdict": verdict, "module_status": "clean" if verdict == "pass" else "not_established",
            "project_status": "coherent" if verdict == "pass" else "not_established",
            "checks": checks, "issues": issues, "coverage": current["coverage"]}
