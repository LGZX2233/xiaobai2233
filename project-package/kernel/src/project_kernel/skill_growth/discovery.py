"""Render opt-in single-read skill entries from their pinned owners."""

import argparse
import posixpath
import re
from contextlib import ExitStack
from pathlib import Path

from .catalog import SCOPES, Catalog, body_metadata, require_id
from .safe_io import SkillGrowthError, catalog_lock, path_in, read_bytes, replace_registry

_EXTERNAL_OR_SELF = re.compile(r'^(?:[/?#]|[a-zA-Z][\w+.-]*:)')


def _render_links(method, pattern, render):
    lines = []
    fence = None
    for line in method.splitlines(keepends=True):
        marker = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if marker and fence is None:
            fence = marker[1]
        elif fence and line.strip().startswith(fence) and not line.strip().strip(fence[0]):
            fence = None
        elif fence is None:
            line = re.sub(pattern, render, line)
        lines.append(line)
    return ''.join(lines)


def _bundled_method(method, bundled_dir, workspace, source_dir, entry_dir):
    """Render a standalone method using only local destinations that exist."""
    link_pattern = r'\[([^\]\n]*)\]\(([^()\s]+)\)'
    references = {}

    def render(match):
        label, dest = match.groups()
        if _EXTERNAL_OR_SELF.match(dest):
            return match[0]
        path, suffix = re.match(r'([^?#]+)(.*)', dest).groups()
        checkout_path = posixpath.normpath(posixpath.join(source_dir, path))
        # A wheel has no source checkout. Embed its own reference documents and
        # keep the names of unavailable project documents readable offline.
        target = posixpath.normpath(path)
        if target == 'SKILL.md':
            return f'[{label}]({suffix})' if suffix else label
        if not target.startswith('../') and target.endswith('.md') and path_in(bundled_dir, target).is_file():
            anchor = references.setdefault(target, f'framework-reference-{len(references) + 1}')
            return f'[{label}](#{anchor})'
        if workspace is not None and not checkout_path.startswith('../') and path_in(workspace, checkout_path).is_file():
            return f'[{label}]({posixpath.relpath(checkout_path, entry_dir)}{suffix})'
        return label

    def reference_link(match):
        return match[0] if _EXTERNAL_OR_SELF.match(match[2]) else match[1]

    method = _render_links(method, link_pattern, render)
    for target, anchor in references.items():
        reference = read_bytes(bundled_dir, target).decode('utf-8').replace('\r\n', '\n')
        # References are separate source documents. Leave URLs/anchors intact;
        # their unbundled local dependencies have no downstream destination.
        method += f'\n<a id="{anchor}"></a>\n\n' + _render_links(reference, link_pattern, reference_link)
    return method


def inline_entry(body: str, source: str, entry: str, alias: str, *,
                 bundled_dir: Path | None = None, workspace: Path | None = None) -> bytes:
    body_metadata(body)
    header, method = body.replace('\r\n', '\n')[4:].split('\n---\n', 1)
    header = re.sub(r'^name:.*$', f'name: {require_id(alias)}', header, count=1, flags=re.M)
    source_dir, entry_dir = map(posixpath.dirname, (source, entry))

    def rebase(match):
        dest = match[1]
        if _EXTERNAL_OR_SELF.match(dest):
            return match[0]
        path, suffix = re.match(r'([^?#]+)(.*)', dest).groups()
        target = posixpath.relpath(posixpath.join(source_dir, path), entry_dir)
        return f']({target}{suffix})'

    if bundled_dir is None:
        method = _render_links(method, r'\]\(([^()\s]+)\)', rebase)
    else:
        method = _bundled_method(method, bundled_dir, workspace, source_dir, entry_dir)
    return ('---\n' + header + '\n---\n' + method).encode('utf-8')


def inline_projection(scope: str, item: dict, body: str, *, catalog: Catalog | None = None) -> tuple[str, bytes]:
    """Resolve the registered inline destination and render the body for that location."""
    alias = require_id(item.get('discovery_name', item['skill_id']))
    entry = item.get('discovery_entry')
    managed = f'kernel-management/.agents/skills/{alias}/SKILL.md'
    project = f'.agents/skills/{alias}/SKILL.md'
    if scope not in SCOPES or not (entry == managed or (scope in ('framework', 'project') and entry == project)):
        raise SkillGrowthError(f'unexpected inline discovery path for {scope}/{alias}: {entry}')
    source = item['source']
    bundled_dir = None
    if catalog is not None:
        path = catalog.source_path(source)
        if catalog.bundled_fallback:
            bundled_dir = path.parent
        else:
            source = path.relative_to(catalog.root).as_posix()
    return entry, inline_entry(body, source, entry, alias, bundled_dir=bundled_dir,
                               workspace=catalog.root if catalog else None)


def _select(catalogs, args, parser):
    """Reserve names and files before filtering the requested inline projections."""
    selected = []
    matched = []
    names = set()
    destinations = set()
    for catalog in catalogs:
        if catalog.scope != args.scope and not catalog.available():
            continue
        for item in catalog.registry()['skills']:
            keys = {item['skill_id'], item.get('discovery_name', item['skill_id'])}
            entry = item.get('discovery_entry')
            destination = Path(entry) if entry is not None else None
            shadowed = bool(keys & names) or destination in destinations
            names.update(keys)
            if destination is not None:
                destinations.add(destination)
            if item.get('discovery_mode') != 'inline' or (args.scope and args.scope != catalog.scope):
                continue
            if args.skill is not None and args.skill not in keys:
                continue
            matched.append(catalog.scope)
            if entry is None:
                raise SkillGrowthError('inline skill missing discovery destination')
            if catalog.scope != 'framework':
                catalog.check_discovery_destination(entry)
            if not shadowed:
                selected.append((catalog, item))
    if args.skill is not None:
        if not matched:
            parser.error(f'no registered inline skill matches {args.skill!r}')
        if not args.scope and 'project' in matched and 'shared' in matched:
            parser.error(f'ambiguous skill {args.skill!r}; select its scope and stable ID')
    return selected


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    parser.add_argument('--scope', choices=('framework', 'project', 'shared'), help='select a skill library')
    parser.add_argument('--skill', help='select one inline entry by stable ID or short name')
    parser.add_argument('--write', action='store_true', help='regenerate entries; default only checks drift')
    args = parser.parse_args(argv)
    scopes = SCOPES if args.scope in (None, 'framework') else (args.scope,)
    catalogs = [Catalog(args.root, scope) for scope in scopes]

    changes = {}
    selected = _select(catalogs, args, parser)
    with ExitStack() as locks:
        if args.write and selected:
            # Share the mutable catalogs' adoption locks, in priority order. A
            # standalone wheel writes its lock alongside downstream projections.
            local = [catalog for catalog in catalogs if catalog.scope != 'framework'
                     and path_in(catalog.root, catalog.base).is_dir()]
            for catalog in local:
                locks.enter_context(catalog_lock(catalog.root, f'{catalog.base}/.skill-growth.lock'))
            if not local:
                root = selected[0][0].root
                path_in(root, '.agents/skills').mkdir(parents=True, exist_ok=True)
                locks.enter_context(catalog_lock(root, '.agents/skills/.skill-growth.lock'))
            if selected != _select(catalogs, args, parser):
                raise SkillGrowthError('registered discovery entry changed before regeneration; retry')
        for catalog, item in selected:
            skill = catalog.get(item['skill_id'])
            entry, expected = inline_projection(catalog.scope, item, skill.body, catalog=catalog)
            catalog.check_discovery_destination(entry)
            output = path_in(catalog.root, entry)
            if not output.exists() or output.read_text(encoding='utf-8') != expected.decode():
                changes[entry] = expected
        if args.write:
            for entry, expected in changes.items():
                replace_registry(catalogs[0].root, entry, expected)
    print(f'{len(changes)} entries ' + ('regenerated' if args.write else 'stale') + ': ' + ', '.join(changes))
    return int(bool(changes) and not args.write)


if __name__ == '__main__':
    raise SystemExit(main())
