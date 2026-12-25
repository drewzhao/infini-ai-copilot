# VS Code language model API compatibility

Keep Copilot and Local results separate. A working field on one Stable build can
change without notice. The harness selects the caller. It does not grant access
to additional extension APIs.

## Dependencies to retest

| Surface | What to check on both harnesses | Fallback or risk |
| --- | --- | --- |
| `LanguageModelDataPart` with MIME type `usage` | Compare prompt, completion and total counts with a completed reply and a visible reply stopped at the output limit. Repeat without the total. | The data part is a public type. The usage payload is a host convention. Omit incomplete counts and multi-request billing aggregates. |
| `LanguageModelThinkingPart` | Check for a callable constructor. Test absent, missing, partial and complete native history after restart. Compare the outgoing request with the original stream. | The optional display path remains provisional. The extension owns replay independently of the view. |
| `isBYOK`, `isUserSelectable` | Omit each field independently. Select the model and send two turns. | A successful selection does not verify all picker or Agents window behavior. Keep the tool capability check. |
| `configurationSchema`, `modelConfiguration` | Save a smaller output limit. Omit the schema and the request option separately. Check the transmitted limit and the picker controls independently. | The host can also supply `configuration`. An existing limit may still work even when its UI is unavailable. |
| `modelOptions._conversationId` | Omit the hint and check ordinary and tool turns separately. Retest after restart. | Without a reliable conversation scope, prefer missing history to replaying another session's data. Never send the raw hint. |
| Copilot output limits | Compare the picker, the host’s input and output budgets, the outbound request and the service’s actual usage. Retest after model discovery expires. | Check that a smaller user or host limit still wins. Recheck the Copilot hints before allowing larger replies on a new host. |

## Qualification record

On 2026-12-25, version 0.7.8 used separate macOS Stable profiles with no proposal flags.

| Stable version | Caller | Result |
| --- | --- | --- |
| 1.130.0 and 1.151.1 | Extension host test, no chat harness | Five synthetic Chat Completions and Messages cases per version passed after restart through the direct provider fallback. The fallback does not exercise the picker. |
| 1.151.1 | Copilot | File reads, automatic compaction with a reduced advertised window, and restart passed. The host supplied an explicit output ceiling. A larger per-request allowance left the advertised input budget unchanged. Verify counts in the session record even when the host’s finish reason differs from the API. |
| 1.151.1 | Local | File reads, automatic compaction and restart completed. Check retained reasoning against the original stream at the summary boundary. A synthetic two-turn control recorded zero input and output when the total was absent. Supplying all three counts restored the exact input and output. |
| 1.151.1 | Both, one field removed at a time in temporary fixtures | Selection and two turns succeeded without either selection flag. A saved limit survived omission of either configuration field. Omitting the conversation hint lost ordinary reasoning replay. Suppressing display parts still allowed replay. |

### Qwen4-Max with Chat Completions

Use the full discovered window as well as a reduced window. Check the first
request after applying a summary, then restart twice and reopen the same chat.
Match reasoning only for replies that the host retains and that originally
contained reasoning. A correct answer alone does not establish replay.

- Copilot completed blocking compaction with the full window. In this case it
  replaced all earlier answers with the summary. Later replies retained their
  reasoning after both restarts.
- Local can start summarizing while the assistant answers a user request.
  Check the exact retained user turn, each subsequent reply and each tool result,
  including after a restart. The extension binds a completed summary to that
  history within the same workspace and session. Do not assume the same layout
  for a summary started in the middle of a tool sequence.
- Repeat near the input limit after reopening the chat. Compare a short excerpt
  with a large file. Check the actual tool result sent, not just the file size.
  Local can exceed the limit before a pending summary is ready. Copilot can
  exceed the limit in the summary request itself. Distinguish both from an
  output cutoff. Compare host estimates offline as described in [README](README.md#compare-input-estimates-across-a-restart).

#### Tool definition counts

Local on Stable 1.151.1 sends a tool definition to `provideTokenCount` as
individual strings and adds its own overhead. Only registered names, descriptions
and schema fragments qualify for the tool-specific estimate. The API does not
mark the source of a string, so an identical plain string can match. Other
text, including structured messages and tool results, uses the model's text
estimate. The Copilot harness did not invoke the callback automatically in
this check.

After a host update, first call `countTokens` explicitly to verify the probe.
Then check automatic calls in each harness. Compare a fresh request with a
copy that omits only `tools` and `tool_choice`. The difference in reported
input tokens includes the server's formatting overhead. Repeat with changed
tool descriptions in English and Chinese. Report the tool delta separately
from the estimate for the entire prompt. Recheck that the host reuses tool
objects until the registry changes.

#### Input in the status bar

Compare three numbers separately for each harness. Record the host's estimate
before sending, the extension's **Est.** tooltip and the final **API** tooltip.
Verify the last one against the service's input count and the advertised input
budget. Exclude output from the percentage. Check that a title, progress update
or compaction request cannot replace the main chat reading. When no usable input
is reported, the label should remain **Est.**.

Test Chinese conversations, documentation, mixed code, JSON and tool results
on the GenStudio Cloud Chat Completions route for `qwen4-max`. Include an English
control. Compare each against an empty sample with the same wrapper, then
exercise the same material in a new session across compaction and restart.
Record the window used, trigger and retained history. The extension's text
estimate does not set the host's compaction threshold.

## After upgrading VS Code

1. Record the host, bundled chat extension, platform, extension version and harness.
   Use isolated user data, extensions, storage and workspaces. Keep the credentials,
   original requests and provider measurements out of this repository.
2. Run `npm test`, `npm run test:replay`, `npm run validate:stable-gray` and
   `npm run build`. The build checks both VSIX manifests and the packaged JavaScript.
   These checks detect known dependencies. They cannot predict Marketplace acceptance.
3. Follow the [host and live checks](README.md). Test the declared minimum and
   current Stable. Record any direct provider fallback. Test both real harnesses
   separately with the packaged extension and a throwaway workspace.
4. Compare the first request, a large tool result, the first request after
   compaction and the first after restart. Record the effective input limit,
   host estimate when available, actual input, cached input and verified replay
   of surviving turns. Check that a summary retains task constraints. Label any
   reduced context window or altered host fields explicitly.
