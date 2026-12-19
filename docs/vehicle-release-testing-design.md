# Vehicle Release Testing — Design

Status: **Draft for review** — [#258](https://github.com/nesono/evidence_store/issues/258)

## 1. Problem

Every evidence record names its system under test (SUT) by software:
`repo` + `branch` + `rcs_ref` (DESIGN.md §2.1). That fits software releases,
where the question is "is commit X good?".

For a **vehicle release** the question is "is *this vehicle* good to hand over?".
The SUT is a specific physical vehicle (identified by its VIN). What was tested is
the vehicle **as configured at the time of the test**: the software on each ECU,
the hardware generation, variant and options, calibration data. That
configuration changes over the vehicle's life (reflash, part swap, retrofit),
and the same commit runs on many vehicles.

Today we have only `metadata.vehicle_id`, `metadata.target_hw_type` and
`metadata.hw_generation`: free-form, unvalidated, unindexed, and with no notion
of the vehicle's configuration. Campaign executions record a single
`branch`/`rcs_ref` history (`campaign_execution_context`), which cannot describe
a vehicle running several software components.

## 2. Goals and non-goals

Goals

- Identify a vehicle as a first-class SUT and attach evidence to it.
- Record *which configuration* the vehicle had when each piece of evidence was produced.
- Answer release questions per vehicle: "what evidence exists for VIN X in its
  current configuration, what is missing, what failed?"
- Let evidence survive configuration changes when an impact analysis says it may
  (the vehicle analogue of result inheritance, DESIGN.md §2.3).
- Keep software evidence unchanged: existing clients, queries and records keep working.

Non-goals

- Fleet management, maintenance tracking, or being the source of truth for vehicle
  build data (that lives in PLM/ERP/diagnostics; we import or reference it).
- Deciding release policy (which tests are required) beyond what campaigns already
  express. A release *gate* is a possible follow-up (§8).
- Reading configuration from the vehicle itself (diagnostics tooling does that and
  posts the result).

## 3. Concepts

| Term | Meaning |
|---|---|
| **Vehicle** | A physical unit, keyed by VIN. Stable identity, rarely-changing attributes (model, variant, hw generation). |
| **Configuration snapshot** | An immutable description of a vehicle's state at a point in time: a set of components, each with a version. Content-addressed. |
| **Component** | One installed item: ECU software (`repo`, `rcs_ref`), a calibration dataset, a hardware part number. |
| **Vehicle release** | A named, intended configuration for one or more vehicles (e.g. `2027.1-fleetA`). Optional grouping used for reporting. |
| **SUT kind** | Whether an evidence record's subject is `software` (today) or `vehicle`. |

The key decision: **a vehicle-SUT record points at a vehicle *and* a configuration
snapshot.** The vehicle answers "which car", the snapshot answers "in what state".
Without the snapshot, evidence from before a reflash is indistinguishable from
evidence after it.

## 4. Data model

### 4.1 Vehicles and configurations

```sql
CREATE TABLE vehicle (
    vin           TEXT PRIMARY KEY CHECK (length(btrim(vin)) > 0),
    model         TEXT NOT NULL,
    variant       TEXT,
    hw_generation TEXT,
    attributes    JSONB NOT NULL DEFAULT '{}',   -- options, market, etc.
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by    TEXT NOT NULL
);

-- Immutable, content-addressed: identical component sets share one row.
CREATE TABLE vehicle_configuration (
    digest      TEXT PRIMARY KEY,                -- sha256 of canonical components
    components  JSONB NOT NULL,                  -- see below
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- History: which configuration a vehicle had from when.
CREATE TABLE vehicle_configuration_history (
    vin          TEXT NOT NULL REFERENCES vehicle(vin),
    revision     BIGINT NOT NULL,
    digest       TEXT NOT NULL REFERENCES vehicle_configuration(digest),
    valid_from   TIMESTAMPTZ NOT NULL,
    reason       TEXT,                            -- "reflash ADAS ECU", ticket link
    actor        TEXT NOT NULL,
    PRIMARY KEY (vin, revision)
);
```

`components` is a sorted list, canonicalised before hashing:

```json
[
  {"slot": "adas_ecu",  "kind": "software",    "repo": "myorg/adas", "rcs_ref": "3f2a…", "branch": "release/2027.1"},
  {"slot": "adas_ecu",  "kind": "calibration", "id": "cal-adas-0042"},
  {"slot": "front_cam", "kind": "hardware",    "part_number": "FC-200-B"}
]
```

`slot` names the position in the vehicle; `(slot, kind)` is unique within a
configuration. Software components reuse `repo`/`rcs_ref`, which links vehicle
evidence back to the existing software views.

Content addressing means two vehicles built identically share a digest, which is
what makes "evidence for this configuration across the fleet" cheap (§6).

### 4.2 Evidence

Add two nullable columns plus a discriminator rather than overloading `metadata`:

```sql
ALTER TABLE evidence
    ADD COLUMN sut_kind TEXT NOT NULL DEFAULT 'software'
        CHECK (sut_kind IN ('software', 'vehicle')),
    ADD COLUMN vin TEXT REFERENCES vehicle(vin),
    ADD COLUMN vehicle_config_digest TEXT REFERENCES vehicle_configuration(digest),
    ADD CONSTRAINT evidence_vehicle_sut CHECK (
        sut_kind = 'software'
        OR (vin IS NOT NULL AND vehicle_config_digest IS NOT NULL));

CREATE INDEX idx_evidence_vehicle ON evidence (vin, vehicle_config_digest);
CREATE INDEX idx_evidence_vehicle_config ON evidence (vehicle_config_digest);
```

What happens to `repo` / `branch` / `rcs_ref` for vehicle records (they are `NOT NULL`):

- **Option A (proposed):** keep them required and fill them with the *procedure's*
  repository and revision (where the test definition lives — campaign packages
  already carry `source.repository`). The SUT moves to the new columns. Minimal
  schema churn; existing filters still mean "tests defined in repo X".
- Option B: make them nullable for vehicle records. Cleaner semantically, but every
  existing query, index and UI view must handle `NULL`.

Option A changes the meaning of `rcs_ref` for vehicle rows, so the UI must label
it accordingly. **Reviewer decision needed (Q1).**

`metadata.vehicle_id`, `target_hw_type` and `hw_generation` stay accepted. On
ingest, a record with `metadata.vehicle_id` but no `vin` is stored as today
(software SUT); no automatic promotion, to avoid guessing the configuration.

### 4.3 Configuration inheritance

Mirrors `inheritance_declaration`, keyed by configuration instead of commit:

```
VehicleInheritanceDeclaration {
  id, created_at, created_by
  source_config_digest   -- configuration that was tested
  target_config_digest   -- configuration that inherits the results
  vin                    -- optional: restrict to one vehicle; NULL = any vehicle
  scope                  -- procedure refs / tags inherited
  justification          -- impact analysis, e.g. "only infotainment changed"
}
```

The common case — "reflashed infotainment, ADAS evidence still valid" — is a
declaration from the old digest to the new one scoped to ADAS procedures. The
server can show the component diff between the two digests to support the
justification; it does not decide validity itself.

## 5. API

New endpoints (RBAC: write requires the same role as evidence ingest):

```
POST   /api/v1/vehicles                         register vehicle
GET    /api/v1/vehicles?model=&variant=         list
GET    /api/v1/vehicles/{vin}                   vehicle + current configuration
POST   /api/v1/vehicles/{vin}/configurations    record a new configuration (→ digest, revision)
GET    /api/v1/vehicles/{vin}/configurations    history
GET    /api/v1/vehicle-configurations/{digest}  components
GET    /api/v1/vehicle-configurations/{a}/diff/{b}
POST   /api/v1/vehicle-inheritance              declare
GET    /api/v1/vehicle-inheritance?target_config_digest=
```

Evidence ingest accepts the new optional fields:

```json
{
  "sut_kind": "vehicle",
  "vin": "WVWZZZ1JZXW000001",
  "vehicle_config_digest": "sha256:…",
  "repo": "myorg/vehicle-tests", "branch": "main", "rcs_ref": "9c1e…",
  "procedure_ref": "release/brake_check",
  "evidence_type": "manual_test", "result": "PASS", "...": "..."
}
```

If `vin` is given without `vehicle_config_digest`, the server resolves the
configuration valid at `finished_at` from history and stores it. It never
updates the digest later: the record states what was believed at ingest time.

`GET /api/v1/evidence` gains `sut_kind`, `vin`, `vehicle_config_digest` filters and
an `include_inherited` flag that follows vehicle inheritance.

## 6. Queries this enables

- **Vehicle release status:** all evidence for `vin` whose digest is the vehicle's
  current configuration (or inherits into it), latest result per `procedure_ref`.
- **Stale evidence:** evidence for `vin` on a superseded configuration with no
  inheritance into the current one — "needs retest after reflash".
- **Fleet view:** all vehicles sharing a digest, and the union of their evidence.
- **Software trace:** vehicle evidence whose configuration contains
  `repo=myorg/adas, rcs_ref=3f2a…` — via a GIN index on `components` — so a software
  release view can show "also passed in vehicle on VIN X".

## 7. Campaigns

Campaign executions gain an optional vehicle context:

- An execution may be started **against a vehicle** (`vin`) instead of a software
  revision. The current configuration digest is captured at start.
- A configuration change during the execution appends a revision, like
  `campaign_execution_context` does for `rcs_ref` today. Evidence filed from the
  execution carries the digest current at filing time.
- Package `product.*` provenance (v3) stays as is: it describes what the package
  was built for, not which vehicle ran it.
- Offline executions capture VIN and digest when prepared; the tester can record a
  configuration change offline, reconciled on sync.

## 8. Phasing

1. Vehicles, configurations, history; evidence columns; ingest + filters. UI:
   vehicle page with configuration history and evidence list.
2. Configuration diff and vehicle inheritance; "stale evidence" view.
3. Campaign executions against vehicles (online, then offline).
4. Follow-up (separate design): vehicle release object with required procedure set
   and a go/no-go summary.

## 9. Alternatives considered

- **Metadata only** (`metadata.vin`, `metadata.config`): no migration, but no
  integrity, no history, no reliable indexing, and every client invents its own
  configuration format. Rejected — release decisions need the configuration to be
  trustworthy.
- **Treat the vehicle as a "repo" and the configuration digest as `rcs_ref`:**
  reuses everything, including inheritance, for free. Rejected because it breaks
  the meaning of `repo`/`branch` everywhere (links to Git, branch filters,
  the Bazel adapter) and hides the fact that a vehicle contains many software repos.
  Worth reconsidering if Q1 goes towards minimal change.
- **Mutable configuration on the vehicle row:** simpler, but loses the history that
  tells which state a past result applied to.

## 10. Open questions

1. Option A vs. B for `repo`/`branch`/`rcs_ref` on vehicle records (§4.2).
2. Is VIN always available, or do prototypes need another identifier (e.g. internal
   vehicle number)? If so, key on a surrogate ID with VIN as an attribute.
3. Who supplies configurations: diagnostics tooling via API, manual entry in UI,
   import from PLM? Affects whether manual edits must be allowed.
4. Granularity: do calibration and hardware parts belong in the digest from day one,
   or software only?
5. Should retention treat vehicle-release evidence differently (e.g. pinned by default)?
6. Access control: are vehicles scoped per team/project like campaigns?
