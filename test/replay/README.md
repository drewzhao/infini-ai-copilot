# Reasoning replay acceptance

Use Node 24 or newer and npm from the extension root. The host stub uses Node’s synchronous module hooks in a dedicated process. Run `npm ci` before a clean build.

| Lane                                                                | What is real                                                                         | What is simulated                                                                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `npm run test:replay`                                               | Compiled provider, encrypted disk storage, restarts of a Node process, HTTP and SSE  | Host, session hints, discovery, tool and replies                                                               |
| `npm run test:replay:stable`                                        | VS Code application, extension activation, provider, extension host process restarts | Caller, session hints, discovery and model replies. Some hosts require a test secret and direct provider calls |
| `npm run test:replay:genstudio -- --live`                           | Compiled provider, disk, Node process restarts, GenStudio replies                    | Host, session hints, model catalog and tool result                                                             |
| `node test/replay/gpt-session.mjs --live --model ID`                 | Compiled provider, encrypted disk storage, Node process restarts, GenStudio discovery and Responses | Host, settings, session hint and task. The read tool accesses a generated local file |
| `npm run test:replay:genstudio -- --live --observe --model kimi-k3` | Manual Agent session, GenStudio Provider for Copilot, GenStudio API, file reads       | Generated workspace and catalog. The operator confirms the harness and restarts                                |

Track host dependencies and version-specific observations in the [VS Code API compatibility record](VSCODE-API-COMPATIBILITY.md).

Use **Copilot** as the regression baseline. Keep any **Local** comparison in a separate report. Check the
`harness` field before comparing runs. The manual observer records the operator's selection. Provider workers
and cache benchmarks use `simulated-vscode-host` even with live traffic. Stable host tests use `none` because
they call the model directly. Reports without a recorded selection display `unknown`.

The protocol verifier derives expected history from each original response stream, independently of extension telemetry. It compares the reasoning parts, signature, order, tool IDs, names, arguments and result pairing on subsequent requests. Totals count the reasoning resubmitted on each restart. An already counted part may appear again. Empty turns must remain empty. A failed request, missing history or unexpected injection fails its session. A model needs at least one ordinary and one tool sample with reasoning across the sessions in the report. Messages also needs a signature sample. A missing sample fails coverage even if every observed part matched.

## Compare input estimates across a restart

The stable provider API exposes token limits but no pre-send host estimate. Use this offline check
when an isolated harness test supplies the estimate independently. Compare the last main request
before a verified process restart with the first main request after reopening the same session.
Use short, equivalent prompts. Keep tools and history consistent and exclude summaries and titles.

Run `node test/replay/restart-estimates.mjs < counts.json` with sanitized counts only. Keep each
harness's results separate. For each request, `apiInput` is the service's actual input token count,
including cache reads once. Use the Copilot pre-send estimate for `hostEstimate`. On Local 1.151.1,
record the rendered message tokens and tool definition tokens at the post-render compaction check.
Local uses `max(render + tools, lastInput)`. Use the latest prompt count actually restored by the host
for `lastInput`. Local can skip a turn if it lacks a nonzero input or output count, so copying the last
API response blindly can give the wrong floor. Set `lastInput` to `null` only if the host has no floor.
Omit any pair missing a measurement. The examples use synthetic counts.

```json
[
  {
    "harness": "Copilot",
    "before": { "hostEstimate": 99, "apiInput": 100 },
    "resumed": { "hostEstimate": 90, "apiInput": 120 }
  },
  {
    "harness": "Local",
    "before": { "render": 80, "tools": 20, "lastInput": null, "apiInput": 100 },
    "resumed": { "render": 100, "tools": 20, "lastInput": 100, "apiInput": 110 }
  }
]
```

An optional `followUp` uses the same fields as `resumed`. Positive errors indicate overestimation.
`changePercentagePoints` subtracts the pre-restart percentage error from the resumed error.
A large error with little change may already have been present before the restart.

## Gemini signature recovery

After compiling, run `node test/replay/gemini-buffer-benchmark.mjs` for a deterministic simulation
of 0, 1 and 2 second hold times. It measures delay to first visible text on successful replies and
injects missing signatures with identical or divergent text on retry. It assumes exact-prefix matching
is enabled. In default safe mode only replies still fully buffered can be retried. These are synthetic
timings, not live recovery rates. `gemini-recovery.test.mjs` verifies the provider retry budget, per-attempt
usage, handoff failures, cancellation and the signed history sent on the following request.

## Cross-window replay

The Node session runners for Chat Completions, Messages, Responses and Gemini alternate between two simulated serving windows on each provider restart. The first window handles the original request, the second resumes the conversation, and the first resumes it again. Use at least two restarts to exercise both transitions.

Each window has its own workspace storage directory. Both use the same temporary global storage, credential and encryption key. The fixture files stay in place. The caller supplies the visible transcript, a conversation UUID and the thinking hint. The verifier checks that earlier reasoning and tool calls survive both transitions and that the session identifier stays stable. A manual run is still needed to observe how VS Code assigns real requests to windows.

## Offline and Stable host checks

```sh
npm run test:replay:integration
npm run test:replay:stable -- --version installed --report host.json
npm run test:replay:stable -- --version minimum
npm run test:replay:stable -- --version 1.151.0
npm run test:replay:stable -- --version latest
npm run test:replay:stable -- --version insiders
```

The Stable lane opens headed windows in an isolated profile and checks for a different extension host process after each restart. On macOS, installed mode checks the standard app location. Elsewhere, supply the actual desktop executable with `--executable PATH`. Other version selections can download builds via `@vscode/test-electron`. Run the declared minimum, the last qualified Stable version and latest Stable before release. Use Insiders as an early warning. Mark unavailable versions as pending.

The test first calls `vscode.lm.selectChatModels`. If the registry is unavailable in extension test mode, it calls the compiled provider directly in the running host. VS Code can force in-memory secret storage during extension tests, so the fallback uses a separate encrypted directory and a transient secret across launches. Check the report’s `paths` and `storage` fields. A `provider-fallback` result leaves the model picker and VS Code credential persistence unverified. Pass `--require-registry` to reject fallback. Confirm normal storage and actual Copilot behavior in a manual run.

## GenStudio checks

| Protocol | Provider worker, Stable host and `--observe` | Provider worker only, with GenStudio Cloud defaults |
| --- | --- | --- |
| Chat Completions | `kimi-k3`, `kimi-k3.1-pro`, `deepseek-v4.1-flash-1214` | `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`, `deepseek-v4-pro`, `mimo-v2.6-pro`, `qwen4-max` |
| Messages | `glm-5.3`, `glm-5.4` | `deepseek-v4.1-flash-1017` |

The provider worker redirects cloud discovery and inference requests to the loopback verifier. The Stable host and `--observe` use a private endpoint and skip the cloud-only profiles. The [Responses runner](#responses) tests an explicit user route separately.

Supply `GENSTUDIO_API_KEY` securely to the test process only. Without `--live` the command prints the planned request count. Adding it sends billable requests to the GenStudio Chat Completions and Messages endpoints on `cloud.infini-ai.com`. The listener accepts only requests bearing a temporary credential on loopback. The operator and host never need the actual key in a VS Code file.

```sh
npm run test:replay:genstudio
npm run test:replay:genstudio -- --live --sessions 3 --restarts 3 --report live.json
npm run test:replay:report -- host.json live.json
```

Filter with `--model ID` or raise `--restarts` to 5 or 10. Report paths must be new. Keep reports outside the repository. The runner stores counts only and processes the response stream in memory before returning it, so this lane cannot measure production latency. Use `npm run test:replay:cache -- --help` for the separate cache experiment.

## Responses

The manual-override test uses the fictional model `example-reasoner`. The simulated host sets `genstudio.modelRoutes` to select Responses and `genstudio.toolCallingModels` to enable tools for that exact ID. The worker sends discovery and Responses requests to an authenticated loopback relay. The relay generates all replies locally. This test requires no credentials and makes no claims about live model support.

```sh
npm run compile
node --test test/replay/gpt-wire.test.mjs
node test/replay/gpt-session.mjs --dry-run
```

The offline suite also tests cloud model defaults with synthetic discovery and no user overrides. It checks that an unknown model cannot pass by inheriting manual settings.

For an optional live check, set `MODEL_ID` to an exact model ID you can use with Responses and tools. There is no default live model. Supply `GENSTUDIO_API_KEY` securely to the parent process. By default, the runner applies the same user overrides as the manual test and requires a tool call. Add `--defaults` to omit both overrides and use automatic tool choice. A complete run makes four model-list requests and seven billable Responses requests to `cloud.infini-ai.com`. Use a new report path outside the repository.

```sh
node test/replay/gpt-session.mjs --live --model "$MODEL_ID" --report ../responses-live.json
npm run test:replay:report -- ../responses-live.json
```

The [wire verifier](fixtures/responses/README.md) checks the full ordered input, including the tool result and each encrypted reasoning item, through three provider process restarts. It also checks a fresh conversation for leaked history. This measures what the extension sends with a synthetic caller. VS Code UI behavior and whether the upstream model used the encrypted history require separate evidence.

## Native Gemini

Run these checks with the compiled provider and a synthetic editor host. The mock uses a fictional model and makes no network requests.

```sh
npm run compile
node --test test/replay/gemini-wire.test.mjs
node test/replay/gemini-session.mjs --mock
node test/replay/gemini-session.mjs --dry-run
```

To check the cloud defaults, set `MODEL_ID` to one exact Gemini model ID available to your account. Supply `GENSTUDIO_API_KEY` securely to the parent process. Choose a new report path outside the repository. Each live run sends three discovery requests and six billable native Gemini requests to `cloud.infini-ai.com`. A turn can send one extra POST if the service explicitly rejects an empty signed text part with HTTP 400. It leaves the local editor configuration unchanged.

```sh
node test/replay/gemini-session.mjs --live --model "$MODEL_ID" --report ../gemini-live.json
```

The provider reads generated markers through one tool call and a pair of parallel calls. It restarts before receiving the parallel results in reverse order, then restarts again before a follow-up question. The verifier checks each request against the original stream, including signed parts, function names, arguments, native IDs when present, and result order. Only visible history and the temporary encrypted store survive a restart.

On a retry, the verifier permits only the removal of empty signed text from ordinary replies that have visible text. The original request must contain all signatures. The report lists both attempts and available trace IDs. `omittedSignatures` counts the signatures removed on retry. Only signatures in the accepted request count toward `signatures`.

The JSON report includes per-turn counts and provider token totals. For a failed live run, use `failedStep` and `requests` to find the HTTP status and available trace ID. Reports omit request bodies, response text, tool arguments and signatures. `repeatedPrefix` excludes the first request. Its `covered` count includes only requests with explicit cache counters. A missing counter leaves cache reuse unknown. A successful run verifies replay at the API boundary. It cannot establish how the model used a signature or how the VS Code user interface behaves.

## Verify a real Agent session

Run once for each Chat Completions or Messages model above. Use a dedicated test account and a clean OS profile without personal instructions, skills, or MCP servers. Copilot can include local context in tagged requests. Use a second terminal without the GenStudio key to launch the editor.

```sh
npm run test:replay:genstudio -- --observe --model kimi-k3 --live --report agent.json
```

1. Leave the observer running. Copy the printed launch command into the second terminal. Open only the generated test folder. Do not reuse an existing editor session.
2. In the isolated Chat view, start a new chat and select **Copilot** under **Session Target**. Choose **Agent** and the requested model in **ReplayTest**. When the observer asks, enter the actual Session Target (`Copilot` or `Local`). Keep it unchanged through restarts and the final new chat. If the target or model is unavailable, type `stop` and record the host version and account restrictions. Never paste the real API key into this profile.
3. Copy each complete tagged prompt, including its unique test identifier. Wait for the response to finish, then press Enter in the observer. Approve reads of the generated marker files only. The observer checks two ordinary replies, four file reads and marker recall.
4. When prompted, fully quit the isolated application. Relaunch with the same command and reopen the same conversation. The first resumed request must include the eligible history. The next file read adds a fifth marker.
5. After the final restart, start a new conversation and send the last prompt. The request must have no previous assistant history. Quit the isolated window before confirming cleanup. Type `stop` instead of Enter at a prompt to abort.
6. Record VS Code version, target model and extension build with the report. The observer treats tool-bearing requests as main Agent calls, counts other requests separately, and rejects traffic missing the per-step identifier. It cannot confirm a process restart on its own. Validate process changes separately before claiming real restart coverage.

A canceled verification or a host that cannot select the model is incomplete. Never count synthetic successes as real Agent outcomes. The checks establish what reached the endpoint and whether markers were recalled. They cannot determine whether the upstream model used the supplied reasoning.
