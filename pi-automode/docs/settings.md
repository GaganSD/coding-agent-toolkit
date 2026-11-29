# Settings panel

The status line and panel header are color-coded: **Automode: On** green,
**Automode: Off** yellow, **Automode: Halted** red. **Settings** opens a compact,
full-width editor styled like Pi's native selectors, with horizontal separators,
for approval wait, immediate safe threshold, confidence
guard, model-review timeout and session budget, and log retention/entry limits.
Navigate with ↑/↓; type a number to replace a value inline, or press Enter to edit
it. Enter applies an edit; Tab applies it and moves to the next setting. Escape
cancels the current edit, or discards the draft when not editing. The layout height and
reserved help area stay stable as you navigate. Times are entered in seconds and
thresholds in percent, with default values and validated bounds shown in place.
Changes stay in a draft until **Save changes** (or Ctrl+S); **Cancel** discards them. **Reset to defaults** resets only those tuning values
and also requires Save. Model selection, disclosure consent, rules, and on/off
state are never changed by this reset. Queue counts remain visible in Settings.
If configuration changes unexpectedly, checks halt; inspect the settings,
then choose **Re-verify configuration** in the panel. Changes and approvals
require Pi's interactive terminal, not RPC or print mode.

## Local data

- `<agent-dir>/automode.json`: saved on/off state, rules, decision model selection,
  decision model bindings, and limits. Usually `~/.pi/agent/automode.json`.
- `<agent-dir>/automode-logs.json`: bounded newline-delimited JSON decision log.
  It can include exact commands and arguments; treat it as sensitive.
  View or clear it through `/automode logs`.
