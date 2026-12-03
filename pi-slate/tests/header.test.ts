import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CombinedAutocompleteProvider, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { piLogoLines, piMinimalLogoLines, piWordmark, renderSlateHeader, supportsPiLogo } from "../extensions/pi-slate/header.ts";
import { logoArgumentCompletions, parseLogoArgs } from "../extensions/pi-slate/layout.ts";

const theme = { fg: (_name: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;

test("header uses the stock Pi mark and the product stack, not a greeting", () => {
  const lines = renderSlateHeader({
    width: 72, path: "/Users/operator/GitHub/pi-extensions",
    identity: { version: "1.0.4", model: "grok-4.6 (bedrock)", thinking: "medium" },
    logo: true, logoStyle: "original", theme,
  });
  const plain = lines.map(stripVTControlCharacters);
  assert.equal(plain.length, 3);
  assert.equal(plain[0]!.indexOf("Pi Agent v1.0.4"), 6);
  assert.equal(plain[1]!.indexOf("grok-4.6 (bedrock) · medium"), 6);
  assert.equal(plain[2]!.indexOf("~/pi-extensions"), 6);
  assert.doesNotMatch(plain[2]!, /\/Users/);
  assert(!plain.some(line => /^─+$/.test(line)), "no plain hairline under the header");
  assert.doesNotMatch(plain.join("\n"), /Ready when you are|slate \/ /);
  assert(plain[0]!.includes("▀"));
  assert(lines.every(line => line.startsWith(" ") && visibleWidth(line) === 72));
});

test("wordmark fallback stays compact", () => {
  const lines = renderSlateHeader({
    width: 40, path: "/tmp/project", identity: { version: "1.0.4", model: "grok-4.6" }, logo: false, theme,
  });
  assert.doesNotMatch(lines.join("\n"), /New session started|Ready when/);
  const plain = lines.map(stripVTControlCharacters);
  assert.equal(plain.length, 3);
  assert.match(plain[0]!, /^ Pi Agent v1\.0\.4/);
  assert.match(plain[1]!, /^ grok-4\.6/);
  assert.match(plain[2]!, /^ ~\/project/);
  assert(lines.every(line => line.startsWith(" ") && visibleWidth(line) === 40));
});

test("identity truncates safely and strips untrusted terminal controls", () => {
  for (const width of [0, 1, 2, 8, 11, 12, 20, 40, 100]) {
    const lines = renderSlateHeader({
      width, path: "/tmp/verylong长工程名字🙂\n\x1b[2J",
      identity: { version: "1.0.4", model: "long\n\x1b[2Jmodel".repeat(3), thinking: "high" },
      logo: true, theme,
    });
    assert.equal(lines.length, width === 0 ? 0 : 3);
    assert(lines.every(line => line.startsWith(" ") && visibleWidth(line) === width));
    assert(lines.every(line => !line.includes("\n") && !line.includes("\x1b[2J")));
    if (width === 11) assert.match(stripVTControlCharacters(lines[0]!), /^ Pi /);
    if (width === 12) assert.match(stripVTControlCharacters(lines[0]!), /^ █▀█/);
  }
});

test("minimal logo matches the stock mark's 4×2 geometry in white", () => {
  const lines = renderSlateHeader({
    width: 72, path: "/Users/operator/GitHub/pi-extensions",
    identity: { version: "1.0.4", model: "grok-4.6 (bedrock)", thinking: "medium" },
    logo: true, logoStyle: "minimal", theme,
  });
  const plain = lines.map(stripVTControlCharacters);
  assert.equal(plain.length, 3);
  assert.match(plain[0]!, /^ █▀█ {2}Pi Agent v1\.0\.4/);
  assert.match(plain[1]!, /^ █▀ █ grok-4\.6 \(bedrock\) · medium/);
  assert.match(plain[2]!, /^ {6}~\/pi-extensions/);
  assert(lines.slice(0, 2).every(line => line.includes("\x1b[")), "mark stays painted white");
  assert(lines.every(line => line.startsWith(" ") && visibleWidth(line) === 72));
});

test("minimal is the default logo style", () => {
  const lines = renderSlateHeader({
    width: 72, path: "/tmp/project", identity: { version: "1.0.4" }, logo: true, theme,
  });
  const plain = lines.map(stripVTControlCharacters);
  assert.equal(plain.length, 3);
  assert.match(plain[0]!, /^ █▀█/);
});

test("logo command parses original, minimal, and the toggle", () => {
  assert.deepEqual(parseLogoArgs(""), { ok: true });
  assert.deepEqual(parseLogoArgs("minimal"), { ok: true, value: "minimal" });
  assert.deepEqual(parseLogoArgs(" ORIGINAL "), { ok: true, value: "original" });
  assert.deepEqual(parseLogoArgs("retro"), { ok: false });
  assert.deepEqual(parseLogoArgs("minimal extra"), { ok: false });
  assert.deepEqual(logoArgumentCompletions("m"), [{ value: "minimal", label: "minimal" }]);
  assert.deepEqual(logoArgumentCompletions(" "), [
    { value: "original", label: "original" },
    { value: "minimal", label: "minimal" },
  ]);
  assert.equal(logoArgumentCompletions("retro"), null);
});

test("logo argument completion keeps the command separator", async () => {
  const provider = new CombinedAutocompleteProvider([
    { name: "logo", getArgumentCompletions: logoArgumentCompletions },
  ], process.cwd());
  for (const text of ["/logo ", "/logo m", "/logo  m"]) {
    const suggestions = await provider.getSuggestions([text], 0, text.length, { force: false, signal: new AbortController().signal });
    assert.ok(suggestions);
    const item = suggestions.items.find(item => item.value === "minimal")!;
    const result = provider.applyCompletion([text], 0, text.length, item, suggestions.prefix);
    assert.match(result.lines[0]!, /^\/logo +minimal$/);
    assert.deepEqual(parseLogoArgs(result.lines[0]!.slice(5)), { ok: true, value: "minimal" });
  }
});

test("logo helpers share the same 4×2 grid", () => {
  const minimal = piMinimalLogoLines(theme);
  const stock = piLogoLines(theme);
  assert.equal(minimal.length, 2);
  assert(minimal.every(line => visibleWidth(line) === 4));
  assert.equal(stock.length, 2);
  assert(stock.every(line => visibleWidth(line) === 4));
  assert.deepEqual(minimal.map(stripVTControlCharacters), ["█▀█ ", "█▀ █"]);
});

test("logo helpers keep the official bitmap and skip Apple Terminal", () => {
  const [top, bottom] = piLogoLines(theme);
  assert.equal(visibleWidth(top), 4);
  assert.equal(visibleWidth(bottom), 4);
  assert.match(piWordmark(theme), /P.*i/);
  assert.equal(supportsPiLogo({ TERM_PROGRAM: "Apple_Terminal" }), false);
  assert.equal(supportsPiLogo({ TERM_PROGRAM: "iTerm.app" }), true);
});
