import test from "node:test";
import assert from "node:assert/strict";
import { parseSnapshotEntries, stripSnapshotHints } from "./artifact-heuristics.mjs";

test("snapshot hints never impersonate labels, values, disabled state or expanded controls", () => {
  const rows = [
    '- button "Copy" [ref=e6] hint="data-testid:copy; in:Item: alpha"',
    '- button "Copy" [ref=e7] hint="data-testid:copy; in:Item: beta"',
    '- button [ref=e1] hint="icon:plus; disabled; expanded=true"',
    '- combobox "Effort: \\"disabled\\"" [expanded=false, ref=e2] hint="id:effort-a": High',
    '- combobox "Effort" [disabled, ref=e3] hint="id:effort-b": Pro',
    '- textbox "Prompt [ref=e99]" [ref=e4]: literal hint="preserve"',
  ];
  const entries = parseSnapshotEntries(rows.join("\n"));
  assert.deepEqual(entries.map(({ label, value, ref, disabled }) => [label, value, ref, disabled]), [
    ["Copy", undefined, "@e6", false], ["Copy", undefined, "@e7", false], [undefined, undefined, "@e1", false],
    ['Effort: "disabled"', "High", "@e2", false], ["Effort", "Pro", "@e3", true], ["Prompt [ref=e99]", 'literal hint="preserve"', "@e4", false],
  ]);
  assert.equal(entries[2].line, "- button [ref=e1]");
});

test("normalization ignores hint-like text inside a name or a multiline textbox value", () => {
  const first = '- textbox "literal hint=\\"unchanged\\"" [ref=e3]';
  const draft = ': hello hint="not metadata"\n- button "user\\q" [ref=e42]';
  const hinted = first + ' hint="name: \\"draft\\"; in:Stop model response"' + draft;
  assert.equal(stripSnapshotHints(hinted), first + draft);
  assert.deepEqual(parseSnapshotEntries(hinted).map((e) => e.ref), ["@e3"]);
});
