# Usage

```sh
npm run review -- --arm plain --run plain-1 \
  --target /path/to/checkout --brief /path/to/review-prompt.txt --out runs/plain-1
```

## Options

| Option | Required | What it sets |
|---|---|---|
| `--arm` | Yes | `plain`, `oneprompt` or `sibling`. Any other value runs one pass under that label. |
| `--run` | Yes | A name for this run, shown in Sentry. |
| `--target` | Yes | The folder to review. |
| `--brief` | Yes | The file that holds your review prompt. |
| `--out` | Yes | The folder for reports and logs. It is created if missing. |
| `--spec` | No | The spec your prompt points at. Its file name and a short fingerprint go on every span as `review.spec` and `review.spec_sha`, so you can see in Sentry when two runs read different specs. Its text is not sent this way. |
| `--engine` | No | `codex` (default), `claude` or `opencode`. OpenCode runs one pass only, so it refuses `--arm sibling`. |
| `--passes` | No | With `--arm sibling`: how many passes in all, 2 (default) to 9. Each one repeats the same search in the same session. |
| `--model` | No | Default `gpt-6.3-astra` for Codex, `claude-opus-5-5` for Claude Code, `opencode/deepseek-v4.1-flash-free` for OpenCode. |
| `--effort` | No | Codex reasoning effort, default `high`. Claude Code and OpenCode ignore it. |
| `--read-dir` | No | An extra folder Claude Code may read, such as a spec folder. Repeatable. |
| `--read-file` | No | One extra file Claude Code may read. Repeatable. |

`--read-dir` and `--read-file` paths must exist. Codex and OpenCode ignore them and can already read other folders.

## Environment variables

Set these in `.env`, which git ignores.

| Variable | What it sets |
|---|---|
| `SENTRY_DSN` | Your Sentry project's DSN. Unset, the review runs and nothing goes to Sentry. There is no warning. |
| `SENTRY_ENVIRONMENT` | The Sentry environment, default `development`. |
| `SENTRY_DEBUG` | Set to `1` to print the Sentry SDK's logs. |
| `CODEX_BIN` | The path to `codex`, if it is not on your PATH. |
| `CLAUDE_BIN` | The path to `claude`, if it is not on your PATH. |
| `OPENCODE_BIN` | The path to `opencode`, or to your own script that runs it in a sandbox. |

## The review prompt

Ask for one severity line per finding. A short prompt to start from:

```text
Review the last commit in this repository (git show HEAD) and the code it touches.
Report only defects you can show. Do not report style.

For each finding write:
- severity: P0 | P1 | P2
  file: <path>:<line>
  what: <what is wrong, and an input or sequence of steps that shows it>

P0 means data loss, a security hole or a crash on the main path. P1 means a real bug
a user will hit. P2 means a likely defect on a less common path.
Put anything you could not show under a "Questions" heading.
```

P0 and P1 count as serious. The script counts a `severity: P0` or `severity: P1` line, or a heading that starts with the severity, such as `### P1 Missing check`. It skips anything under a Questions heading.

If it counts no serious findings, the two-pass version never starts its second pass.

For the one-prompt version, add the search request to your prompt and use the new file as `--brief`:

```sh
cat review-prompt.txt briefs/one-prompt-addon.txt > review-prompt-oneprompt.txt
```

## Output

The `--out` folder gets:

- `pass1.md`: the report, plus `pass2.md` and so on for each later pass.
- `pass1.jsonl`: the event log, plus `pass2.jsonl`.
- `summary.json`: the engine, trace id, tokens, serious findings and any error.

A good run ends with `done plain plain-1 trace <trace id>`. Search for that id in Sentry. A failed run ends with `failed` and a non-zero exit code, and a failed first pass never starts a second.

Use one `--out` folder per run at a time. A second run on the same folder stops before it starts a review. If a run was killed and the next one names a leftover `review.lock` or `review.lock.guard`, check that no run is active, then delete that file.

Ctrl-C stops the agent and marks the run as interrupted in Sentry and in `summary.json`.

## Reading the numbers

- **Tokens** include cached input. Codex's own "tokens used" line is a different, smaller figure.
- **Codex** reports tokens once per pass, so they sit on the pass's last model step. A resumed session reports its running total, and the script takes the earlier passes off, so each pass shows only its own tokens. **Claude Code** reports them for each response, and **OpenCode** for each model step. If OpenCode exits without its last count, `summary.json` says `"complete": false`.
- **Cost** in Sentry is an estimate from the model name and token counts. Claude Code also reports its own estimate, saved as `cost_usd`.

Last checked on macOS with Codex CLI 0.179.0, Claude Code 2.1.354 and OpenCode 2.5.1. Newer versions may change their flags or event formats.
