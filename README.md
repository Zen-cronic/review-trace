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
- **Claude Code** runs `claude -p --output-format stream-json --verbose` in the target folder, with the prompt on stdin. It is read-only: only `Read`, `Grep`, `Glob` and read-only shell commands (`git log`, `git diff`, `git show`, `git status`, `git grep` and similar, `ls`, `cat`, `grep`, `head`, `tail`, `wc`) are allowed; edit, write, web and subagent tools are denied, anything else that would ask for permission is refused, no MCP servers are loaded, and your user and project settings, hooks, skills and CLAUDE.md are not loaded (`--safe-mode`, `--setting-sources local`). Each model response becomes a `gen_ai.chat` span with its own token usage (cache reads and writes included), and each tool call becomes an `execute_tool <Tool>` span with its arguments and result, marked as an error when the tool failed. The dollar cost Claude Code reports goes on the agent span as `review.cost_usd` and into `summary.json` as each pass's `cost_usd`. Pass 2 resumes the same Claude session with `--resume`.

Every span carries `review.arm`, `review.run`, `review.engine` and `gen_ai.conversation.id` (one id for the whole run, both passes), so Sentry's conversation view counts each run's calls and tokens.

## What goes to Sentry

Prompts, reports, tool arguments and tool results are sent as span attributes, clipped to a few thousand characters. Before they leave, they are redacted:

- your home folder path becomes `~` and your OS username becomes `<user>`;
- email addresses become `<email>`;
- key and token shapes (`sk-...`, `ghp_...`, `AKIA...`, `xox?-...`, PEM private keys) and the value of any `NAME=value` line whose name contains TOKEN, KEY, SECRET, PASSWORD or DSN become `<redacted>`;
- each line of `~/.config/agent-harness/private-terms.txt`, if that file exists, becomes `<private>` wherever it appears (case-insensitive; blank lines and `#` comments are skipped).

The local report and event files are written unredacted. Redaction catches common shapes, not everything, so still don't point the reviewer at code you can't send to Sentry.

## What I found

On one change with a known bug, the sibling fix first looked like it worked: the plain reviewer missed the bug 3 of 3 times and the one-prompt fix caught it 3 of 3. A few hours later the plain reviewer caught it every time with the identical command. Run side by side (plain, one-prompt and two-pass started together, three rounds, scored blind), all three caught it 3 of 3. The fixes only added findings: 14 to 15 P1s for one-prompt and 23 to 26 for two-pass, against 10 to 12 for plain, and the two-pass version used about 4.1M tokens a run against 1.2M. A Sentry metric monitor on `max(gen_ai.usage.total_tokens)` flags any single agent pass over 2M tokens, which only the second pass crosses.

The lesson: run the baseline at the same time as every fix.

## Known limits

- `review.serious_findings` counts `severity: P0`/`P1` lines and headings that start with the severity (`### P1 — title`), once per finding. A finding marked some other way (a table, or the severity in the middle of a heading) is not counted.
- The Claude allow-list matches command prefixes, so an allowed command run with a writing flag (`git diff --output=file`) would still run. Read-only shell commands with built-in write or exec options (`sed`, `rg`) are left off the list for that reason. `Read` is allowed for any path the CLI can open, and a `.claude/settings.local.json` inside the target folder would still load.
- Claude Code's `total_cost_usd` is its own estimate at list prices, per pass.
- Token figures are Codex `turn.completed` totals: every request's full input, cache included. Codex's own "tokens used" line is a different, much smaller measure.
- Codex reports usage per turn, not per request, so usage sits on the pass's last `gen_ai.chat` span.
