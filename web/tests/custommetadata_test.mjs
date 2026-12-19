import test from "node:test";
import assert from "node:assert/strict";
import { customMetadataOf, mergeCustomRows } from "../static/custommetadata.js";

test("custom metadata leaves out what the form fills itself", () => {
  const pairs = customMetadataOf({ rig: "B2", operator: "amy", notes: "n", location: "x", tags: ["a"], campaign: {}, runs: 3 });
  assert.deepEqual(pairs, [{ key: "rig", value: "B2" }, { key: "operator", value: "amy" }, { key: "runs", value: "3" }]);
});

test("suggestions add unknown keys and fill empty values, never typed ones", () => {
  const rows = [{ key: "rig", value: "B7" }, { key: "operator", value: "" }];
  const merged = mergeCustomRows(rows, [{ key: "rig", value: "B2" }, { key: "operator", value: "amy" }, { key: "fixture", value: "F1" }]);
  assert.deepEqual(merged, [
    { key: "rig", value: "B7" },
    { key: "operator", value: "amy", prefilled: true },
    { key: "fixture", value: "F1", prefilled: true },
  ]);
});
