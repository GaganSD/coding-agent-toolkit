# pi-automode (beta)

Permission gate for Pi Coding Agent: command/path rules, optional thresholded safety review, local approvals, and protected-path blocks.

<p align="center"><img src="https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/docs/images/automode-flow.svg?sanitize=true" alt="How pi-automode decides: every tool call is checked against local rules. Blocklisted commands and protected paths are blocked. Allowlisted commands and workspace edits run. Anything else goes to an optional safety review, which lets safe actions run and asks you about the rest: allow once, always allow, or decline." width="860" /></p>

## Install

```bash
pi install npm:@gagansd/pi-automode
```

Run `/reload`, then `/automode on`. Automode starts off. It needs no API key, model or rules. Runs on macOS and Linux with Node 22.19 or later.

## What it does

| Tool call | Result |
| --- | --- |
| `read`, `edit` or `write` inside the workspace | Runs when Automode can verify the target |
| Write to a protected location | Blocked |
| Read of a sensitive path, or an unverified target | Asks you |
| `bash` command | Blocklist, then allowlist. Optional safety review. Then asks you. |
| Any other tool, including MCP and custom tools | Blocked |

Protected locations include the Pi agent directory, the project `.pi` folder, Git metadata, CI configuration, this extension and secret files. Rules and models cannot override these blocks.

When Automode asks, you choose **Allow once**, **Always Allow**, **Decline** or **Inspect details**. Escape declines.

> **Not a sandbox.** An approved command runs with your full user permissions. Automode cannot undo an action that started.

## Commands

| Command | Use |
| --- | --- |
| `/automode` | Open the panel: Turn On/Off, Rules, Logs, Decision Models, tuning values, Reset to defaults |
| `/automode on` / `off` | Turn checks on or off at once |
| `/automode rules` | Add or change allowlist and blocklist rules |
| `/automode logs` | Show recorded decisions, newest first |

## Decision models

A decision model is optional. Without one, Automode asks you about every call that no rule resolves. With one, the model labels each such call safe, unsafe or uncertain. Only a safe label above the set thresholds runs without a dialog.

The model receives the exact command and tool or path metadata. It never receives file contents, edits, your rules or the conversation.

## Verified startup

Start Pi through the bundled launcher to check the gate before each session:

```bash
pi-automode          # check the gate, then start Pi
pi-automode --check  # check only
```

In plain `pi`, a later extension hook can still change a call after Automode checks it. The launcher does not load your other extensions. A passed check means the gate loaded. It does not mean checks are on.

## More

- [Rules and pattern syntax](docs/rules.md)
- [Decision models and disclosure](docs/decision-models.md)
- [Settings panel and local data](docs/settings.md)
- [Launcher](docs/launcher.md)
