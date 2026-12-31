import assert from "node:assert/strict";
import test from "node:test";
import { Container, Text } from "@earendil-works/pi-tui";
import { ChatSurface } from "../extensions/pi-slate/chat-surface.ts";
import type { ToolGroups } from "../extensions/pi-slate/tool-groups.ts";

test("native fallback decorates rows using Pi 1.12 line and nested layout entries", (t) => {
  const chat = new Container();
  const first = new Text("first", 0, 0), second = new Text("second", 0, 0);
  chat.addChild(first); chat.addChild(second);
  const surface = new ChatSurface(chat, {
    groups: { render: () => { throw new Error("simulate grouping failure"); } } as unknown as ToolGroups,
    decorate: (component, lines) => component === second ? lines.map(line => `decorated ${line}`) : lines,
  });
  t.after(() => surface.dispose());
  const display = (surface as unknown as { display: Container }).display;
  display.render = (width) => {
    Object.assign(display, { childLines: {
      width, children: display.children,
      entries: [{ kind: "lines", lines: ["first"] }, { kind: "nested", childLines: { height: 2 } }],
    } });
    return ["first", "second", "third"];
  };
  assert.deepEqual(chat.render(80), ["first", "decorated second", "decorated third"]);
});
