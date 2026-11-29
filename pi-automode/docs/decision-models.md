# Decision models

Optional: without a decision model, unresolved calls require local approval.
With fresh disclosure consent, the selected model judges unmatched eligible
calls as **safe**, **unsafe**, or **uncertain**. A validated safe result above
the configured probability/confidence threshold can run without a dialog.
Unsafe, uncertain, malformed, unavailable, over-budget, or timed-out results
never grant permission; unresolved actions take the local approval path.
Hard blocks are never lifted.

In `/automode`, choose **Decision Models** to open a picker that lists
every decision model in Pi's registry—including models such as
vercel-ai-gateway's Jev (`typesafe-ai/jev`). Entries are marked
`login required` when that provider is not authenticated and `untested` when
availability is unknown; the current selection is pinned at the top with a
`[current]` marker. Selecting a decision model is the whole setup: it applies
immediately, with no separate disclosure dialog. **Rules only (no
decision model)** clears the selection in one step. Your coding model does not
change.

The picker shows the normalized destination and disclosure scope. Safety
review may transmit the **exact bounded bash command**, plus tool/path metadata;
Always Allow also transmits proposed command patterns. File bodies, write/edit
payloads, operator rule lists, and conversation history are not sent. Sensitive
or protected evidence stays local; oversized requests are refused rather than
truncated. Provider retention terms apply. Command screening is not a guarantee
that arbitrary command text contains no secret, so enable hosted review only
when this disclosure is acceptable.

Consent is bound to the exact
provider, model, credential-free endpoint, workspace, and disclosure version.
Credentials remain in Pi's auth system. There is no provider or chat-model fallback.

Model confidence is not a safety guarantee or a measured false-approval rate.
Immediate auto-approval defaults to `P(safe) >= 0.99` and `confidence >= 0.67`; both settings accept
finite values in `[0.5, 1]`. The same thresholds apply to model-selected reusable
patterns. This is not a calibrated security profile. Review defaults to a
2-second timeout and 100 requests per session; an Always Allow proposal consumes
another request. Evidence, settings, lifecycle, and audit availability are
rechecked before execution. Commands that cannot pass the privacy/integrity
checks stay local even when a decision model is selected.

Permission dialogs default to **60 seconds** (`approvalTimeoutMs`). If unanswered,
an eligible, completed **safe** judgment with `P(safe) > 0.50` and confidence at
or above `reviewConfidenceThreshold` may authorize this action once. Otherwise,
the action is declined and the coding model receives a block result so it can
try another approach. Explicit **Decline** or **Escape** never uses this fallback.
Hard blocks, protected targets, missing consent, failed reviews, cancellation,
settings drift, and changed evidence cannot be overridden. Timeout permissions
are recorded as `approval-timeout-model`; they never save reusable rules.
