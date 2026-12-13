import test from "node:test";
import assert from "node:assert/strict";
import { draftControlsHTML, hasAssessedResults, readDraftForm, softwareHint } from "../static/campaigndrafts.js";

test("draft controls keep stable field IDs and escape entered values", () => {
  const procedure = {
    blocks: [
      {
        field: {
          id: "measurement",
          type: "measurement",
          label: "Distance",
          unit: "m",
        },
      },
      { check: { id: "visible", label: "Visible" } },
      { field: { id: "note", type: "text", label: "Note" } },
    ],
  };
  const html = draftControlsHTML(
    procedure,
    {
      answers: {
        measurement: 0,
        visible: { outcome: "FAIL", reason: "<script>" },
        note: "</textarea><script>",
      },
    },
    "procedure.md",
    {},
  );
  assert.ok(html.includes('data-answer="measurement"'));
  assert.ok(html.includes('value="0"'));
  assert.ok(html.includes('value="FAIL" selected'));
  assert.ok(html.includes('data-outcome="FAIL" aria-pressed="true"'));
  assert.ok(html.includes('data-outcome="PASS" aria-pressed="false"'));
  assert.ok(!html.includes("<script>"));
});

test("form captures typed answers and preserves labels on previously saved links", () => {
  const inputs = [
    { dataset: { answer: "measurement", type: "measurement" }, value: "0" },
    { dataset: { answer: "visible", type: "check" }, value: "NOT_EXECUTED" },
    {
      dataset: { answer: "links", type: "evidence" },
      value: "https://example.org/log",
    },
  ];
  const form = {
    elements: { namedItem: name => name === "evidence_type" ? null : ({ value: "" }) },
    querySelectorAll: (selector) =>
      selector === "[data-answer]"
        ? inputs
        : [{ dataset: { reason: "visible" }, value: "no equipment" }],
  };
  const data = readDraftForm(form, {
    links: [{ uri: "https://example.org/log", label: "Recording" }],
  });
  assert.equal(data.answers.measurement, 0);
  assert.deepEqual(data.answers.visible, {
    outcome: "NOT_EXECUTED",
    reason: "no equipment",
  });
  assert.deepEqual(data.answers.links, [
    { uri: "https://example.org/log", label: "Recording" },
  ]);
  inputs[1].value = "";
  assert.throws(() => readDraftForm(form), /Select a check outcome/);
});

test("software changes distinguish unassessed drafts from drafts with recorded results", () => {
  const procedure = { blocks: [
    { check: { id: "visible" } },
    { field: { id: "distance", type: "measurement", default: 0 } },
    { field: { id: "note", type: "text" } },
  ] };
  assert.equal(hasAssessedResults({ answers: { distance: 0 } }, procedure), false);
  assert.equal(hasAssessedResults({ answers: { visible: { outcome: "PASS" } } }, procedure), true);
  assert.equal(hasAssessedResults({ answers: { distance: 2 } }, procedure), true);
  assert.equal(hasAssessedResults({ notes: "Observed the fix" }, procedure), true);
});

test("the software hint appears only for attempts started before a software change", () => {
  const execution = { branch: "main", rcs_ref: "new", context_changes: [{ changed_at: "2026-11-26T12:00:00Z" }] };
  const attempt = (data, extra = {}) => ({ created_at: "2026-11-26T09:00:00Z", data: { branch: "main", ...data }, ...extra });

  assert.equal(softwareHint(attempt({ rcs_ref: "new" }), execution, 2), null);
  assert.equal(softwareHint(attempt({ rcs_ref: "old" }), { ...execution, context_changes: [] }, 2), null);
  assert.equal(softwareHint(attempt({ rcs_ref: "old" }, { created_at: "2026-11-26T13:00:00Z" }), execution, 2), null);
  assert.equal(softwareHint(attempt({ rcs_ref: "old" }), execution, false).kind, "adopt");
  assert.equal(softwareHint(attempt({ rcs_ref: "old" }), execution, true).kind, "close-and-repeat");
  assert.equal(softwareHint(attempt({ rcs_ref: "old" }, { finalized_at: "2026-11-26T10:00:00Z" }), execution, 2).kind, "repeat");
  const hint = softwareHint(attempt({ rcs_ref: "old" }), execution, true);
  assert.equal(hint.campaignBranch, "main");
  assert.equal(hint.campaignRevision, "new");
});
