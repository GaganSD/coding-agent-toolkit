# pi-ask

Structured, interactive questions in the terminal, for decisions that need a human. The agent asks before it decides, and short structured answers keep the context small.

![pi-ask multi-select question](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-ask/assets/multi.png)

![pi-ask single-select question](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-ask/assets/single.png)

![pi-ask free-text question](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-ask/assets/text.png)

## Install

```bash
pi install npm:@gagansd/pi-ask
```

Run `/reload`. The tool adds 519 tokens to every request.

## Use

The agent calls the `ask_user` tool. If the agent asked in prose, run `/answer` to turn its message into a form.

| You want to | Do this |
| --- | --- |
| Choose one or several options | Answer a `single` or `multi` question |
| Type your own answer | Answer a `text` question, or pick **Type your own** |
| Paste a screenshot or file | Press Pi's paste key (`Ctrl+V` by default) |
| Change single to multi | Press `t` |
| Answer later | Press `Ctrl+L`. The form waits in a panel above the input. |
| Skip one question | Press `s` on that question |
| Cancel and say why | Press `c` on the review tab |

## Background questions

The agent can ask with `background: true`. The call returns at once and the agent keeps working. The form waits in a panel, and your message draft stays as it is. Press `Alt+A` to move between the panel and the input. Your answer reaches the agent at its next turn.

## Questions that expire

The agent can set `timeoutSeconds` and a `fallback` option. If you do not answer in time, the form applies the fallback. A fallback is the agent's guess, never your approval. Any key you press in the form stops the clock.

## Contract

Input: `{ title?, background?, timeoutSeconds?, questions: [{ id, label?, prompt, type: single|multi|text, options?, fallback? }] }`

Output:

- `status`: `submitted`, `cancelled`, `unavailable`, `invalid`, `queued`, `deferred` or `expired`
- `answers[id]`: `{ values, labels, customText?, note?, optionNotes? }`
- `unanswered`, `skipped` and `expired`: lists of question ids
- `comment`: your reason, on `cancelled` only

`queued`, `deferred` and `expired` are not your answers. Skips and fallbacks are not approval.

## Commands

| Command | Use |
| --- | --- |
| `/answer` | Turn the last assistant message into a form |
| `/ask-settings` | Open the settings panel |
| `/ask-panel` | Show waiting questions and move the keyboard to them |

The `/ask-settings` panel lists Auto-submit, Confirm dismiss, Double-press shortcuts, Footer hints, Notifications, Background questions, Question expiry, Expiry minimum and Reset config to defaults. Background questions, Question expiry and Expiry minimum sit under `Agent tool · requires /reload`; Expiry minimum has presets and a Custom seconds field.

Settings live in `~/.pi/agent/extensions/pi-ask.json`.

> **Privacy.** Pi saves answers, notes and drafts in the session file.

Full behavior: [reference](https://github.com/GaganSD/coding-agent-toolkit/blob/main/pi-ask/docs/reference.md).
