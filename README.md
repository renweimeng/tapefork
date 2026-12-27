# tapefork

Record a multi-turn agent run once. Replay it in CI with **zero model requests**, or fork at step N to see which tool call changes first.

[简体中文](README.zh-CN.md) · [Protocols and matching](docs/METHODOLOGY.md) · [MIT](LICENSE)

## Try a real fork

With Node.js 22.16+ in the repo root, run

```sh
node bin/tapefork.js demo
```

Open **tapefork-demo.html** and select **Step 02**. The original agent looked up a package version. The fork asked for a license instead. Both runs replay offline using two Qwen3-4B recordings and snapshots of public npm manifests. No install or API key needed.

![Step 1 replays in 2.9 ms. At step 2, package_version becomes package_license and the package name changes.](docs/preview-dashboard.png)

**Tool diff** shows the first changed argument, `$.arguments.pkg`. Switch to **Request** to see where the inputs diverged, or **Usage** to compare tokens and timing.

## What gets replayed?

A step is one model request. In this run the first request stayed the same, so the fork reused its 313 tokens and made two new requests. The table shows total command time. The chart adds up just the individual steps.

| Qwen3-4B Q4 on a local CPU | Model requests | New input + output tokens | Command time |
|---|---:|---:|---:|
| Record three steps | 3 | 922 | 75.35 s |
| Replay with the model stopped | 0 | 0 | 326 ms |
| Fork at step 2 | 2 | 589 | 55.96 s |
| Replay the fork | 0 | 0 | 357 ms |

These are [single-run measurements](docs/METHODOLOGY.md) with model startup excluded. **Tools still run during replay.** Use read-only tools or isolate anything that writes files or contacts another service.

## Record your own agent

tapefork starts a local proxy and sets `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` for the command after `--`. It supports OpenAI Chat Completions, Responses and Anthropic Messages over JSON or SSE.

Point `UPSTREAM` at the API origin without `/v1`. In this example the revised agent makes its first change at step 2.

```sh
export UPSTREAM=http://127.0.0.1:8080
node bin/tapefork.js record base.tape.json --upstream "$UPSTREAM" -- node agent.js
node bin/tapefork.js replay base.tape.json -- node agent.js
node bin/tapefork.js fork base.tape.json --from-step 2 --out new.tape.json --upstream "$UPSTREAM" -- node revised-agent.js
node bin/tapefork.js diff base.tape.json new.tape.json --html review.html
```

- **Forking** requires the same requests before the split. If you changed the initial system prompt, start at step 1. Send explicit history for each request.
- **CI** can run `replay` to catch drift or `diff --check` to compare two recordings. Exit code 3 signals a mismatch. Add `--json` for a machine-readable result.
- **Sharing** works through **Share card** or `diff BASE BRANCH --redact --html share.html`. Keep the tapes private. They contain prompts, model replies and tool results.

![A share card with step counts and token totals, without tool arguments](docs/preview-share-card.png)

For the SDK and cross-language tests, install Python 3.10+ as `python3` and run `npm ci --ignore-scripts && npm test`.
