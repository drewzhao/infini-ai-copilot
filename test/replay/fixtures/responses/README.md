# Responses fixture contract

[The offline test](../../gpt-wire.test.mjs) uses the fictional model `example-reasoner` and generates Responses streams in memory. It covers a plain reply, a tool call, its matching result, three restarts of the provider process and a fresh conversation. Run `npm run test:replay:integration` from the extension root. The [acceptance guide](../../README.md#responses) describes the separate opt-in live check.

The verifier reads `response.completed.response.output` independently of the extension. Each subsequent request must preserve the ordered items, including phases, IDs, summaries and encrypted content. The exact tool result must follow the matching call. A missing terminal, a reordered item, edited arguments or an altered marker fails the check. The verifier keeps digests in memory and reports counts only. Never add raw captured provider output to fixtures.

The [adapter tests](../../../../src/responsesApi.test.ts) also cover empty summaries, incomplete streams, stale reasoning fields, invalid tool calls and cancellation.
