# Execution Flow Contract v0.1.0

This opt-in application contract is independent of the frozen public RPC v1 bundle and the context-render v2 branch. `execution-flow.schema.json` defines `BaselineSet`, `HandoffContract`, `ModuleContract`, `AcceptanceBundle`, and `ComparabilityProfile`; this initial contract revision is `0.1.0` and payloads use `schema_version=execution_flow.v0.1.0`.

The schema does not authorize a provider or establish host qualification. Runtime references are resolved through the owning Project Store and verified against exact revision digests. Contract additions require a new version and compatibility decision.
