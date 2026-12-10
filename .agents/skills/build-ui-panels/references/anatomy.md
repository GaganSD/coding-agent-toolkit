# Control panel anatomy

Real pi-slate captures, 88 columns, Pi 1.9.

## 1. Settings list (page row selected)

```
╭──────────────────────────────────────────────────────────────────────────────────────╮
│ Slate settings                                                                       │
│                                                                                      │
│ Search                                                                               │
│ › Theme                        › │ Theme                                             │
│   Shortcuts                    › │                                                   │
│ ──────────────────────────────── │ █████████████████████████████████████████████     │
│ ── Layout                        │ Catppuccin Macchiato · Rosewater                  │
│   Sidebar                        │                                                   │
│   Sidebar width                  │ █▀█   Pi Agent                                    │
│   Spacing                        │ █▀ █  ▂▁▂▅▇█▇ Working…                            │
│   Composer details               │                                                   │
│   Process ID                     │                                                   │
│   Message history                │                                                   │
│ ── Surfaces · requires /reload   │                                                   │
│   Header                         │                                                   │
│   Footer                         │                                                   │
│   ↓ 7 more                       │ alias: /theme                                     │
│                                                                                      │
│  ↑↓  Move     Enter  Open    ·   ←  Back       →  Open                    Esc  Close │
│                                                                                      │
╰──────────────────────────────────────────────────────────────────────────────────────╯
```

- Title left, bold. Blank row.
- `Search` row, full width.
- Left: page rows (bold, `›`), rule, `── Section` groups. Labels only.
- `↓ 7 more` on the last list row when rows overflow.
- Right: title, sentence, summary. `alias: /theme` at the bottom, dim.

## 2. Editing a value (right pane has focus)

```
╭──────────────────────────────────────────────────────────────────────────────────────╮
│ Slate settings                                                                       │
│                                                                                      │
│ Search                                                                               │
│   Theme                        › │ Sidebar                                           │
│   Shortcuts                    › │ Shows or hides the sidebar.                       │
│ ──────────────────────────────── │                                                   │
│ ── Layout                        │ › Shown                                           │
│ › Sidebar                        │   Hidden                                          │
│   Sidebar width                  │                                                   │
│   Spacing                        │                                                   │
│   Composer details               │                                                   │
│   Process ID                     │ ── Preview                                        │
│   Message history                │ ╭─ Pi ──────────────────────────────────┬───────╮ │
│ ── Surfaces · requires /reload   │ │ ┃ ━━━━━━━━━━━━━━                      │ ━━━━  │ │
│   Header                         │ │                                       │ ━━━   │ │
│   Footer                         │ │ › ━━━━━━       pid 4821 · opus · high │       │ │
│   ↓ 7 more                       │ ╰─ ━━━ · ━━━━━ ─────────────────────────┴───────╯ │
│                                                                                      │
│  ↑↓  Choose   Enter  Save    ·   ←  Back       →  Edit                    Esc  Close │
│                                                                                      │
╰──────────────────────────────────────────────────────────────────────────────────────╯
```

- Left cursor bar stays. Its `›` dims.
- Right pane gets the moving cursor.
- Footer slots stay. Move → Choose, Open → Save. Back becomes active.
- `── Preview` sketch stays at the bottom.

## 3. Page opened from settings

```
╭──────────────────────────────────────────────────────────────────────────────────────╮
│ Slate › Theme                                                                        │
│                                                                                      │
│ Themes 4/7 ↓1                          │ Catppuccin Macchiato                        │
│   System default                       │                                             │
│ ── Catppuccin · Light                  │ Palettes 1/15 ↓3                            │
│   Latte                                │ › ████ Rosewater                    #f4dbd6 │
│   Frappé                               │   ████ Flamingo                     #f0c6c6 │
│ ── Catppuccin · Dark                   │   ████ Pink                         #f5bde6 │
│ › Macchiato                            │   ████ Mauve                        #c6a0f6 │
│   Mocha                                │   ████ Red                          #ed8796 │
│ ── Other                               │   ████ Maroon                       #ee99a0 │
│   Tokyo Night                          │   ████ Peach                        #f5a97f │
│   Black Metal                          │   ████ Yellow                       #eed49f │
│ ────────────────────────────────────── │   ████ Green                        #a6da95 │
│ ── Style                               │   ████ Teal                         #8bd5ca │
│   Logo                                 │   ████ Sky                          #91d7e3 │
│   Working animation                    │   ████ Sapphire                     #7dc4e4 │
│                                                                                      │
│  ↑↓  Move     Enter  Save    ·   ←  Settings   →  Palettes                Esc  Back  │
│                                                                                      │
╰──────────────────────────────────────────────────────────────────────────────────────╯
```

- Title `Slate › Theme`. Opened by `/theme`: `Slate theme`.
- `←` label tells the destination (`Settings`). Trailing hint: `Esc Back`.
- A different group in one list gets a rule above its heading (`── Style`).

## 4. List with scrolling preview (template picker)

```
╭──────────────────────────────────────────────────────────────────────────────────────────────╮
│ Prompts                                                                                      │
│                                                                                              │
│ Search                     │ alpha-notes                                                     │
│ Templates 1/13             │ /alpha-notes                                                    │
│ › alpha-notes              │ Example template for the docs                                   │
│   bravo-steps              │                                                                 │
│   charlie-check            │ ── Preview                                                      │
│   delta-draft              │ Lorem ipsum dolor sit amet, consectetur adipiscing elit.        │
│   echo-list                │ Sed do eiusmod tempor incididunt ut labore.                     │
│   foxtrot-scan             │                                                                 │
│   golf-plan                │ Ut enim ad minim veniam, quis nostrud exercitation ullamco      │
│   hotel-tidy               │ laboris nisi ut aliquip ex ea commodo consequat.                │
│   india-sum                │                                                                 │
│   juliet-log               │ Duis aute irure dolor in reprehenderit in voluptate velit       │
│   kilo-map                 │ esse cillum dolore eu fugiat nulla pariatur.                    │
│   lima-fix                 │ …                                                               │
│   mike-tour                │                                                                 │
│                                                                                              │
│  ↑↓  Scroll   Enter  Insert  ·   ←  Back   →  Preview  ·   o  Open   c  Copy      Esc  Close │
│                                                                                              │
╰──────────────────────────────────────────────────────────────────────────────────────────────╯
```

- 30/70 split. Overlay 96 columns, because the footer needs ~90.
- Three groups: move + main action · pane switch · item actions. `Esc Close` far right.
- Hints that do not apply are dim. They do not move.
- Preview focus: header shows muted `1–13 / 52 ↓`.

## 5. Small terminals

- Below 68 columns: panes stack, rule between them.
- Below 13 rows or 24 columns: no frame. Search, current row, title only.
- Footer too wide: key chips without labels, then the plain footer.

## 6. Colour tokens

| Element | Token |
|---|---|
| Frame, divider, rules, `·` | `border` |
| Title | bold text; brand prefix `muted` |
| `Search`, right title, page `›`, `●`, active key chip | `accent` |
| Key chip and search field fill | `userMessageBg` |
| Selected row | `selectedBg`; bold when its pane has focus |
| Section headings, hint labels, `↗` | `muted` |
| Inactive hints, `○`, footnotes, `saved` tag | `dim` |
| Validation message | `error` |

- Use theme tokens only. Do not hard-code colours.
