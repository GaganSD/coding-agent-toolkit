# Settings panel

The status line is color-coded: **Automode: On** green, **Automode: Off**
yellow, **Automode: Halted** red. In the TUI, `/automode` opens one
**Automode settings** panel. The top rows are **Turn On** / **Turn Off**,
**Rules**, **Logs**, **Decision Models**, and **Re-verify configuration** when
halted (showing the escaped halt reason). Rules, Logs, Decision Models, and
Re-verify open the existing flows and return to the panel afterwards.

The **Tuning** section lists seven value rows: **Approval wait**, **Immediate
safe threshold**, **Model confidence guard**, **Model review timeout**, **Model
requests per session**, **Keep logs**, and **Maximum log entries**. Each lists
presets plus **Custom** in its display unit (seconds, percent, days, or whole
counts). Bounds match the saved settings and **Custom** input is validated
before saving. Moving the highlight previews on screen only and never writes;
Enter saves the highlighted value, and Esc or ← restores the saved value.
**Reset to defaults** asks for confirmation, then saves the seven default tuning values. Tuning saves never
change model selection, disclosure consent, rules, or on/off state. Queue counts
appear in the on/off row detail.

Every save still goes through the command layer's operator and epoch checks. If
configuration changes while you are deciding, the stale save is refused. If
configuration changes unexpectedly, checks halt; inspect the settings, then
choose **Re-verify configuration** in the panel. Changes and approvals require
Pi's interactive terminal, not RPC or print mode. Non-TUI hosts keep the
`ui.select` menu and Settings fallback.

## Local data

- `<agent-dir>/automode.json`: saved on/off state, rules, decision model selection,
  decision model bindings, and limits. Usually `~/.pi/agent/automode.json`.
- `<agent-dir>/automode-logs.json`: bounded newline-delimited JSON decision log.
  It can include exact commands and arguments; treat it as sensitive.
  View or clear it through `/automode logs`.
