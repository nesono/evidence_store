import test from "node:test";
import assert from "node:assert/strict";
import { derivedResult, finalizationBlockers } from "../static/finalizationcheck.js";

const procedure = {blocks:[
  {check:{id:"check",label:"Check"}},
  {field:{id:"distance",label:"Distance",required:true}},
]};
const finish = "2026-10-29T10:00:00Z";
const complete = {repo:"repo",branch:"main",rcs_ref:"build",result:"PASS",answers:{check:{outcome:"PASS"},distance:0}};

test("finalization identifies missing fields without requiring a separate save", () => {
  const targets = finalizationBlockers(procedure,{answers:{}},"").map(i=>i.target);
  for(const target of ["repo","branch","rcs_ref","result","finished","answer:check","notes"]) assert.ok(targets.includes(target),target);
  assert.ok(!targets.includes("save"));
});

test("complete PASS accepts a zero measurement, but missing inputs or failed checks block",()=>{
  assert.deepEqual(finalizationBlockers(procedure,complete,finish),[]);
  const invalid = {...complete,answers:{check:{outcome:"FAIL"}}};
  const targets = finalizationBlockers(procedure,invalid,finish).map(i=>i.target);
  assert.ok(targets.includes("answer:check"));
  assert.ok(targets.includes("answer:distance"));
});

test("SKIPPED needs check reasons and notes, not invented measurements",()=>{
  const skipped = {...complete,result:"SKIPPED",notes:"No equipment",answers:{check:{outcome:"NOT_EXECUTED",reason:"No equipment"}}};
  assert.deepEqual(finalizationBlockers(procedure,skipped,finish),[]);
  const targets = finalizationBlockers(procedure,{...skipped,notes:"",answers:{check:{outcome:"NOT_EXECUTED"}}},finish).map(i=>i.target);
  assert.ok(targets.includes("reason:check")); assert.ok(targets.includes("notes"));
});

const cluster = {blocks:[{check:{id:"a",label:"A"}},{check:{id:"b",label:"B"}},{check:{id:"c",label:"C"}}]};
const outcomes = (...list) => Object.fromEntries(list.map((outcome, i) => ["abc"[i], {outcome, reason: "no time"}]));

test("the checks imply the overall result once every check has an outcome",()=>{
  assert.equal(derivedResult(cluster, outcomes("PASS","PASS","PASS")), "PASS");
  assert.equal(derivedResult(cluster, outcomes("PASS","FAIL","NOT_EXECUTED")), "FAIL");
  assert.equal(derivedResult(cluster, outcomes("PASS","NOT_EXECUTED","PASS")), "SKIPPED");
  assert.equal(derivedResult(cluster, outcomes("PASS","PASS")), "");
  assert.equal(derivedResult({blocks:[{field:{id:"x"}}]}, {}), "");
});

test("SKIPPED keeps performed checks but needs one that was not run",()=>{
  const partly = {repo:"repo",branch:"main",rcs_ref:"build",result:"SKIPPED",notes:"Out of time",answers:outcomes("PASS","PASS","NOT_EXECUTED")};
  assert.deepEqual(finalizationBlockers(cluster,partly,finish),[]);
  const targets = finalizationBlockers(cluster,{...partly,answers:outcomes("PASS","PASS","PASS")},finish).map(i=>i.target);
  assert.ok(targets.includes("result"));
});
