import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { templateFixture } from "./template-fixture.ts";

test("the skill picker filters by source and inserts the skill command, not the body", async t => {
  const f = await templateFixture(t, { SKILL: "Grilling guide", other: "Not a skill" }, undefined, undefined, "skill");
  const other = ["prompt", "extension"].map(source => ({ name: `example-${source}`, source, sourceInfo: { path: f.path("other") } }));
  f.commands([{ name: "skill:grilling", source: "skill", sourceInfo: { path: f.path("SKILL") } }, ...other]);
  f.interact(picker => {
    const list = stripVTControlCharacters(picker.render(96).join("\n"));
    assert.match(list, /Skills 1\/1/u);
    assert.match(list, /› skill:grilling/u);
    assert.doesNotMatch(list, /example-prompt|example-extension|Not a skill/u);
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, ["/skill:grilling "]);

  f.commands(other);
  await f.open();
  assert.equal(f.opened, 1);
  assert.deepEqual(f.notices, ["No readable skills. Add skills and run /reload."]);
});
