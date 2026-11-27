import test from "node:test";
import assert from "node:assert/strict";
import { EXAMPLES, LIMITS, parseSpec, validate } from "../src/core/genui.ts";
import { atoms, molecules } from "@apparatus/ui-kit";

const KIT = new Set([...Object.keys(atoms).map((n) => `atoms.${n}`), ...Object.keys(molecules).map((n) => `molecules.${n}`)]);

test("every example is valid", () => {
  for (const [name, spec] of Object.entries(EXAMPLES)) assert.deepEqual(validate(spec, KIT), [], name);
});

test("problems carry a path", () => {
  const p = validate({ type: "stack", children: [{ type: "text", variant: "huge" }, { type: "molecules.Nope" }, "x", { props: 1 }] }, KIT);
  assert.deepEqual(p.map((x) => x.path), ["$.children[0]", "$.children[1]", "$.children[2]", "$.children[3]"]);
  assert.match(p[1].message, /unknown type "molecules.Nope"/);
});

test("limits and JSON errors", () => {
  let deep: object = { type: "text", text: "x" };
  for (let i = 0; i <= LIMITS.depth; i++) deep = { type: "stack", children: [deep] };
  assert.ok(validate(deep, KIT).some((p) => /deeper/.test(p.message)));
  const wide = { type: "stack", children: Array.from({ length: LIMITS.nodes + 5 }, () => ({ type: "divider" })) };
  assert.equal(validate(wide, KIT).filter((p) => /nodes/.test(p.message)).length, 1);
  const r = parseSpec("{nope", KIT);
  assert.equal(r.spec, null);
  assert.equal(r.problems.length, 1);
  assert.ok(parseSpec(JSON.stringify(EXAMPLES.Plan), KIT).spec);
});
