# Target Identification and Release Testing — Design

Status: **Draft for review** — [#258](https://github.com/nesono/evidence_store/issues/258)

## 1. Problem

Every evidence record names what was tested by its software provenance:
`repo` + `branch` + `rcs_ref` (DESIGN.md §2.1). It does not say **on which
target** the test ran.

That matters in two ways:

- **Software tests** on HiL rigs, prototypes or vehicles: the same commit behaves
  differently depending on the unit it runs on. Knowing the target helps to
  reproduce failures and to interpret results.
- **Release tests** of a product: for a vehicle, air drone or sea drone release,
  the subject of the release is the physical unit itself. The question is "is
  *this unit*, in *this state*, good to release?".

Today only free-form `metadata.vehicle_id`, `target_hw_type` and `hw_generation`
exist. They are vehicle-specific, unvalidated, and invisible to filters and
retention.

## 2. Goals and non-goals

Goals

- Identify the **target** of any evidence record with a generic, product-agnostic
  identifier (cars, air drones, sea drones, rigs, future products).
- Let test procedures declare which **target properties** (e.g. payload firmware
  version) must be recorded, and treat those like `branch` and `rcs_ref`:
  required where declared, shown, filterable.
- Distinguish **release tests** from individual tests, so release evidence can be
  retained longer.
- Keep existing clients and records working unchanged.

Non-goals

- Being a configuration database. Full target configurations live in an external
  system (PLM, fleet database). The store records only what a tester or a
  procedure says is needed to interpret the result; anything else goes in
  `metadata`.
- A target registry or lifecycle management. Targets are not created up front.
- Release gating (which tests are required for a release). Possible follow-up.

## 3. Concepts

| Term | Meaning |
|---|---|
| **Target** | The physical or virtual unit the test ran on. |
| **Target ID** | Free-form identifier of the target: a VIN, a serial number, an internal prototype number, or a placeholder such as `unspecified`. |
| **Target type** | Coarse product class: `car`, `air_drone`, `sea_drone`, `hil_rig`, … Free text, used for filtering. |
| **Target properties** | Small set of key/value facts about the target's state at test time, supplied by the tester (e.g. `payload_fw: 4.2.1`). Required keys are declared per test procedure. |
| **Release** | A named release a test counts towards (e.g. `drone-x/2027.1`). A record with a release is a **release test**; without one it is an individual test. |

`repo`, `branch` and `rcs_ref` keep their meaning: **where the tested content
comes from** in Git. Every record still needs them. Teams that do not use Git
must supply equivalent values of their own.

## 4. Data model

### 4.1 Evidence columns

All new fields are optional, so existing records and clients are unaffected.

```sql
ALTER TABLE evidence
    ADD COLUMN target_id         TEXT,
    ADD COLUMN target_type       TEXT,
    ADD COLUMN target_properties JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN release_ref       TEXT,
    ADD CONSTRAINT evidence_target_type_needs_id
        CHECK (target_type IS NULL OR target_id IS NOT NULL);

CREATE INDEX idx_evidence_target     ON evidence (target_id);
CREATE INDEX idx_evidence_release    ON evidence (release_ref) WHERE release_ref IS NOT NULL;
CREATE INDEX idx_evidence_target_props ON evidence USING GIN (target_properties);
```

- `target_id` is stored as written: no format validation, since VINs, serial
  numbers and prototype IDs have nothing in common. Leading and trailing
  whitespace is trimmed; an empty string is rejected (omit the field instead).
- `target_properties` is a flat object of string values. Nesting is rejected, so
  the properties stay filterable and comparable. Richer data goes in `metadata`.
- Columns, not `metadata`, because these fields are filtered, displayed,
  validated against procedure requirements and used by retention, just like
  `branch` and `rcs_ref`.

Legacy `metadata.vehicle_id` / `target_hw_type` stay accepted and untouched. The
UI may show a hint to migrate; the server does not copy them over.

### 4.2 Required target properties per procedure

A procedure declares which target properties must be recorded. In campaign
packages this goes in the scenario definition:

```yaml
title: Payload drop accuracy
procedure_ref: payload/drop_accuracy
target:
  required: true                  # target_id must be given
  types: [air_drone]              # optional: allowed target_type values
  properties:
    - key: payload_fw
      description: Firmware version of the mounted payload
    - key: payload_serial
```

- The UI asks for these fields alongside branch and revision, and blocks
  finalization until they are filled in, like any other required field.
- Testers may add further properties that are not declared.
- Outside campaigns (CI, plain API ingest) nothing is enforced; clients send what
  they have. A later version may allow the same declaration for `procedure_ref`s
  outside packages.

### 4.3 Campaign executions

An execution can carry a current target (`target_id`, `target_type`,
`target_properties`). A target change during the execution, such as a swapped
payload or a reflash, is recorded as a new revision. This is the same mechanism
`campaign_execution_context` already uses for `branch`/`rcs_ref`. Evidence filed
from the execution copies the target state current at filing time, so later
changes never rewrite past records.

An execution can also name a `release_ref`, which every record it files inherits.

Offline executions capture the same fields when prepared and record changes
offline; they reconcile on sync like the rest of the execution context.

## 5. API

Evidence ingest accepts the new fields:

```json
{
  "repo": "myorg/drone-fw", "branch": "release/2027.1", "rcs_ref": "9c1e…",
  "procedure_ref": "payload/drop_accuracy",
  "evidence_type": "manual_test", "result": "PASS",
  "target_id": "SN-AD-00731",
  "target_type": "air_drone",
  "target_properties": {"payload_fw": "4.2.1", "payload_serial": "PL-1182"},
  "release_ref": "drone-x/2027.1"
}
```

`GET /api/v1/evidence` gains filters `target_id`, `target_type`, `release_ref`
(exact and regex, like `branch`) and `target_property.<key>=<value>`.

No new resource endpoints: targets exist only through the evidence that names
them. A `GET /api/v1/targets?target_type=` listing distinct IDs with their last
evidence date may be added for the UI if needed.

## 6. Releases and retention

**Current retention** (`retention.example.yaml`, DESIGN.md §6): records older than
**90 days** are deleted by default. Failures are kept for **1 year**. Records on
`main` or `release/*` branches, records pinned with `metadata.retain = true`, and
records referenced by an inheritance declaration are **kept forever**. PR and bot
branches are deleted after **14 days**. Rules are configurable per deployment.

Retention rules can match only core fields today (`repo`, `branch`, `rcs_ref`,
`procedure_ref`, `evidence_type`, `source`, `result`). The proposal adds
`release_ref`, `target_id` and `target_type` to the matchable fields, so a
deployment can say:

```yaml
- name: keep-release-tests-forever
  match:
    release_ref: ".+"
  max_age: 0s
  priority: 110
```

This separates release tests from individual tests explicitly. Without it, the
only signals would be branch names, which a vehicle or drone release does not
reliably have.

## 7. UI

- Evidence list and detail show target ID and type next to branch and revision;
  target properties appear with the other core fields, not buried in metadata.
- Filters for target, target type and release.
- Campaign execution header shows the current target and its history of changes.
- A release view: all evidence with a given `release_ref`, latest result per
  procedure and target.

## 8. Phasing

1. Evidence columns, ingest validation, filters, retention matching; display in
   the UI.
2. Campaign support: target and release on executions, required properties from
   scenario definitions, change history, offline.
3. Release view.

## 9. Alternatives considered

- **Metadata only:** no migration, but not filterable or validatable, and
  retention cannot see it. Rejected.
- **Target registry with stored configurations** (the first draft of this
  document): gives integrity and history, but duplicates the external
  configuration database and forces up-front registration, which does not suit
  prototypes or placeholders. Rejected in favour of minimal, tester-supplied facts.
- **Vehicle-specific fields (VIN):** rejected; the store must serve drones and
  other products equally.

## 10. Open questions

1. Should `target_type` be a free string or a configured list per deployment, so
   that values like `drone` vs. `air_drone` don't drift apart (the same issue
   `evidence_type` had)?
2. Should `release_ref` be free text, or must a release be declared before
   evidence can name it, to avoid typos splitting a release?
3. Does inheritance (DESIGN.md §2.3) need a target dimension, e.g. "results from
   unit A count for unit B of the same build"? Deferred until a concrete need.
