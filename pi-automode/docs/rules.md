# Rules

Open `/automode rules`, choose **Add rule**, then an allowlist/blocklist entry
for a command, `read`, `edit`, or `write`. Choose glob, exact, or regex mode in
that same picker. Rules match commands or canonical absolute paths, not messages.

- A literal command matches the entire string, including whitespace.
- A glob uses `*` for any sequence of characters. Every other character is
  literal. For example, `mv *` matches a command family, while `rm -rf .`
  without a wildcard matches only that exact invocation.
- Regex rules use an explicit mode and a restricted safe syntax; see below.
- Every blocklist outranks every allowlist. Operator allowlist entries are
  explicit permission for their full matching scope, not proof of safety.

**Choose patterns carefully.** `ls -la` does not match
`ls -la; rm -rf dist`, but the glob `ls *` does match that text. Shell
compositions, expansions, sensitive operands, broken executable/target evidence,
and unsupported `sort`/`date`/`diff` invocations still require local approval;
a text match alone does not remove these gates. Simple opaque programs such as
Git or package managers can receive explicit allowlist permission. This is
operator authority, not proof of the effects of scripts, hooks, or dependencies.

Built-in entries live in the separate `src/default-rules.ts` source file
(`dist/default-rules.js` in an installation). Read-only defaults still require
verified executable/flags/operands and complete non-sensitive evidence; they
never authorize an opaque command just because its text starts with `ls`.
Catastrophic-command defaults add hard blocks. They are always active while
On and are not an exhaustive shell security policy.

Operator rules can be edited, disabled, moved between allowlist/blocklist, or
deleted. Exact lookups and literal-prefix indexes avoid scanning unrelated
rules; patterns with no useful literal prefix necessarily cost more. Matching
has a bounded work budget: exceeding it blocks the action, never silently skips
a blocklist rule.

## Pattern syntax and settings

`tool` defaults to `bash`; `mode` defaults to `glob`. `read`/`edit`/`write`
patterns match the canonical absolute target path. `*` crosses directory
separators, so a path glob grants a subtree, not just direct children.

```json
{
  "allowlist": [
    { "text": "git status", "mode": "exact" },
    { "text": "git status[ ]+--short", "mode": "regex" },
    { "tool": "read", "text": "/shared/project/docs/*" }
  ],
  "blocklist": [{ "text": "rm -rf *" }],
  "reviewSafeThreshold": 0.99,
  "reviewConfidenceThreshold": 0.67,
  "approvalTimeoutMs": 60000
}
```

This is a settings fragment, not a complete `automode.json`. Regex mode always
matches the **whole string**. Supported: literals, optional leading `^` and
trailing `$`, `.`, character classes/ranges, `\\d`/`\\s`/`\\w` (and uppercase
negations), escaped punctuation, and `*`/`+`/`?` quantifiers. Groups,
alternation, lookaround, backreferences, counted repeats, and flags are refused
with a configuration error. Matching uses a non-backtracking state machine,
not arbitrary JavaScript regex execution. Exact mode permits a literal `*`.

**Always Allow** asks the selected decision model to choose among conservative,
code-generated generalized command patterns (or no suitable pattern). The
exact proposed scope must be confirmed with **Save and allow** before it becomes
permission. Bash families save a bare-command entry plus a whitespace-delimited
glob; native file tools save one directory/subtree pattern, not one entry per
file. A rejected, unavailable, or insufficient-confidence proposal saves nothing
and does not execute; retry with **Allow once** if appropriate. No chat-model
fallback is used. Ordinary workspace file tools already use the deterministic floor.

Verified system executables include Ubuntu 26's distribution-owned coreutils under `/usr/lib/cargo/bin/coreutils`, in addition to the standard system binary directories. User Cargo/PATH binaries and lookalike directories do not inherit that trust; program identity, executable permissions, flags, and operands must still pass verification. Verified system executables may be hard-linked, but their content and link metadata remain fingerprinted; hard-linked workspace operands still require approval.
