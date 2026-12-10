---
name: build-ui-panels
description: Build, restyle or review TUI panels for any Pi extension in this repo in the house style of pi-slate's `/slate` settings panel and `/prompts` picker. Use it for any `ctx.ui.custom` overlay — settings panel, picker, list-and-preview browser, model or key chooser — also when the request only says "add a /x command with options", "make a settings screen" or "match Slate". Gives tested templates plus layout, footer, key and wording rules.
---

# Build UI panels

- Reference UIs: pi-slate `/slate` (settings) and `/prompts` (picker).
- All extension panels use the same frame, panes, footer slots and keys.
- Labels and actions can change. Placement and behaviour must not change.
- Real 88-column captures and colour tokens: `references/anatomy.md`. Read it before you draw.

## 1. Start from the template

Files in `assets/control-panel/`. They use only `@earendil-works/pi-tui` and `@earendil-works/pi-coding-agent`.

| File | Contents |
|---|---|
| `frame.ts` | Overlay size, frame, panes, viewport, sections, bottom alignment |
| `panel.ts` | Focus rows, footer hints, host keys, value settings with preview |
| `example-panel.ts` | Settings panel (options, pages, preview) and `/example` command |
| `example-picker.ts` | List + preview picker (browse items, run an item action) |
| `example-panel.test.ts` | Behaviour tests for both |

Procedure:

1. Copy the folder to `<package>/src/ui/control-panel/`. Import only from this folder.
   - Packages publish separately. Copy the files. Do not import from other packages.
   - Do not use older local helpers (for example `pi-web-search/src/ui/frame.ts`). They lack the split ratio, grouped hints and key fallbacks.
   - Move old callers to the new folder in a separate change.
2. Select the base:
   - User changes values → `example-panel.ts`.
   - User browses items and acts on one → `example-picker.ts`.
   - Copy the base file and edit it. Do not write a new action or footer system.
   - Rename the class and command. Replace the rows or items.
3. Do not change `frame.ts` or `panel.ts` if possible.
   - If you change them, make the same change in pi-slate `picker-frame.ts` / `panel-focus.ts`. Those are the source.
4. Adapt and run the tests: `node --test --experimental-strip-types <file>`.
5. Open the panel in real Pi (headless: `tmux` + `capture-pane`). Compare with `references/anatomy.md`.

- Pi strips types only. Do not use parameter properties, enums or namespaces.

## 2. Layout

- Overlay: `ctx.ui.custom(factory, PICKER_OVERLAY)`. Centred, 88 columns, 22 rows max.
- Frame: rounded `border` box. Bold title on the left (`Web search settings`). Then one blank row.
- Search: first body row. Accent `Search` label, filled field.
  - Search matches label, detail and hidden aliases.
- Panes: `pickerBody` gives list `│` details.
  - Settings: 40/60. Pickers: 30/70.
  - Below 68 columns the panes stack. Below 13 rows the frame goes away.
- Footer: blank row, hint row, blank row.

## 3. Left pane (list)

- Show labels only. Do not show values, status or counts. The right pane shows them.
- Page rows (open another screen) go first: bold label, accent `›` at the right edge.
- One full-width rule after the page rows.
- Then sections: `── Layout`, `── Help`.
  - Put a shared note on the heading, not on each row: `── Surfaces · requires /reload`.
- Rows that leave the panel (Report a bug) end with muted `↗`.
- The selected row keeps its `selectedBg` bar in both panes. Only its `›` dims when focus moves right.

## 4. Right pane (details)

- Order: accent bold title, one sentence, blank row, content.
- Settings: list the options as `● saved` / `○ other`. No `── Value` heading.
- Custom value: one option row that is always visible: `Custom  [ 15  ]%`.
  - The input opens when the row is highlighted. ↑↓ can leave it.
- Preview: `── Preview` and a small sketch, bottom-aligned (`bottomAligned`).
  - Bottom alignment stops the sketch from moving when the option count changes.
  - Draw real UI parts. Do not invent labels.
- Pages: a short visual summary, not a list of settings. Dim `alias: /command` at the bottom.
- Keep text short. Do not repeat notes. Do not explain keys.

## 5. Pickers (list + preview)

- Reference: pi-slate `/prompts`, `/skills`. Base: `example-picker.ts`.
- Split 30/70: `pickerBody(..., 0.3)`. `Search` is the first row of the list pane.
- Search field is empty. Do not add placeholder text.
- Right pane at rest: accent name, dim id, one sentence, `── Preview`, body.
- `→` gives the preview focus. Header shows muted `1–13 / 52 ↓`. ↑↓ scroll.
- Enter runs the main action (Insert, Use, Open docs) in both panes.
- Footer, three groups:
  `↑↓ Scroll  Enter Use · ← Back  → Preview · o Open  c Copy ...... Esc Close`
  - Keep `← Back` and `→ Preview` in both panes. Dim the one that does not apply.
  - Do not give two keys the same action. If the item has one action, use Enter and remove the third group.
- Use 96 columns only if this footer does not fit in 88.

## 6. Footer hints

- Use `settingsHints` (or `groupedHints` for other layouts).
- Fixed slots in groups, split by `·`:
  `↑↓ Move  Enter Open · ← Back  → Edit ............ Esc Close`
- `Esc Close` stays at the right edge, like a browser close button.
- Slots do not move between states:
  - Change the label in place (Move → Choose, Open/Change → Save).
  - Dim a hint that does not apply. Do not remove it.
  - Pad each slot to its longest label.
- Extra item actions (`o Open`, `c Copy`) go in a third group, before `Esc Close`.
- One action list drives `handleInput` and the footer. Then no hint shows a dead key.

## 7. Keys

- Read all keys from the host `tui.select.*` bindings with `selectionKeys`.
- Do not match `"enter"`, `"right"` or `"left"` directly. Use `controls.confirms`, `controls.open`, `controls.back`.
- Take hint labels from the same `controls` object.
- Check actions in this order: Close, movement, then others.
  - Reason: a remapped cancel or nav key must not save, insert or open.
- If nav, cancel or confirm uses an arrow, Open and Back change to Tab and Shift+Tab.
- Space and letters go to the search field.
  - Do not let Space confirm or open while search has focus.
  - Bind letter actions (`o`, `c`) only in a pane without a text field.
- Enter and → open the right pane for all settings, also On/Off. Enter never toggles directly.

## 8. Behaviour

- Preview does not save. Moving calls `apply(value, true)`: screen only, no disk write.
- Enter saves. ← or Esc restores the original value.
- Esc goes back one level: edit → list → close. In an embedded page, Esc goes back to settings.
- `dispose()` is idempotent. It always settles the `ctx.ui.custom` promise (Esc, Ctrl+C, host close).
- One component per screen.
  - A page opened from settings and from its own command (`/theme`) is the same component.
  - Embedded title: `Brand › Page`, `Esc Back`. Standalone title: `Brand page`, `Esc Close`. Use `pageTitle`.
- Commands: one `/<ext> settings` panel, with `/<ext>` as alias. Do not add subcommands.
  - Reason: users find settings by search. Subcommands need docs.

## 9. Wording

- Use one name per setting in the panel, shortcuts, README and llms.txt.
- Labels: short nouns (Sidebar width, Process ID).
- Details: one sentence. Do not start with "This setting".
- Use plain status words (Shown, Hidden, 20%), not symbols.

## 10. Checklist

- [ ] Template tests pass with your rows or items.
- [ ] Test: footer columns are the same in list and edit focus.
- [ ] Test: with remapped `tui.select.*` keys, save, open, back and close work.
- [ ] Preview writes nothing to disk. Esc restores. Enter saves once.
- [ ] Checked in real Pi at 88 columns and in a narrow terminal.
- [ ] README, llms.txt and CHANGELOG use the panel labels.
