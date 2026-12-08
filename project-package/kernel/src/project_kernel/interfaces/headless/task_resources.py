"""Explicit trusted-host preparation of technical resources, never business facts.

Only the existing resource/rule commands publish facts. The external host
journal remembers command identities and uncertain outcomes, not object bodies
or a second current-state store. It deliberately cannot recover an uncertain
filesystem write by repeating it. This is not an OS isolation mechanism.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path

from packaging.specifiers import SpecifierSet

from ...application.design.references import current
from ...application.execution_flow.root_snapshot import canonical_path, snapshot_root
from ...contracts import ObjectRef, sha256_digest, validate_command_payload
from ...contracts.errors import KernelError, required_fact_unknown, stale_revision
from ..rpc.framing import FrameError
from .client import CommandRejected, HeadlessError, UnknownCommandOutcome

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
_STRATEGY_ID = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
_WINDOWS_DEVICES = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)),
                    *(f"lpt{i}" for i in range(1, 10))}
_BUDGET = {"max_attempts", "max_wall_seconds", "max_input_tokens", "max_output_tokens"}
_MAX_BYTES = 64 * 1024 * 1024
WORKER_TASK_TEXT = """# 受管执行工作目录

本文件由可信宿主固定提供，仅说明工作协议，不包含业务需求或完成结论。
执行目标、范围、验收项和输出要求来自当前已确认 execution packet 与派发上下文。
仅在当前隔离目录内工作；原始输入的副本可读取，原件不得修改。
缺少业务正文、精确引用、权限或依赖时停止并报告缺口，不自行猜测或安装。
原生工具可用于已授权实现和验证；结果交回宿主捕获，不能自报独立验收或审批。
"""


def _plain(path, *, directory=None):
    """Check every existing component before resolving any path."""
    path = Path(path).absolute()
    info = None
    for part in (*reversed(path.parents), path):
        try:
            info = part.lstat()
        except FileNotFoundError:
            info = None
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("technical paths reject links/reparse points")
    if info is not None:
        if directory is True and not stat.S_ISDIR(info.st_mode):
            raise ValueError("technical root must be a directory")
        if directory is False and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            raise ValueError("technical file must be a plain single-link file")
    return path


def _absolute(value, field):
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise ValueError(f"task_resources.{field} must be an absolute path string")
    path = _plain(value)
    if path != path.resolve():
        raise ValueError(f"task_resources.{field} must be canonical")
    return path


def _relative(value):
    try:
        return canonical_path(value)
    except KernelError as exc:
        raise ValueError("technical paths must be canonical relative literal paths") from exc


def _overlap(left, right):
    return left == right or left in right.parents or right in left.parents


def sqlite_control_paths(path):
    path = Path(path)
    return (path, *(path.with_name(path.name + suffix) for suffix in ("-wal", "-shm", "-journal")))


def task_resource_strategy_ids(settings):
    """Use the configured roots, including the legacy single-strategy default."""
    return settings.get("strategy_ids", ["main"])


def with_native_task_strategies(config):
    """Derive omitted preparation slots from the host's explicit native plans."""
    technical, execution = config.get("task_resources"), config.get("execution_flow")
    if (not isinstance(technical, dict) or technical.get("enabled") is not True or "strategy_ids" in technical
            or not isinstance(execution, dict) or execution.get("kind") != "dsh_native"):
        return config
    plans = execution.get("plans")
    if not isinstance(plans, dict) or not plans or list(plans) == task_resource_strategy_ids(technical):
        return config
    return {**config, "task_resources": {**technical, "strategy_ids": list(plans)}}


def technical_configuration(value, *, project_root=None, control_roots=()):
    """Validate a fixed launcher configuration without creating files or facts.

    ``None`` and ``{"enabled": false}`` are disabled. Enabled configurations
    are intentionally explicit; missing runtime dependencies are not inferred.
    """
    if value is None:
        return {"enabled": False}
    if not isinstance(value, dict) or type(value.get("enabled", False)) is not bool:
        raise ValueError("task_resources must be an object with boolean enabled")
    allowed = {"enabled", "kind", "project_root", "state_path", "resource_prefix", "recipe",
               "budget", "network_policy", "rules", "roots_dir", "input_files", "strategy_ids"}
    if set(value) - allowed:
        raise ValueError("unknown task_resources configuration field")
    if not value.get("enabled", False):
        return {"enabled": False}
    required = allowed - {"roots_dir", "input_files", "strategy_ids"}
    if not required <= value.keys() or value["kind"] != "local_python":
        raise ValueError("enabled task_resources requires fixed local_python resources and state_path")
    result = deepcopy(value)
    root = _absolute(value["project_root"], "project_root")
    _plain(root, directory=True)
    if not root.is_dir():
        raise ValueError("task_resources.project_root must already exist")
    if project_root is not None and root != _absolute(str(project_root), "project_root"):
        raise ValueError("technical project_root differs from trusted host root")
    state = _absolute(value["state_path"], "state_path")
    journal_paths = (state, state.with_name(state.name + ".tmp"), state.with_name(state.name + ".lock"))
    for path in journal_paths:
        _plain(path, directory=False)
    controls = tuple(_absolute(str(control), "control_root") for control in control_roots)
    if any(_overlap(root, path) for path in (*journal_paths, *controls)):
        raise ValueError("technical control paths must stay outside project_root")
    if any(_overlap(path, control) for path in journal_paths for control in controls):
        raise ValueError("technical journal files must be separate from other control paths")
    prefix = value["resource_prefix"]
    if not isinstance(prefix, str) or not _ID.fullmatch(prefix):
        raise ValueError("task_resources.resource_prefix must be a bounded identifier")
    recipe = value["recipe"]
    if (not isinstance(recipe, dict) or set(recipe) - {"title", "dependencies"}
            or not isinstance(recipe.get("title"), str) or not recipe["title"]
            or not isinstance(recipe.get("dependencies"), list)
            or not 1 <= len(recipe["dependencies"]) <= 100):
        raise ValueError("technical recipe requires title and explicit dependencies")
    names = set()
    for dependency in recipe["dependencies"]:
        if (not isinstance(dependency, dict) or set(dependency) != {"name", "version_spec"}
                or not isinstance(dependency["name"], str) or not dependency["name"]
                or dependency["name"] in names
                or not isinstance(dependency["version_spec"], str) or not dependency["version_spec"]):
            raise ValueError("technical dependencies require distinct names and version_spec")
        SpecifierSet(dependency["version_spec"])
        names.add(dependency["name"])
    if "python" not in names:
        raise ValueError("local_python recipe must declare python")
    budget = value["budget"]
    if (not isinstance(budget, dict) or set(budget) != _BUDGET
            or any(type(n) is not int or n <= 0 for n in budget.values())):
        raise ValueError("technical budget requires four positive integer limits")
    network = value["network_policy"]
    if (not isinstance(network, dict) or set(network) != {"network", "allowed_hosts", "blocked_hosts"}
            or not isinstance(network["network"], str) or not network["network"]
            or any(not isinstance(network[k], list) or len(network[k]) > 100
                   or any(not isinstance(host, str) or not host or len(host) > 512 for host in network[k])
                   for k in ("allowed_hosts", "blocked_hosts"))):
        raise ValueError("technical network_policy requires network and bounded host lists")
    rules = value["rules"]
    if not isinstance(rules, dict) or set(rules) != {"data_rules", "reason"}:
        raise ValueError("technical rules requires fixed data_rules and reason")
    validate_command_payload("rules.save", {"ruleset_id": prefix + "-rules", **rules})
    roots_dir = _relative(value.get("roots_dir", "runs"))
    _plain(root / roots_dir, directory=True)
    strategies = task_resource_strategy_ids(value)
    if (not isinstance(strategies, list) or not 1 <= len(strategies) <= 8
            or any(not isinstance(item, str) or not _STRATEGY_ID.fullmatch(item)
                   or item == "base" or item in _WINDOWS_DEVICES for item in strategies)
            or len(set(strategies)) != len(strategies)):
        raise ValueError("technical strategy_ids requires distinct bounded strategy names")
    inputs = value.get("input_files", [])
    if (not isinstance(inputs, list) or len(inputs) > 100
            or any(not isinstance(path, str) for path in inputs)
            or len({path.casefold() for path in inputs}) != len(inputs)):
        raise ValueError("technical input_files must be a distinct bounded allowlist")
    for source in inputs:
        _relative(source)
        folded = source.casefold()
        if (folded == "task.md" or folded.startswith("task.md/")
                or folded == roots_dir.casefold() or folded.startswith(roots_dir.casefold() + "/")):
            raise ValueError("technical inputs cannot include TASK.md or generated roots")
        path = _plain(root / source, directory=False)
        if not path.is_file():
            raise ValueError("configured technical input file is missing")
    result.update(project_root=str(root), state_path=str(state), roots_dir=roots_dir,
                  input_files=list(inputs))
    return result


class _Journal:
    def __init__(self, path, identity):
        self.path = path
        if path.exists():
            _plain(path, directory=False)
            self.data = json.loads(path.read_text(encoding="utf-8"))
            if self.data.get("schema") != "technical-resource-journal/1":
                raise ValueError("technical preparation journal schema is unsupported")
            if self.data.get("identity") != identity:
                raise KernelError(stale_revision("technical preparation journal configuration differs"))
        else:
            self.data = {"schema": "technical-resource-journal/1", "identity": identity,
                         "commands": {}, "roots": {}}

    def save(self):
        _plain(self.path.parent, directory=True)
        temporary = self.path.with_name(self.path.name + ".tmp")
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(self.data, stream, ensure_ascii=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        _plain(self.path, directory=False)
        os.replace(temporary, self.path)


@contextmanager
def _journal(path, identity):
    _plain(path.parent)
    path.parent.mkdir(parents=True, exist_ok=True)
    _plain(path.parent, directory=True)
    lock = path.with_name(path.name + ".lock")
    try:
        descriptor = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError as exc:
        raise ValueError("technical preparation is active or its lock needs observation") from exc
    try:
        os.close(descriptor)
        yield _Journal(path, identity)
    finally:
        lock.unlink()


def _saved(store, kind, object_id, body, pointer="current"):
    head = store.get_head(kind, object_id, pointer)
    if head is None:
        if store.revision_payloads(kind, object_id):
            raise KernelError(stale_revision("technical resource history has no matching head"))
        return None
    ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
    row = store.get_revision(ref)
    if row is None or row["payload"] != body:
        raise KernelError(stale_revision("technical resource differs; select a new trusted configuration"))
    return ref.to_dict()


def _heads(store, kind, object_id, pointer="current"):
    return [{"object_ref": ObjectRef(store.project_id, kind, object_id, "new").to_dict(),
             "pointer_name": pointer, "expected_head_version": "0"}]


def _observe_receipt(session, journal, name, key, receipt, *, raise_on_rejected=True):
    if (not isinstance(receipt, dict) or receipt.get("idempotency_key") != key
            or receipt.get("command") != name or receipt.get("store_id") != session.store.store_id
            or receipt.get("receipt_domain") != "project"
            or receipt.get("status") not in {"accepted", "committed", "rejected"}):
        raise UnknownCommandOutcome(name, key, receipt)
    state = "rejected" if receipt["status"] == "rejected" else "observed"
    entry = journal.data["commands"][key]
    if entry["state"] != state or entry.get("receipt_key") != key:
        entry.update(state=state, receipt_key=key)
        journal.save()
    if state == "rejected" and raise_on_rejected:
        raise CommandRejected(receipt)
    return receipt


def _read_receipt(session, journal, name, key, *, raise_on_rejected=True):
    try:
        receipt = session.client.receipt(key)
    except (OSError, FrameError, HeadlessError) as exc:
        raise UnknownCommandOutcome(name, key) from exc
    return _observe_receipt(session, journal, name, key, receipt, raise_on_rejected=raise_on_rejected)


def _reconcile_commands(session, journal):
    for key, entry in journal.data["commands"].items():
        if entry["state"] == "unknown":
            _read_receipt(session, journal, entry["command"], key, raise_on_rejected=False)


def _command(session, journal, name, payload, heads=()):
    digest = sha256_digest({"command": name, "payload": payload, "expected_heads": list(heads)})
    key = "technical-" + digest
    if key in journal.data["commands"]:
        # Observation is the only recovery action for an existing key.
        return _read_receipt(session, journal, name, key)
    journal.data["commands"][key] = {"command": name, "input_digest": digest, "state": "unknown"}
    journal.save()
    if name == "rules.publish":
        receipt = session._publish_technical_rules(payload, key, digest, heads)
    else:
        response = session.client.command(session.client.skill_for("commands", name), name, payload,
                                          idempotency_key=key, expected_heads=heads, raise_on_rejected=False,
                                          protocol="1.1.0" if name == "resources.save" else "1.0.0")
        receipt = response.get("receipt")
    return _observe_receipt(session, journal, name, key, receipt)


def _resource(session, journal, kind, oid, body, expected_heads=()):
    saved = _saved(session.store, kind, oid, body)
    if saved is not None:
        return saved
    _command(session, journal, "resources.save", {"kind": kind, "object_id": oid, "payload": body},
             [*_heads(session.store, kind, oid), *expected_heads])
    saved = _saved(session.store, kind, oid, body)
    if saved is None:
        raise KernelError(stale_revision("technical resource has no published current reference"))
    return saved


def _rules(session, journal, oid, body):
    store = session.store
    published = store.get_head("rules", oid, "current")
    if published is not None:
        return _saved(store, "rules", oid, body)
    if store.current_head_ids("approval"):
        raise ValueError("technical rules publication requires no existing approvals; observe business state first")
    draft = store.get_head("rules", oid, "draft")
    if draft is None:
        _command(session, journal, "rules.save", {"ruleset_id": oid, **body},
                 _heads(store, "rules", oid, "draft"))
    draft_ref = _saved(store, "rules", oid, body, "draft")
    # Fix the preview watermark in the host journal before its first call.
    preview_key = "rules-preview-" + oid
    previews = journal.data.setdefault("previews", {})
    if preview_key not in previews:
        previews[preview_key] = {"source_as_of": str(store.next_commit_seq() - 1)}
        journal.save()
    preview = _command(session, journal, "rules.preview", {
        "draft_ref": draft_ref, "source_as_of": previews[preview_key]["source_as_of"]})
    _command(session, journal, "rules.publish", {
        "draft_ref": draft_ref, "impact_preview_ref": preview["object_refs"][0]},
        _heads(store, "rules", oid))
    return _saved(store, "rules", oid, body)


def _input_bytes(settings):
    root = Path(settings["project_root"])
    files = {"TASK.md": WORKER_TASK_TEXT.encode("utf-8")}
    total = len(files["TASK.md"])
    for relative in settings["input_files"]:
        path = _plain(root / relative, directory=False)
        info = path.stat()
        total += info.st_size
        if total > _MAX_BYTES:
            raise ValueError("technical input files exceed bounded snapshot budget")
        with path.open("rb") as stream:
            opened = os.fstat(stream.fileno())
            data = stream.read(_MAX_BYTES + 1)
            finished = os.fstat(stream.fileno())
        after = path.stat()
        def identity(item):
            return item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns
        if not identity(info) == identity(opened) == identity(finished) == identity(after) or len(data) != info.st_size:
            raise ValueError("technical input changed during preparation")
        files[relative] = data
    return files


def _task_root_layout(settings, task_ref):
    token = "task-" + sha256_digest(task_ref)[:24]
    root = Path(settings["project_root"])
    base = root / settings["roots_dir"] / token / "base"
    roots = {strategy_id: base / strategy_id for strategy_id in task_resource_strategy_ids(settings)}
    return token, f"{settings['resource_prefix']}-{token}", base, roots


def _strategy_root_body(task_ref, base_ref, strategy_id, path):
    return {"task_ref": task_ref, "path": str(path), "parent_ref": base_ref, "strategy_id": strategy_id}


def prepared_task_root_refs(store, settings, task_ref, strategy_ids):
    """Read current, prepared execution-root refs for the packet's exact task revision."""
    _, prefix, base, roots = _task_root_layout(settings, task_ref)

    def read(suffix, path, body):
        ref = _saved(store, "execution_root", f"{prefix}-{suffix}", body)
        if ref is None:
            raise KernelError(required_fact_unknown(
                f"Missing prepared execution root for {suffix!r}; prepare the current task and use its returned refs in a fresh packet"
            ))
        try:
            directory_exists = _plain(path, directory=True).is_dir()
        except (OSError, ValueError) as exc:
            raise KernelError(stale_revision(f"Prepared execution root for {suffix!r} is no longer usable")) from exc
        if not directory_exists:
            raise KernelError(stale_revision(f"Prepared execution root for {suffix!r} no longer exists"))
        return ref

    base_ref = read("base", base, {"task_ref": task_ref, "path": str(base)})
    return base_ref, {
        strategy_id: read(strategy_id, roots[strategy_id], _strategy_root_body(
            task_ref, base_ref, strategy_id, roots[strategy_id],
        )) for strategy_id in strategy_ids
    }


def _prepare_roots(settings, journal, token, base, roots, files):
    root = Path(settings["project_root"])
    for path in (base, *roots.values()):
        _plain(path)
        if root not in path.parents:
            raise ValueError("technical execution root escapes project_root")
    expected = {f"{strategy_id}/{name}": {"size": len(data), "digest": hashlib.sha256(data).hexdigest()}
                for strategy_id in roots for name, data in files.items()}
    known = journal.data["roots"].get(token)
    if known is None:
        if base.exists():
            raise ValueError("existing unowned technical root requires observation")
        journal.data["roots"][token] = {"state": "unknown", "files_digest": sha256_digest(expected)}
        journal.save()
        for strategy_root in roots.values():
            strategy_root.mkdir(parents=True, exist_ok=False)
            for relative, data in files.items():
                target = strategy_root / relative
                _plain(target.parent)
                target.parent.mkdir(parents=True, exist_ok=True)
                _plain(target.parent, directory=True)
                with target.open("xb") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
    elif known != {"state": "prepared", "files_digest": sha256_digest(expected)}:
        raise ValueError("technical filesystem preparation is unknown or its configured inputs changed")
    snapshot = snapshot_root(base)
    actual = {item["path"]: {"size": item["size"], "digest": item["digest"]} for item in snapshot["files"]}
    if actual != expected:
        raise ValueError("technical root content changed; existing files will not be overwritten")
    if known is None:
        journal.data["roots"][token]["state"] = "prepared"
        journal.save()
    return snapshot["files_digest"]


def prepare_task_resources(session, config, *, task_ref=None, control_roots=()):
    """Prepare fixed resources, optionally roots for an exact current task.

    The caller supplies a trusted MachineSession. This function never creates
    a task, requirement, design, packet, environment verdict, attempt, checker
    result, approval or delivery. Returned refs are read back from current heads.
    """
    database_paths = [path for row in session.store.conn.execute("PRAGMA database_list") if row[2]
                      for path in sqlite_control_paths(row[2])]
    settings = technical_configuration(config, control_roots=(*control_roots, *database_paths))
    if not settings["enabled"]:
        return None
    exact_task = None
    strategy_ids = task_resource_strategy_ids(settings)
    default_strategy = "main" if "main" in strategy_ids else strategy_ids[0]
    if task_ref is not None:
        ref, row = current(session.store, task_ref, "task")
        if isinstance(task_ref, dict) and task_ref.get("digest", row["digest"]) != row["digest"]:
            raise KernelError(stale_revision("technical task digest differs"))
        exact_task = ref.to_dict()
    files = _input_bytes(settings) if exact_task is not None else None
    identity = {"project_id": session.store.project_id, "store_id": session.store.store_id,
                "configuration_digest": sha256_digest(settings)}
    prefix = settings["resource_prefix"]
    resources = {
        "environment_recipe_ref": ("recipe", prefix + "-recipe", {"kind": "environment", **settings["recipe"]}),
        "budget_ref": ("budget", prefix + "-budget", settings["budget"]),
        "network_policy_ref": ("network_policy", prefix + "-network", settings["network_policy"]),
    }
    rules_id = prefix + "-rules"
    state_path = Path(settings["state_path"])

    def check_heads():
        for kind, oid, body in resources.values():
            _saved(session.store, kind, oid, body)
        if session.store.get_head("rules", rules_id, "current"):
            _saved(session.store, "rules", rules_id, settings["rules"])
        else:
            if session.store.current_head_ids("approval"):
                raise ValueError("technical rules publication requires no existing approvals; observe business state first")
            _saved(session.store, "rules", rules_id, settings["rules"], "draft")

    if not state_path.exists():
        check_heads()
    result = {"schema": "host-technical-resources/1", "task_ref": exact_task,
              "prepared_from": {"source": "explicit-trusted-host-configuration", **identity},
              "business_records_created": 0, "strategy_id": default_strategy, "base_root_ref": None,
              "strategy_root_ref": None, "base_content_digest": None,
              "worker_task_file": {"relative_path": "TASK.md", "purpose": "fixed worker protocol; business target comes from confirmed packet"},
              "limitations": ["technical references grant no authority", "network policy is not OS network enforcement",
                              "environment readiness requires a separate actual probe"]}
    with _journal(state_path, identity) as journal:
        _reconcile_commands(session, journal)
        check_heads()
        for field, (kind, oid, body) in resources.items():
            result[field] = _resource(session, journal, kind, oid, body)
        result["rules_ref"] = _rules(session, journal, rules_id, settings["rules"])
        if exact_task is not None:
            task, _ = current(session.store, exact_task, "task")
            head = session.store.get_head("task", task.object_id, "current")
            if head is None or head["revision_id"] != task.revision_id:
                raise KernelError(stale_revision("execution root task is no longer current"))
            task_heads = [{"object_ref": exact_task, "pointer_name": "current",
                           "expected_head_version": str(head["head_version"])}]
            token, root_prefix, base, roots = _task_root_layout(settings, exact_task)
            digest = _prepare_roots(settings, journal, token, base, roots, files)
            base_body = {"task_ref": exact_task, "path": str(base)}
            result["base_root_ref"] = _resource(session, journal, "execution_root", f"{root_prefix}-base", base_body, task_heads)
            result["strategy_root_refs"] = {
                strategy_id: _resource(session, journal, "execution_root", f"{root_prefix}-{strategy_id}",
                    _strategy_root_body(exact_task, result["base_root_ref"], strategy_id, path), task_heads)
                for strategy_id, path in roots.items()
            }
            result["strategy_root_ref"] = result["strategy_root_refs"][default_strategy]
            current(session.store, exact_task, "task")
            default_root = roots[default_strategy]
            result.update(base_directory=str(base), strategy_directory=str(default_root), base_content_digest=digest)
            result["worker_task_file"]["path"] = str(default_root / "TASK.md")
    result["as_of_seq"] = str(session.store.next_commit_seq() - 1)
    return result
