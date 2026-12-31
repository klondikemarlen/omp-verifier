# OMP RPC Prompt Result Evidence

## HTTP status in prompt results

This evidence applies to prompt error diagnostics from OMP 19.9.1 (`v19.9.1`, commit `a1f4b2567db4f911da9f62486a7c2030d35055d2`). It does not establish what other OMP versions or every provider emit.

- [RPC contract (`rpc-types.ts`, lines 296–329)](https://github.com/can1357/oh-my-pi/blob/a1f4b2567db4f911da9f62486a7c2030d35055d2/packages/coding-agent/src/modes/rpc/rpc-types.ts#L296-L329): `prompt_result` has an optional `error`; `RpcPromptError` declares `httpStatus?: number` separately from `message: string` and `retryable: boolean`.
- [Producer (`rpc-prompt-results.ts`, lines 304–335)](https://github.com/can1357/oh-my-pi/blob/a1f4b2567db4f911da9f62486a7c2030d35055d2/packages/coding-agent/src/modes/rpc/rpc-prompt-results.ts#L304-L335): a final assistant `stopReason: "error"` produces `status: "error"`; `promptError` copies only an available structured status: `if (message.errorStatus !== undefined) error.httpStatus = message.errorStatus;`. The producer builds the provider message separately.
- [Frame emission (`rpc-prompt-results.ts`, lines 282–296)](https://github.com/can1357/oh-my-pi/blob/a1f4b2567db4f911da9f62486a7c2030d35055d2/packages/coding-agent/src/modes/rpc/rpc-prompt-results.ts#L282-L296): `#report` attaches the outcome's `error` to the `prompt_result` frame, correlated by the prompt ID.

An explicit numeric `error.httpStatus === 429` supports a fixed HTTP 429 diagnostic. If the status is absent, even error text containing `HTTP 429` is not evidence of that status. Report a generic failure instead; never include provider error text or arbitrary frame fields in the automatic review report.
