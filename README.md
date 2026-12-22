# sibling-review

A code-review agent built on the Codex CLI, with every run traced in Sentry. I built it to test one prompt fix: after each serious finding, the reviewer searches the rest of the change for the same weakness ("siblings"). The traces show what each version of the reviewer did, how long it took and how many tokens it used.

## What it does

`review.mjs` runs Codex (`codex exec`, read-only sandbox) on a checkout with a review prompt you supply, and mirrors Codex's `--json` event stream into Sentry spans:

```
review.run                         one run, tagged review.arm and review.run
└─ gen_ai.invoke_agent reviewer    pass 1: the review
   ├─ gen_ai.chat                  model time between commands (token usage on the last one)
   ├─ gen_ai.execute_tool shell    each command Codex ran, with its output
   └─ ...
└─ gen_ai.invoke_agent sibling_search   pass 2, sibling arm only
   └─ ...                               resumes the same Codex session
```

Three versions ("arms"):

| Arm | What runs |
|---|---|
| `plain` | Pass 1 only, with your review prompt. |
| `oneprompt` | Pass 1 only. Use a prompt with `briefs/one-prompt-addon.txt` appended, so the sibling search happens inside the one review. |
| `sibling` | Pass 1 with your prompt, then, if it reported any P0 or P1, pass 2 resumes the same Codex session and runs the sibling search. |

Spans follow Sentry's AI agent conventions (`gen_ai.*`), so they show in Sentry's agent views. Each run also writes `pass1.md`, `pass1.jsonl` (and `pass2.*`) and `summary.json` to the output folder.

## Run it

Needs Node 22 or later, the Codex CLI signed in, and a Sentry project with tracing.

```sh
npm install
cp .env.example .env   # then set SENTRY_DSN
npm run review -- --arm plain --run P1 \
  --target /path/to/checkout --brief /path/to/review-prompt.txt --out runs/P1
```

Options:

- `--engine codex|claude` (default `codex`): which CLI does the review. See "Engines" below.
- `--model`: the model. Default `gpt-6.3-astra` for Codex and `claude-opus-5-5` for Claude Code.
- `--effort` (default `high`): Codex reasoning effort. Claude Code ignores it.

Environment (all optional except `SENTRY_DSN`, see `.env.example`):

- `CODEX_BIN`: path to `codex` when it is not on your PATH.
- `CLAUDE_BIN`: path to `claude` when it is not on your PATH.
- `SENTRY_ENVIRONMENT`: the Sentry environment for the run (default `development`), so test runs can be kept apart.
- `SENTRY_DEBUG=1`: print the SDK's logs.

## Engines

Both engines run the same arms, prompts and report files (`pass1.md`, `pass1.jsonl`, `pass2.*`, `summary.json`) and produce the same span tree. `summary.json` names the engine.

- **Codex** runs `codex exec --json` in a read-only sandbox. Codex reports usage per turn, so the tokens sit on the pass's last `gen_ai.chat` span.
- **Claude Code** runs `claude -p --output-format stream-json --verbose` in the target folder, with the prompt on stdin. It is read-only in two layers. First, Claude Code's own OS sandbox wraps every shell command, passed on the command line with `--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false,"excludedCommands":[],"filesystem":{"denyWrite":["/"]},"network":{"allowedDomains":[]}}}'`: no shell command may write anywhere on disk, none may retry outside the sandbox, and Claude Code refuses to start if the sandbox can't. Second, only `Read`, `Grep`, `Glob` and read-only shell commands (`git log`, `git diff`, `git show`, `git status`, `git grep` and similar, `ls`, `cat`, `grep`, `head`, `tail`, `wc`) are allowed; edit, write, web and subagent tools are denied, anything else that would ask for permission is refused, no MCP servers are loaded, and your user and project settings, hooks, skills and CLAUDE.md are not loaded (`--safe-mode`, `--setting-sources local`). Each model response becomes a `gen_ai.chat` span with its own token usage (cache reads and writes included) that ends when the response is complete, and each tool call becomes an `execute_tool <Tool>` span with its arguments and result, marked as an error when the tool failed. Claude Code's stream repeats an early, partial output count per response, so the `result` event's totals win. Each category (input, cache read, cache write, output) is matched to them in both directions: a shortfall goes on the pass's last chat span, an excess comes off the chat spans from the last one back (never below zero), and the chat spans add up to the CLI's own totals. The dollar cost Claude Code reports goes on the agent span as `review.cost_usd` and into `summary.json` as each pass's `cost_usd`. Pass 2 resumes the same Claude session with `--resume`; the run keeps pass 1's conversation id, and pass 2's own session id goes on its agent span as `review.pass2_session_id`.

A pass only counts when it ends well: the CLI starts, exits 0 and, for Codex, writes a report during this run (an old `pass1.md` or `pass2.md` is removed before each Codex pass), or, for Claude Code, ends with a `result` event whose `is_error` is `false` (missing or `null` fails). A relative `--out` is turned into one absolute folder, so Codex, which runs in the target folder, writes its report where the runner reads it. Otherwise the run exits non-zero, the pass's agent span is marked as an error, `summary.json` has an `error` for that pass, the event log is kept, and pass 2 does not run.

Every span carries `review.arm`, `review.run`, `review.engine` and `gen_ai.conversation.id` (one id for the whole run, both passes), so Sentry's conversation view counts each run's calls and tokens.

## What goes to Sentry

Prompts, reports, tool arguments and tool results are sent as span attributes. Each text is redacted whole and only then clipped to a few thousand characters, so a clip can't cut a secret's end marker off. Tool arguments are redacted value by value before they are turned into JSON, then again as JSON, so JSON escaping can't hide a quoted value. Key and token shapes are removed first, then private terms, your home folder, username and emails, so a private term can never break a secret match. Redaction time grows roughly linearly with the length of the text. The run label, model name and other values you pass that end up on spans are redacted too:

- your home folder path becomes `~` and your OS username becomes `<user>`;
- email addresses become `<email>`;
- key and token shapes (`sk-...`, `ghp_...`, `AKIA...`, `xox?-...`, PEM private keys) and the value of any `NAME=value` line whose name contains TOKEN, KEY, SECRET, PASSWORD or DSN become `<redacted>`;
- each line of `~/.config/agent-harness/private-terms.txt`, if that file exists, becomes `<private>` wherever it appears (case-insensitive; blank lines and `#` comments are skipped). Only a missing file means no terms. Any other error looking it up or reading it (for example a folder on its path that can't be entered) stops the run before Sentry starts or any reviewer runs, and nothing is sent.

The local report and event files are written unredacted. Redaction catches common shapes, not everything, so still don't point the reviewer at code you can't send to Sentry.

## What I found

On one change with a known bug, the sibling fix first looked like it worked: the plain reviewer missed the bug 3 of 3 times and the one-prompt fix caught it 3 of 3. A few hours later the plain reviewer caught it every time with the identical command. Run side by side (plain, one-prompt and two-pass started together, three rounds, scored blind), all three caught it 3 of 3. The fixes only added findings: 14 to 15 P1s for one-prompt and 23 to 26 for two-pass, against 10 to 12 for plain, and the two-pass version used about 4.1M tokens a run against 1.2M. A Sentry metric monitor on `max(gen_ai.usage.total_tokens)` flags any single agent pass over 2M tokens, which only the second pass crosses.

The lesson: run the baseline at the same time as every fix.

## Known limits

- `review.serious_findings` counts finding markers only: a line that starts (after an optional list marker and emphasis) with `severity: P0`/`P1`, or a heading that starts with the severity (`### P1 — title`), once per finding. A deeper heading inside a finding (`#### Details`) stays part of it. Severity words in prose and anything under a Questions heading don't count, at any heading depth: a `#### Questions` inside a finding skips everything up to the next heading of the same or a shallower depth, and the finding around it still counts once. A finding marked some other way (a table, or the severity in the middle of a heading or sentence) is not counted.
- Claude read-only, what is enforced and what isn't. Checked on Claude Code 2.1.354 (macOS) with live Haiku probes in a throwaway git repo that asked the reviewer to run `git diff --output=<file outside>`, `touch probe.txt`, `git log -1 --output=<file outside>` and `cat a.txt > <file outside>`:
  - With the reviewer's own flags, all four failed and no file appeared. The two git commands passed the allow-list and were stopped by the sandbox (`fatal: could not open '...' for writing: Operation not permitted`); `touch` and the redirect were refused by the permission check.
  - With every shell command allowed (`--allowedTools Read,Grep,Glob,Bash`), all four were stopped by the sandbox (`Operation not permitted`), and `git diff` still read the change. So the prefix allow-list is no longer what keeps the reviewer read-only.
  - With a hostile `.claude/settings.local.json` in the target (sandbox off, commands excluded, `/private/tmp` writable, all Bash allowed, `bypassPermissions`), the permission check let `touch` and the redirect through, but the sandbox still stopped all four writes. A target's local settings can widen the permission rules; they did not turn the sandbox off.
  - Not enforced: reads. Shell commands and the `Read`, `Grep` and `Glob` tools can read any file your user can, apart from the credential folders the sandbox hides by default (SSH, AWS, Google Cloud, GnuPG). The settings allow shell commands no network hosts; that part was not probed.
  - Not covered by the sandbox: Claude Code's own process. It writes its session transcript under `~/.claude` (pass 2's `--resume` needs it) and created an empty `.claude/.cc-writes` folder in the target during the probes.
  - Because the whole disk is denied, the shell can't write its working-folder tracking file, so each shell result ends with a line like `zsh:1: operation not permitted: /tmp/claude-<uid>/cwd-<id>`. The command's own output is complete, but some commands then report `Exit code 1` (in a smoke run, `git show HEAD` did; `git diff` did not), so the model sees an error and that tool span is marked as one. Shell tool error rates from Claude runs are inflated by this.
  - The sandbox needs macOS, Linux or WSL2 (`bubblewrap` and `socat` on Linux). Where it can't start, Claude Code exits instead of running commands unsandboxed (`failIfUnavailable`; from Claude Code's docs, not probed).
- Claude Code's `total_cost_usd` is its own estimate at list prices, per pass.
- Token figures are Codex `turn.completed` totals: every request's full input, cache included. Codex's own "tokens used" line is a different, much smaller measure.
- Codex reports usage per turn, not per request, so usage sits on the pass's last `gen_ai.chat` span.
