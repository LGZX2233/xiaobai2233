"""Same-Store sealing and logical project adoption over existing integration evidence."""

from __future__ import annotations

import json
import re

from jsonschema import ValidationError

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import (
    KernelError,
    approval_invalid,
    capability_unavailable,
    invalid_input,
    permission_denied,
    required_fact_unknown,
    stale_revision,
)
from ..data.store.uow import UnitOfWork
from .attempt.integration_inputs import assert_integration_inputs_current
from .design.references import current, exact
from .execution_flow.checker import RECEIPT_TYPE
from .execution_flow.checker_analysis import CHECKER_SCHEMA, CHECKER_VERSION, covers
from .execution_flow.contracts import validate_contract
from .execution_flow.service import ExecutionFlowContractService
from .module_adoption import ADOPTION as LEGACY_ADOPTION
from .project_workbench import FORMAL_BINDING, MODULE, PRESENTATION, REQUIREMENT
from .security import require_scope
from .semantic_records.dependency_evolution import HardDependency, validate_hard_dependency_graph

PREPARE_CAPABILITY = "host.project-combination.prepare"
PACKAGE = "project_module_package"
CANDIDATE = "project_combination_candidate"
LOCK = "project_combination_lock"
DECISION = "project_combination_decision"
COMBINATION_RECORD_TYPES = frozenset({PACKAGE, CANDIDATE, LOCK, DECISION, LEGACY_ADOPTION})
LOCK_ID = "project"
PACKAGE_ACTION = "seal-combination-package"
CANDIDATE_ACTION = "propose-combination"
MAX_MODULES = 16
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
_VERSION = re.compile(r"(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\Z")
_REF = frozenset({"project_id", "object_type", "object_id", "revision_id", "digest"})
POLICY = {"id": "C6-combination", "version": "1.0.0", "mechanism": "independent-integration-receipt",
          "dependency_closure_required": True, "partial_selection_allowed": True, "deployment_requested": False}


def _invalid(message):
    raise KernelError(invalid_input(message))


def _fields(payload, required, optional=()):
    if not isinstance(payload, dict) or not set(required) <= payload.keys() <= set(required) | set(optional):
        _invalid("invalid project combination fields")


def _reason(reason):
    if not isinstance(reason, str) or not reason.strip() or len(reason.encode("utf-8")) > 640:
        _invalid("project combination requires a bounded reason")
    return reason.strip()


def _pin(ref, row):
    return {**ref.to_dict(), "digest": row["digest"]}


def _head(store, kind, object_id):
    head = store.get_head(kind, object_id, "current")
    if head is None:
        return None
    ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
    return ref, store.get_revision(ref), str(head["head_version"])


def _exact_pin(store, raw, kind=None, *, live=False):
    if not isinstance(raw, dict) or raw.keys() != _REF:
        _invalid("an exact project combination reference with digest is required")
    read = current if live else exact
    ref, row = read(store, raw, kind)
    if row["digest"] != raw["digest"]:
        raise KernelError(stale_revision("project combination source digest differs"))
    return ref, row


def _checked_baseline(store, inputs, attempt):
    dispatched = attempt.get("dispatch_baseline_ref")
    if not all(inputs.get(field) for field in ("baseline_ref", "acceptance_ref", "module_refs")) or not dispatched:
        return None
    baseline_ref, baseline = _exact_pin(store, inputs["baseline_ref"], "execution_flow_baseline", live=True)
    if baseline_ref != ObjectRef.from_dict(dispatched) or dispatched.get("digest", baseline["digest"]) != baseline["digest"]:
        raise KernelError(stale_revision("integration checker did not use the attempt's dispatched baseline"))
    try:
        body = validate_contract("baseline", baseline["payload"])
    except (ValidationError, ValueError, TypeError, KeyError) as exc:
        raise KernelError(invalid_input("the checked integration baseline is invalid")) from exc
    if inputs["acceptance_ref"] != body["acceptance_ref"] or inputs["module_refs"] != body["module_refs"]:
        raise KernelError(stale_revision("checker acceptance or module references differ from its baseline"))
    _exact_pin(store, inputs["acceptance_ref"], "execution_flow_acceptance", live=True)
    for raw in inputs["module_refs"]:
        _exact_pin(store, raw, "execution_flow_module", live=True)
    for watermark in body["watermarks"]:
        _exact_pin(store, watermark["ref"])
    ExecutionFlowContractService(store).assert_baseline_current(
        baseline_ref, lifecycle_task_ref=ObjectRef.from_dict(attempt["task_ref"]), lifecycle_packet_ref=attempt["packet_ref"],
    )
    return body


class ProjectCombinationService:
    def __init__(self, store, scope, *, trusted_checkers=(), trusted_reviewers=(), verifier=None, signer=None):
        self.store, self.scope = store, scope
        self.trusted_checkers = frozenset(trusted_checkers)
        self.trusted_reviewers = frozenset(trusted_reviewers)
        self.verifier, self.signer = verifier, signer

    def _exact(self, raw, kind, *, live=False):
        return _exact_pin(self.store, raw, kind, live=live)

    def _lock(self, expected):
        lock = _head(self.store, LOCK, LOCK_ID)
        if lock is not None:
            actual = _pin(*lock[:2])
            if expected != actual:
                raise KernelError(stale_revision("project combination lock has changed"))
        elif expected is not None:
            raise KernelError(stale_revision("project combination lock is not present"))
        return lock

    def _record(self, h, kind, object_id, body, previous=None):
        ref = h.records.append_revision(kind, object_id, body, f"{kind}.v1", parent_ref=previous[0] if previous else None)
        h.records.publish_head(ref, "current", previous[2] if previous else "0")
        return ref

    def _immutable(self, h, kind, object_id, body):
        previous = _head(self.store, kind, object_id)
        if previous is None:
            return self._record(h, kind, object_id, body)
        if previous[1]["payload"] != body:
            raise KernelError(stale_revision("this immutable identity already holds different contents"))
        return previous[0]

    def _transaction(self, name, key, payload, write):
        if not isinstance(key, str) or not _ID.fullmatch(key):
            _invalid("invalid project combination operation key")
        # Shared with authenticated Workbench operation-status for prepare actions.
        stable = f"wb-{key}"
        context = CommandContext(self.scope, stable, stable, sha256_digest({"action": name, "input": payload,
                                                                        "mode": self.scope.mode}))

        def commit(h):
            refs = write(h, context)
            h.outcome.object_refs = tuple(refs)
            h.audit(f"project-combination.{name}", object_refs=[ref.to_dict() for ref in refs])

        return UnitOfWork(self.store, context, f"project-combination.{name}").execute(commit).to_dict()

    def operation(self, key):
        require_scope(self.store, self.scope, "project.read")
        if not isinstance(key, str) or not _ID.fullmatch(key):
            _invalid("invalid project combination operation key")
        found = self.store.get_receipt(self.scope.principal_id, f"wb-{key}")
        return found["receipt"] if found else None

    def execute(self, action, key, payload):
        require_scope(self.store, self.scope, PREPARE_CAPABILITY)
        writer = {PACKAGE_ACTION: self._seal, CANDIDATE_ACTION: self._propose}.get(action)
        if writer is None:
            _invalid("invalid project combination prepare action")
        return self._transaction(action, key, payload, lambda h, _: [writer(h, payload)])

    def _module(self, raw):
        ref, row = self._exact(raw, MODULE, live=True)
        display = _head(self.store, PRESENTATION, ref.object_id)
        if display is None or display[1]["payload"].get("archived") is True:
            raise KernelError(stale_revision("business module is unavailable for a new combination"))
        return ref, row["payload"]

    def _package_map(self, raw, *, empty=False):
        if not isinstance(raw, list) or len(raw) > MAX_MODULES or not raw and not empty:
            _invalid("project combination requires a bounded list of package references")
        packages = {}
        for pin in raw:
            _, row = self._exact(pin, PACKAGE, live=True)
            package = row["payload"]
            module_id = package["moduleRef"]["object_id"]
            if module_id in packages:
                _invalid("project combination contains two packages for one module")
            packages[module_id] = (pin, package)
        return packages

    def _artifact(self, raw):
        _, row = self._exact(raw, "artifact", live=True)
        registered = row["payload"]
        artifact = registered.get("artifact")
        source = registered.get("source_ref")
        if not isinstance(artifact, dict) or not isinstance(source, dict):
            _invalid("the package requires an actual registered artifact and its source")
        try:
            if not 0 <= int(artifact["size_bytes"]) <= 8 * 1024 * 1024:
                _invalid("registered artifact exceeds the combination file limit")
            exact(self.store, source)
            return registered, artifact["sha256"]
        except (KeyError, ValueError, TypeError):
            _invalid("the registered artifact has no content identity")

    def _integration_lineage(self, parent_refs, module_ref, output_registration):
        if not isinstance(parent_refs, list) or len(parent_refs) != 2:
            _invalid("integration requires two exact parent packages")
        attempt_ref, attempt_row = current(self.store, output_registration["source_ref"], "attempt")
        attempt = attempt_row["payload"]
        if attempt.get("status") != "completed" or attempt.get("mode") != self.scope.mode:
            raise KernelError(required_fact_unknown("the output needs a completed integration attempt in this mode"))
        manifest = assert_integration_inputs_current(self.store, attempt)
        if manifest is None:
            raise KernelError(required_fact_unknown("the output attempt has no checked integration inputs"))
        sources = manifest["payload"]["sources"]
        if len(sources) != 2:
            _invalid("the observed integration input set must match the two parent packages")
        parents = []
        for parent in parent_refs:
            parent_ref, row = self._exact(parent, PACKAGE)
            package = row["payload"]
            if package["moduleRef"] != module_ref:
                _invalid("parent packages must pin the same business module revision")
            registration, digest = self._artifact(package["artifactRef"])
            matched = next((source for source in sources if source["registration_ref"] == package["artifactRef"]), None)
            if (matched is None or matched["artifact_ref"] != registration["artifact"]
                    or digest != package["artifactDigest"]
                    or ObjectRef.from_dict(matched["attempt_ref"]) != ObjectRef.from_dict(registration["source_ref"])):
                _invalid("a parent package does not match the observed integration source")
            parents.append((parent_ref.object_id, parent, package["artifactRef"]))
        if parents[0][0] == parents[1][0] or parents[0][2] == parents[1][2]:
            _invalid("parent packages must identify distinct source registrations")
        if self.verifier is None:
            raise KernelError(capability_unavailable("integration sealing requires the configured artifact verifier"))
        if not self.verifier(output_registration["artifact"]):
            raise KernelError(required_fact_unknown("the integrated child artifact's registered bytes could not be verified"))
        return {"parentPackageRefs": [p[1] for p in sorted(parents, key=lambda item: item[0])],
                "attemptRef": _pin(attempt_ref, attempt_row), "inputManifestRef": attempt["integration_inputs_ref"]}

    def _seal(self, h, data):
        _fields(data, ("moduleRef", "artifactRef", "version", "dependencyRefs"), ("formalModuleRef", "parentPackageRefs"))
        module_ref, module = self._module(data["moduleRef"])
        dependencies = self._package_map(data["dependencyRefs"], empty=True)
        if set(dependencies) != set(module.get("dependencies", ())):
            _invalid("package dependency pins must match the current module's declared dependencies")
        version = data["version"]
        if not isinstance(version, str) or not _VERSION.fullmatch(version):
            _invalid("package version must be an exact major.minor.patch label")
        registration, digest = self._artifact(data["artifactRef"])
        formal = data.get("formalModuleRef")
        if formal is not None:
            self._exact(formal, "execution_flow_module", live=True)
        body = {"moduleRef": data["moduleRef"], "version": version, "artifactRef": data["artifactRef"],
                "artifactDigest": digest, "dependencies": {mid: pair[0] for mid, pair in sorted(dependencies.items())},
                "formalModuleRef": formal}
        if "parentPackageRefs" in data:
            body["integrationLineage"] = self._integration_lineage(data["parentPackageRefs"], data["moduleRef"], registration)
        identity = "pkg-" + sha256_digest([module_ref.object_id, version])
        return self._immutable(h, PACKAGE, identity, body)

    def _project_module_ids(self):
        rows = self.store.conn.execute(
            "SELECT m.object_id FROM entity_head m JOIN entity_head p ON p.project_id=m.project_id AND p.object_id=m.object_id "
            "JOIN revision r ON r.project_id=p.project_id AND r.type=p.type AND r.object_id=p.object_id AND r.revision_id=p.revision_id "
            "WHERE m.project_id=? AND m.type=? AND m.pointer_name='current' AND p.type=? AND p.pointer_name='current' "
            "AND COALESCE(json_extract(r.payload_json, '$.archived'), 0)=0 ORDER BY m.object_id LIMIT 257",
            (self.store.project_id, MODULE, PRESENTATION),
        ).fetchall()
        if len(rows) > 256:
            raise KernelError(required_fact_unknown("current business module coverage exceeds the supported bound"))
        return {row[0] for row in rows}

    def _check_evidence(self, raw, packages, work_binding, requirement):
        if raw is None:
            return {"state": "unknown", "reason": "independent integration check has not been supplied"}
        _, row = self._exact(raw, RECEIPT_TYPE, live=True)
        evidence = row["payload"]
        if row["principal_id"] not in self.trusted_checkers:
            return {"state": "unknown", "reason": "independent integration checker has no current trust configuration"}
        if (row["payload_schema"] != CHECKER_SCHEMA or evidence.get("checker_version") != CHECKER_VERSION
                or evidence.get("verdict") != "pass" or evidence.get("project_status") != "coherent"
                or evidence.get("module_status") != "clean" or not evidence.get("checks")
                or any(check.get("status") != "pass" for check in evidence["checks"])):
            return {"state": "blocked", "reason": "integration checker lacks a pass for the complete observed scope"}
        inputs = evidence.get("inputs")
        if not isinstance(inputs, dict) or not inputs.get("attempt_ref"):
            return {"state": "unknown", "reason": "checker result lacks its exact integration attempt"}
        _, attempt = self._exact(inputs["attempt_ref"], "attempt", live=True)
        if self.scope.mode != attempt["payload"].get("mode"):
            return {"state": "blocked", "reason": "integration evidence belongs to a different mode"}
        if attempt["payload"].get("status") != "completed":
            return {"state": "blocked", "reason": "integration evidence lacks a completed attempt"}
        if row["principal_id"] == attempt["payload"].get("dispatch_principal_id"):
            return {"state": "blocked", "reason": "an integration executor cannot certify its own combination"}
        if _checked_baseline(self.store, inputs, attempt["payload"]) is None:
            return {"state": "unknown", "reason": "checker result lacks its exact acceptance or execution baseline"}
        if work_binding is None:
            return {"state": "unknown", "reason": "the integration needs an exact formal work binding to the project requirements"}
        _, work = self._exact(work_binding, FORMAL_BINDING, live=True)
        bound_task = ObjectRef.from_dict(work["payload"]["taskRef"])
        attempt_task = ObjectRef.from_dict(attempt["payload"]["task_ref"])
        if (work["payload"].get("basisRef") != requirement or bound_task.object_type != "task"
                or bound_task.project_id != attempt_task.project_id or bound_task.object_id != attempt_task.object_id):
            return {"state": "blocked", "reason": "integration work binding differs from the combination's project requirements"}
        manifest = assert_integration_inputs_current(self.store, attempt["payload"])
        if manifest is None:
            return {"state": "unknown", "reason": "checker result does not pin a ready integration input manifest"}
        selected = {sha256_digest(package["artifactRef"]) for _, package in packages.values()}
        actual = {sha256_digest(source["registration_ref"]): source for source in manifest["payload"]["sources"]}
        if (selected != actual.keys() or len(selected) != len(packages)
                or len(actual) != len(manifest["payload"]["sources"])):
            return {"state": "blocked", "reason": "the integration checked a different set of artifact registrations"}
        mapped = set()
        for _, package in packages.values():
            formal = package["formalModuleRef"]
            if formal is None or formal not in inputs["module_refs"]:
                return {"state": "unknown", "reason": "a package lacks a mapping to an exact checked module"}
            module, formal_row = self._exact(formal, "execution_flow_module", live=True)
            source = actual[sha256_digest(package["artifactRef"])]
            registration, _ = self._artifact(source["registration_ref"])
            if (registration["artifact"] != source.get("artifact_ref")
                    or ObjectRef.from_dict(registration["source_ref"]) != ObjectRef.from_dict(source["attempt_ref"])):
                return {"state": "blocked", "reason": "the artifact registration differs from the observed integration source"}
            _, source_attempt = self._exact(source["attempt_ref"], "attempt", live=True)
            directory = source_attempt["payload"].get("output_directory")
            path = source["source_path"].removeprefix(directory + "/") if directory else source["source_path"]
            if module.object_id in mapped or not any(covers(pattern, path) for pattern in formal_row["payload"]["paths"]):
                return {"state": "blocked", "reason": "a package capture is outside its checked module or duplicates a mapping"}
            mapped.add(module.object_id)
        return {"state": "ready", "checkerRef": raw, "inputManifestRef": attempt["payload"]["integration_inputs_ref"],
                "baselineRef": inputs["baseline_ref"], "acceptanceRef": inputs["acceptance_ref"],
                "checkerPrincipal": row["principal_id"]}

    def _basis(self, data):
        self._exact(data["basisRef"], REQUIREMENT, live=True)
        if data["basisRef"]["object_id"] != "overview":
            _invalid("project combination requires the published overall requirements")
        self._lock(data["expectedLockRef"])
        packages = self._package_map(data["packageRefs"])
        source_lock = data.get("fromLockRef")
        if source_lock is not None:
            _, old = self._exact(source_lock, LOCK)
            if {mid: pin for mid, (pin, _) in packages.items()} != old["payload"]["packages"]:
                _invalid("the fallback candidate must explicitly include the old lock's exact packages")
        legacy = data.get("legacyAdoptionRefs", [])
        if not isinstance(legacy, list) or len(legacy) > MAX_MODULES:
            _invalid("too many legacy module adoptions for this candidate")
        legacy_sources = {}
        for pin in legacy:
            ref, row = self._exact(pin, LEGACY_ADOPTION)
            if row["payload"].get("status") != "adopted" or ref.object_id in legacy_sources:
                _invalid("a migration source must be an exact completed legacy module adoption")
            legacy_sources[ref.object_id] = pin
        coverage = self._project_module_ids()
        if not packages.keys() <= coverage:
            raise KernelError(stale_revision("a selected business module is unavailable"))
        issues, edges = [], []
        for mid, (_, package) in sorted(packages.items()):
            _, module = self._module(package["moduleRef"])
            if module.get("requirementRef") != data["basisRef"]:
                issues.append(f"{mid}: the business module is pinned to another requirements revision")
            if set(module.get("dependencies", [])) != package["dependencies"].keys():
                issues.append(f"{mid}: current declared dependencies differ from the package")
            for dependency, pin in package["dependencies"].items():
                edges.append(HardDependency(mid, dependency))
                if dependency not in packages or packages[dependency][0] != pin:
                    issues.append(f"{mid}: required package for {dependency} does not match")
            self._artifact(package["artifactRef"])
        graph = validate_hard_dependency_graph(edges, complete=True)
        if graph.status != "compatible":
            issues.extend(graph.reasons)
        binding = data.get("workBindingRef")
        if binding is not None:
            self._exact(binding, FORMAL_BINDING, live=True)
        evidence = self._check_evidence(data.get("checkerRef"), packages, binding, data["basisRef"])
        policy = {"id": POLICY["id"], "version": POLICY["version"], "digest": sha256_digest(POLICY)}
        return {"requirementsRef": data["basisRef"], "baseLockRef": data["expectedLockRef"], "fromLockRef": source_lock,
                "policy": policy, "packages": {mid: pin for mid, (pin, _) in sorted(packages.items())},
                "legacyAdoptionRefs": [legacy_sources[oid] for oid in sorted(legacy_sources)],
                "coverage": {"included": sorted(packages), "uncovered": sorted(coverage - packages.keys())},
                "checkerRef": data.get("checkerRef"), "workBindingRef": binding, "evidence": evidence,
                "dependencyStatus": graph.status, "issues": issues,
                "qualification": "blocked" if issues else evidence["state"]}

    def _propose(self, h, data):
        _fields(data, ("basisRef", "expectedLockRef", "packageRefs", "reason"),
                ("checkerRef", "fromLockRef", "workBindingRef", "legacyAdoptionRefs"))
        proposal = self._basis(data)
        proposal.update({"reason": _reason(data["reason"]), "basisDigest": sha256_digest(proposal)})
        return self._immutable(h, CANDIDATE, "combo-" + sha256_digest(proposal), proposal)

    def review_packet(self, candidate_ref, operation_key, reason):
        require_scope(self.store, self.scope, "approval.decide")
        if self.scope.principal_id not in self.trusted_reviewers:
            raise KernelError(permission_denied("a configured project reviewer is required"))
        _, row = self._exact(candidate_ref, CANDIDATE, live=True)
        candidate = row["payload"]
        return {"projectId": self.scope.project_id, "storeId": self.scope.store_id, "mode": self.scope.mode,
                "principal": self.scope.principal_id, "operationKey": operation_key, "candidateRef": candidate_ref,
                "basisDigest": candidate["basisDigest"], "baseLockRef": candidate["baseLockRef"],
                "checkerRef": candidate["checkerRef"], "policy": candidate["policy"], "decision": "approved",
                "reason": _reason(reason)}

    def adopt(self, operation_key, payload, *, human):
        require_scope(self.store, self.scope, "approval.decide")
        if (human is None or not human.human_verified or human.principal_id != self.scope.principal_id
                or human.project_id != self.store.project_id or not human.has("approval.decide")
                or self.scope.principal_id not in self.trusted_reviewers):
            raise KernelError(permission_denied("a configured, interactively verified project reviewer is required"))
        if self.signer is None or self.verifier is None or not self.trusted_checkers:
            raise KernelError(capability_unavailable("an independent checker, artifact verifier and decision signer are required"))
        _fields(payload, ("candidateRef", "expectedDecisionDigest", "reason"))

        def write(h, context):
            packet = self.review_packet(payload["candidateRef"], operation_key, payload["reason"])
            decision_digest = sha256_digest(packet)
            if decision_digest != payload["expectedDecisionDigest"]:
                raise KernelError(approval_invalid("human confirmation belongs to another combination decision"))
            _, row = self._exact(payload["candidateRef"], CANDIDATE, live=True)
            candidate = row["payload"]
            evidence = candidate["evidence"]
            if row["principal_id"] == self.scope.principal_id or evidence.get("checkerPrincipal") == self.scope.principal_id:
                raise KernelError(permission_denied("the preparer and independent checker cannot approve this combination"))
            request = {"basisRef": candidate["requirementsRef"], "expectedLockRef": candidate["baseLockRef"],
                       "packageRefs": list(candidate["packages"].values()), "fromLockRef": candidate["fromLockRef"],
                       "checkerRef": candidate["checkerRef"], "workBindingRef": candidate["workBindingRef"],
                       "legacyAdoptionRefs": candidate["legacyAdoptionRefs"]}
            latest = self._basis(request)
            if sha256_digest(latest) != candidate["basisDigest"]:
                raise KernelError(stale_revision("combination basis changed; prepare a new candidate"))
            if latest["qualification"] != "ready":
                raise KernelError(required_fact_unknown("combination compatibility and independent evidence are incomplete"))
            for _, package in self._package_map(request["packageRefs"]).values():
                artifact, digest = self._artifact(package["artifactRef"])
                if digest != package["artifactDigest"] or not self.verifier(artifact["artifact"]):
                    raise KernelError(required_fact_unknown("a selected package's registered bytes are not verified"))
            old = self._lock(candidate["baseLockRef"])
            decision_id = "decision-" + decision_digest
            decision = self._record(h, DECISION, decision_id,
                                    {"packet": packet, "digest": decision_digest, "signature": self.signer(packet),
                                     "proofSource": "local-console-confirmation"})
            lock = self._record(h, LOCK, LOCK_ID, {"candidateRef": payload["candidateRef"], "basis": latest,
                "packages": latest["packages"], "decisionRef": _pin(decision, self.store.get_revision(decision)),
                "previousRef": candidate["baseLockRef"], "deployment": {"state": "unrequested"}}, previous=old)
            h.outbox.enqueue("project-combination-projection", decision_id, "lock-adopted",
                             json.dumps(lock.to_dict(), separators=(",", ":")))
            h.outcome.operation_id = context.idempotency_key
            return [lock, decision]

        return self._transaction("adopt-combination", operation_key, payload, write)


def _projection_rows(store, kind, as_of, limit):
    rows = store.conn.execute("SELECT r.object_id,r.revision_id,r.digest,r.payload_json FROM revision r"
                              " WHERE r.project_id=? AND r.type=? AND r.commit_seq<=?"
                              " AND EXISTS (SELECT 1 FROM head_history h WHERE h.project_id=r.project_id"
                              " AND h.type=r.type AND h.object_id=r.object_id AND h.revision_id=r.revision_id"
                              " AND h.pointer_name='current' AND h.commit_seq<=r.commit_seq)"
                              " ORDER BY r.commit_seq DESC, r.ordinal DESC, r.object_id LIMIT ?",
                              (store.project_id, kind, as_of, limit + 1)).fetchall()
    result = [{"ref": {**ObjectRef(store.project_id, kind, oid, rid).to_dict(), "digest": digest}, **json.loads(body)}
              for oid, rid, digest, body in rows[:limit]]
    return result, len(rows) > limit


class _CombinationSnapshot:
    """Expose the exact reads needed by the existing lifecycle gate at one watermark."""

    def __init__(self, store, as_of):
        self.store, self.as_of = store, as_of
        self.project_id, self.conn = store.project_id, store.conn

    def head_as_of(self, kind, object_id, pointer, as_of):
        return self.store.head_as_of(kind, object_id, pointer, min(as_of, self.as_of))

    def get_head(self, kind, object_id, pointer):
        revision = self.head_as_of(kind, object_id, pointer, self.as_of)
        if revision is None:
            return None
        row = self.conn.execute(
            "SELECT head_version FROM head_history WHERE project_id=? AND type=? AND object_id=?"
            " AND pointer_name=? AND commit_seq<=? ORDER BY commit_seq DESC LIMIT 1",
            (self.project_id, kind, object_id, pointer, self.as_of),
        ).fetchone()
        return {"revision_id": revision, "head_version": row[0]}

    def get_revision(self, ref):
        return self.store.get_revision(ref, as_of_seq=self.as_of)


def _module_coverage(snapshot):
    rows = snapshot.conn.execute(
        "SELECT DISTINCT object_id FROM head_history WHERE project_id=? AND type=? AND pointer_name='current'"
        " AND commit_seq<=? ORDER BY object_id LIMIT 257",
        (snapshot.project_id, MODULE, snapshot.as_of),
    ).fetchall()
    active, known = set(), {}
    for (module_id,) in rows[:256]:
        module = _head(snapshot, MODULE, module_id)
        display = _head(snapshot, PRESENTATION, module_id)
        if module and display and not display[1]["payload"].get("archived", False):
            active.add(module_id)
        current = display or module
        if current:
            known[module_id] = _pin(*current[:2])
    return active, known, len(rows) > 256


def _observed_staleness(snapshot, basis, coverage):
    stale = {}

    def flag(raw):
        stale[(raw["object_type"], raw["object_id"], raw["revision_id"])] = raw

    def watch(raw, *, digest_required=True):
        if raw is None:
            return {}
        try:
            ref, row = _exact_pin(snapshot, raw) if digest_required or "digest" in raw else exact(snapshot, raw)
        except KernelError:
            flag(raw)
            return {}
        head = snapshot.get_head(ref.object_type, ref.object_id, "current")
        if not head or head["revision_id"] != ref.revision_id:
            flag(_pin(ref, row))
        return row["payload"]

    watch(basis["requirementsRef"])
    watch(basis.get("workBindingRef"))
    for raw in basis["packages"].values():
        package = watch(raw)
        for key in ("artifactRef", "moduleRef", "formalModuleRef"):
            watch(package.get(key))

    active, known, truncated = coverage
    captured = set(basis["coverage"]["included"]) | set(basis["coverage"]["uncovered"])
    for module_id in sorted(active ^ captured):
        if module_id in known:
            flag(known[module_id])
    if truncated or (captured - active) - known.keys():
        flag(basis["requirementsRef"])

    checker_ref = basis.get("checkerRef")
    inputs = watch(checker_ref).get("inputs")
    if not isinstance(inputs, dict):
        inputs = {}
    attempt = watch(inputs.get("attempt_ref"))
    manifest = watch(basis["evidence"].get("inputManifestRef") or attempt.get("integration_inputs_ref"))
    for key in ("packet_ref", "execution_root_ref"):
        watch(manifest.get(key), digest_required=False)
    batch = watch(manifest.get("source_batch_ref"))
    watch(batch.get("baseline_ref"))
    for source in manifest.get("sources", ()):
        for key in ("branch_ref", "form_ref", "attempt_ref", "candidate_ref", "registration_ref"):
            watch(source.get(key))

    baseline = watch(inputs.get("baseline_ref"))
    watch(inputs.get("acceptance_ref"))
    for raw in inputs.get("module_refs", ()):
        watch(raw)
    for watermark in baseline.get("watermarks", ()):
        raw = watermark["ref"]
        try:
            pinned, _ = _exact_pin(snapshot, raw)
            if pinned == ObjectRef.from_dict(attempt["task_ref"]):
                known_version = snapshot.conn.execute(
                    "SELECT 1 FROM head_history WHERE project_id=? AND type='task' AND object_id=?"
                    " AND pointer_name=? AND revision_id=? AND head_version=? AND commit_seq<=?",
                    (pinned.project_id, pinned.object_id, watermark["pointer"], pinned.revision_id,
                     watermark["head_version"], snapshot.as_of),
                ).fetchone()
                if known_version is None:
                    flag(raw)
                    continue
                ExecutionFlowContractService(snapshot).assert_task_phase_lineage(
                    raw, watermark["pointer"], packet_ref=attempt["packet_ref"], head_version=watermark["head_version"],
                )
            else:
                head = snapshot.get_head(pinned.object_type, pinned.object_id, watermark["pointer"])
                if not head or head["revision_id"] != pinned.revision_id or str(head["head_version"]) != watermark["head_version"]:
                    flag(raw)
        except (KernelError, KeyError, ValueError, TypeError):
            flag(raw)
    if not stale and checker_ref is not None and basis["evidence"]["state"] == "ready":
        try:
            if _checked_baseline(snapshot, inputs, attempt) is None:
                flag(checker_ref)
        except KernelError:
            flag(checker_ref)
    return list(stale.values())


def read_combination_view(store, as_of):
    locks, more_locks = _projection_rows(store, LOCK, as_of, 8)
    candidates, more_candidates = _projection_rows(store, CANDIDATE, as_of, 8)
    packages, more_packages = _projection_rows(store, PACKAGE, as_of, 12)
    legacy_rows = store.conn.execute(
        "SELECT object_id,revision_id,digest FROM revision WHERE project_id=? AND type=? AND commit_seq<=?"
        " AND json_extract(payload_json, '$.status')='adopted' ORDER BY commit_seq DESC,object_id LIMIT 9",
        (store.project_id, LEGACY_ADOPTION, as_of),
    ).fetchall()
    legacy = [{**ObjectRef(store.project_id, LEGACY_ADOPTION, oid, rid).to_dict(), "digest": digest}
              for oid, rid, digest in legacy_rows[:8]]
    snapshot = _CombinationSnapshot(store, as_of)
    coverage = _module_coverage(snapshot)
    selected = store.head_as_of(LOCK, LOCK_ID, "current", as_of)
    lock = next((item for item in locks if item["ref"]["object_id"] == LOCK_ID and item["ref"]["revision_id"] == selected), None)
    previous = [item for item in locks if item is not lock and item["ref"]["object_id"] == LOCK_ID]
    if lock:
        lock["staleRefs"] = _observed_staleness(snapshot, lock["basis"], coverage)
    for item in candidates:
        stale = _observed_staleness(snapshot, item, coverage)
        item["staleRefs"] = stale
        if lock and lock["candidateRef"] == item["ref"]:
            item["state"] = "adopted"
        elif any(old["candidateRef"] == item["ref"] for old in previous):
            item["state"] = "historical_adoption"
        elif (lock["ref"] if lock else None) != item["baseLockRef"]:
            item["state"] = "stale_base"
        else:
            item["state"] = "stale_source" if stale else "candidate"
    state = "adopted" if lock else "legacy_only" if legacy else "not_adopted"
    return {"schema": "project-combination/1", "state": state, "lock": lock, "legacyAdoption": bool(legacy),
            "legacyAdoptionRefs": legacy,
            "candidates": candidates, "packages": packages, "lockHistory": [item["ref"] for item in previous],
            "capabilities": {"adopt": {"state": "unavailable", "reason": "组合人审使用配置的本地控制台。"},
                             "deploy": {"state": "unavailable", "reason": "组合锁没有独立部署入口。"}},
            "coverage": {"truncated": any((more_locks, more_candidates, more_packages, len(legacy_rows) > 8, coverage[2]))}}
