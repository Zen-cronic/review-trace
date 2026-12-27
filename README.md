# review-trace

A code-review agent that runs on either the Codex CLI or Claude Code, with every run traced in Sentry. I built it to test one prompt fix: after each serious finding, the reviewer searches the rest of the change for the same weakness ("siblings"). The traces show what each version of the reviewer did, how long it took and how many tokens it used.

## What it does

`review.mjs` runs Codex (`codex exec`, read-only sandbox) on a checkout with a review prompt you supply, and mirrors Codex's `--json` event stream into Sentry spans (Claude Code works the same way, see "Engines"):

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
| `oneprompt` | The one-prompt fix. Pass 1 only. Use a prompt with `briefs/one-prompt-addon.txt` appended, so the sibling search happens inside the one review. |
| `sibling` | The two-pass version. Pass 1 with your prompt, then, if it reported any P0 or P1, pass 2 resumes the same Codex session and runs the sibling search. |

Any other `--arm` value runs pass 1 only, like `plain`, under the label you gave.

Spans follow Sentry's AI agent conventions (`gen_ai.*`), so they show in Sentry's agent views. In Sentry, runs carry the tool's earlier name, `sibling-review`, as the pipeline name and release, so older and newer runs stay grouped together. Each run also writes `pass1.md`, `pass1.jsonl` (and `pass2.*`) and `summary.json` to the output folder.

## Run it

Needs Node 22.12 or later (the Sentry SDK's minimum on the 22 line), the Codex CLI or Claude Code signed in (whichever engine you use), and a Sentry project with tracing. Checked with Codex CLI 0.179.0 and Claude Code 2.1.354 on macOS. The script passes flags and reads event formats that can change between CLI versions.

```sh
npm install
cp .env.example .env   # then set SENTRY_DSN
npm run review -- --arm plain --run plain-1 \
  --target /path/to/checkout --brief /path/to/review-prompt.txt --out runs/plain-1
```

A run that went well ends with `done plain plain-1 trace <trace id>`, and that trace id finds the run in Sentry. A run with a failed pass ends with `failed ...` and a non-zero exit code.

Required:

- `--arm plain|oneprompt|sibling`: which version runs (see the table above).
- `--run <label>`: a name for this run. It goes on every span as `review.run` and into the trace's name.
- `--target <path>`: the checkout to review. The reviewer starts in this folder.
- `--brief <path>`: the file that holds your review prompt (see "The review prompt" below).
- `--out <path>`: the folder for the reports, event logs and `summary.json`. It is created if it is missing.

Options:

- `--engine codex|claude|opencode` (default `codex`): which CLI does the review. See "Engines" below. OpenCode runs one pass only, so not with `--arm sibling`.
- `--model`: the model. Default `gpt-6.3-astra` for Codex and `claude-opus-5-5` for Claude Code.
- `--effort` (default `high`): Codex reasoning effort. Claude Code ignores it.
- `--read-dir <path>` (repeatable): an extra folder the Claude reviewer may read but not write, such as a spec folder. It must be an existing folder. Codex ignores it.
- `--read-file <path>` (repeatable): one extra file the Claude reviewer may read but not write, such as a spec, without opening its folder. It must be an existing file. Codex ignores it.

Environment (see `.env.example`). Only `SENTRY_DSN` is needed. The script does not check it: with it unset, a run does the whole review and sends nothing to Sentry.

- `SENTRY_DSN`: the DSN of your Sentry project. Keep it in `.env`, which git ignores.
- `CODEX_BIN`: path to `codex` when it is not on your PATH.
- `CLAUDE_BIN`: path to `claude` when it is not on your PATH.
- `OPENCODE_BIN`: path to `opencode`, or to a wrapper script that runs it in a sandbox. OpenCode has no read-only sandbox of its own, and this script does not add one.
- `SENTRY_ENVIRONMENT`: the Sentry environment for the run (default `development`), so test runs can be kept apart.
- `SENTRY_DEBUG=1`: print the SDK's logs.

### The review prompt

No review prompt ships with the repo; `briefs/` holds only the one-prompt add-on. Your prompt has to ask for findings in a form the script can count: one `severity: P0`, `severity: P1` or `severity: P2` line per finding, or a heading that starts with the severity (`### P1 ...`). If it doesn't, the script counts 0 serious findings, so the `sibling` arm never starts pass 2 and quietly behaves like `plain`. A short prompt to start from:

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

For the `oneprompt` arm, append the add-on to the same prompt: `cat review-prompt.txt briefs/one-prompt-addon.txt > review-prompt-oneprompt.txt`.

## Engines

Both engines run the same arms, prompts and report files (`pass1.md`, `pass1.jsonl`, `pass2.*`, `summary.json`) and produce the same span tree. `summary.json` names the engine.

- **Codex** runs `codex exec --json` in a read-only sandbox. Codex reports usage per turn, so the tokens sit on the pass's last `gen_ai.chat` span.
- **Claude Code** runs `claude -p --output-format stream-json --verbose` in the target folder, with the prompt on stdin. It is read-only in two layers. First, Claude Code's own OS sandbox wraps every shell command, passed on the command line with `--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false,"excludedCommands":[],"filesystem":{"denyWrite":[...]},"network":{"allowedDomains":[]}}}'`. The `denyWrite` list holds the target folder and your home folder (both as resolved absolute paths, symlinks followed), `/Users`, `/Volumes`, `/System`, `/Library`, `/Applications`, `/usr`, `/bin`, `/sbin`, `/etc`, `/opt`, `/private/etc` and `/private/var/db`. Temp folders stay writable (see Known limits). No shell command may retry outside the sandbox, and Claude Code refuses to start if the sandbox can't. Pass 2 gets the same list. Second, only `Read`, `Grep` and `Glob` inside the target folder, each `--read-dir` folder and each `--read-file` (`Read` only), all as resolved absolute paths, and read-only shell commands (`git log`, `git diff`, `git show`, `git status`, `git grep` and similar, `ls`, `cat`, `grep`, `head`, `tail`, `wc`) are allowed; edit, write, web and subagent tools are denied, anything else that would ask for permission is refused, no MCP servers are loaded, and your user and project settings, hooks, skills and CLAUDE.md are not loaded (`--safe-mode`, `--setting-sources local`). Each model response becomes a `gen_ai.chat` span with its own token usage (cache reads and writes included) that ends when the response is complete, and each tool call becomes an `execute_tool <Tool>` span with its arguments and result, marked as an error when the tool failed. Claude Code's stream repeats an early, partial output count per response, so the `result` event's totals win. Each category (input, cache read, cache write, output) is matched to them in both directions: a shortfall goes on the pass's last chat span, an excess comes off the chat spans from the last one back (never below zero), and the chat spans add up to the CLI's own totals. The dollar cost Claude Code reports goes on the agent span as `review.cost_usd` and into `summary.json` as each pass's `cost_usd`. Pass 2 resumes the same Claude session with `--resume`; the run keeps pass 1's conversation id, and pass 2's own session id goes on its agent span as `review.pass2_session_id`.

A pass only counts when it ends well: the CLI starts, exits 0 and, for Codex, writes a report during this run (an old `pass1.md` or `pass2.md` is removed before each Codex pass), or, for Claude Code, ends with a `result` event whose `is_error` is `false` (missing or `null` fails). A Codex report must also be no older than the whole second in which the pass that reads it started. A relative `--out` is turned into one absolute folder, so Codex, which runs in the target folder, writes its report where the runner reads it. A CLI that can't be started at all (a missing or non-executable file, an argument list that is too long, a NUL in the prompt) and an event log that can't be opened or written also fail the pass. In each of these cases the run exits non-zero, the pass's agent span is marked as an error, `summary.json` has an `error` for that pass, the event log is kept as far as it was written, and pass 2 does not run. While the disk is slower than the reviewer, the reviewer's output is paused, so the event log never piles up in memory.

One run at a time per `--out` folder: a run creates `review.lock` in that folder with an exclusive create and removes it when it exits. A second run on the same folder stops with a non-zero exit before Sentry starts or any reviewer runs, and sends nothing. The lock holds the pid of the run that made it. A run that finds a lock whose pid is no longer running (left by a run killed outright with `kill -9`) removes it, says so in one line on stderr and goes on; a lock that is empty, unreadable, larger than 64 bytes or not a regular file counts as held. Removing a lock, stale or your own, happens under a short second lock (`review.lock.guard`), so two runs can never both get in. A `review.lock.guard` left next to a lock (only a run killed outright during a removal leaves one) makes later runs stop with exit 3; once no run is using the folder, remove it by hand. A run only ever removes the lock it created itself. On Ctrl-C, SIGTERM or SIGHUP the runner passes the signal on to the reviewer, sends it SIGKILL if it is still running 5 seconds later, keeps the lock until the reviewer has exited, then removes the lock and exits non-zero without starting another pass. The stopped run still reaches Sentry: its open spans end as errors with `review.interrupted` set to the signal, `summary.json` marks the pass that was running as interrupted, and the runner waits at most 2 seconds for Sentry before it exits.

Every span carries `review.arm`, `review.run`, `review.engine` and `gen_ai.conversation.id` (one id for the whole run, both passes), so Sentry's conversation view counts each run's calls and tokens.

## What goes to Sentry

Prompts, reports, tool arguments and tool results are sent as span attributes. Each text is redacted whole and only then clipped to a few thousand characters, so a clip can't cut a secret's end marker off. Tool arguments are redacted value by value before they are turned into JSON, so JSON escaping can't hide a quoted value and the result stays valid JSON. Key and token shapes, read paths, email addresses, private terms, your home folder and username are all looked for on the same text. Where matches overlap, the whole stretch becomes one marker, so no part of any of them is left behind: `<redacted>` if a key or token shape is part of it, otherwise `<private>` if a private term is, otherwise the marker of the longest match (a term inside an email address gives `<email>`). A key, path or username that is only part of a longer word doesn't count, unless the rest of that word is hidden too. Each `NAME=value` check stays within its own line, so an empty `NAME=` line can't hide the line after it. Redaction time grows roughly linearly with the length of the text. The run label, model name and other values you pass that end up on spans are redacted too:

- your home folder path becomes `~` and your OS username becomes `<user>`;
- each `--read-file` path becomes `<read-file>` and each `--read-dir` path becomes `<read-dir>`, both as given and with symlinks resolved, wherever the path is (a path inside a read folder keeps the part after the folder);
- email addresses become `<email>` (an address that is itself a line of the private terms file becomes `<private>`, and so does a whole line that holds an address, such as `Alex <a@example.org>`);
- key and token shapes (`sk-...`, `ghp_...`, `AKIA...`, `xox?-...`, PEM private keys) and the value given to any name that contains TOKEN, KEY, SECRET, PASSWORD or DSN become `<redacted>`, whether it is passed as `NAME=value` (also inside another setting or a URL query), as `--name value`, as a quoted JSON or object member, or in an `Authorization` header (`Bearer`, `Basic` or `token`), while a digits-only count under a name that ends in "tokens", such as `max_tokens=4000`, stays;
- each line of `~/.config/agent-harness/private-terms.txt`, if that file exists, becomes `<private>` wherever it appears (case-insensitive; blank lines and `#` comments are skipped). Only a missing file means no terms. Any other error looking it up or reading it (for example a folder on its path that can't be entered) stops the run before Sentry starts or any reviewer runs, and nothing is sent.

The Sentry SDK also sends this machine's host name with every event, as `server_name`, and the redaction above does not touch it. Set `SENTRY_NAME` to send another name instead.

The local report and event files are written unredacted. Redaction catches common shapes, not everything, so still don't point the reviewer at code you can't send to Sentry.

## What I found

On one change with a known bug, the sibling fix first looked like it worked: the plain reviewer missed the bug 3 of 3 times and the one-prompt fix caught it 3 of 3. A few hours later the plain reviewer caught it every time with the identical command. Run side by side (plain, one-prompt and two-pass started together, three rounds, scored blind), all three caught it 3 of 3. The fixes only added findings: 14 to 15 serious findings (P0 and P1) for one-prompt and 23 to 26 for two-pass, against 10 to 12 for plain, and the two-pass version used about 4.1M tokens a run against 1.2M. A Sentry metric monitor on `max(gen_ai.usage.total_tokens)` flags any single agent pass over 2M tokens, which only the second pass crosses.

The lesson: run the baseline at the same time as every fix.

### Reading the numbers

- "Plain", "one-prompt" and "two-pass" are the `plain`, `oneprompt` and `sibling` arms. In Sentry the runs and spans carry the flag values, so the two-pass version shows as `sibling` and its second pass as `sibling_search`.
- Token figures are Codex turn totals (see Known limits for what a turn total counts). "About 4.1M against 1.2M" is the average over the three side-by-side rounds. Single runs ranged from 0.96M to 1.57M for plain and from 3.84M to 4.45M for two-pass.
- Dollar figures are Sentry's estimates, worked out from the model name and the token attributes on the spans. They are not a bill. In the same three rounds they came to $1.31 to $1.66 a run for plain, $1.59 to $1.64 for one-prompt and $4.24 to $4.61 for two-pass.
- Finding counts were read from the report files. On older traces `review.serious_findings` can show 0 for reports that used `### P1` headings, because the script first counted only `severity:` lines. It counts both now.

## Known limits

- `review.serious_findings` counts finding markers only: a line that starts (after an optional list marker and emphasis) with `severity: P0`/`P1`, or a heading that starts with the severity (`### P1 — title`), once per finding. A deeper heading inside a finding (`#### Details`) stays part of it. Severity words in prose and anything under a Questions heading don't count, at any heading depth: a `#### Questions` inside a finding skips everything up to the next heading of the same or a shallower depth, and the finding around it still counts once. The structured format counts the same way: a `questions:` key at any indent skips every line below it up to the next line at the key's own column or a shallower one (a `- ` list item at that column still belongs to it; for `- questions: []` the key's column is past the `- `, so the item's next key still counts), so `findings: []` with a question that reads `severity: P1` counts 0. A finding marked some other way (a table, or the severity in the middle of a heading or sentence) is not counted.
- Claude read-only, what is enforced and what isn't. Checked on Claude Code 2.1.354 (macOS) with live Haiku probes in a throwaway git repo.
  - Writable for the reviewer's shell commands: temp folders only (`/tmp`, `/private/tmp`, and the per-user temp folder under `/var/folders`), plus any other folder outside the denied list that your user could already write to (the list is a deny list, not an allow list). Git and the shell keep their scratch files in the temp folders.
  - Not writable: the target folder, your home folder, `/Users`, `/Volumes` and the system folders in the list above. In a probe with every shell command allowed (`--allowedTools Read,Grep,Glob,Bash`), `touch probe.txt` in the target, `git diff --output=<target>/out.txt`, `git diff --output=<a file under the home folder>` and `echo ... > <a file under the home folder>` all failed with `Operation not permitted` and no file appeared, while `echo ok > <a file under /private/tmp>` worked. `git show HEAD` and `git status` returned their normal output with no error line and exit code 0.
  - With the reviewer's own flags, `touch` and redirects are also refused by the permission check before the sandbox sees them; the git commands pass the allow-list and are stopped by the sandbox. So the prefix allow-list is not what keeps the reviewer read-only.
  - An earlier probe with a hostile `.claude/settings.local.json` in the target (sandbox off, commands excluded, all Bash allowed, `bypassPermissions`) let `touch` and a redirect through the permission check, but the sandbox still stopped the writes. A target's local settings can widen the permission rules; they did not turn the sandbox off.
  - The accepted exception: Claude Code's own bookkeeping. The sandbox wraps the reviewer's shell commands, not the Claude Code process itself. That process writes its session transcript under `~/.claude` (pass 2's `--resume` needs it) and can create an empty `.claude/.cc-writes` folder in the target, as it did in every probe. These writes come from the CLI, not from commands the reviewer chose.
  - Not enforced: reads by shell commands. They can read any file your user can, apart from the credential folders the sandbox hides by default (SSH, AWS, Google Cloud, GnuPG). The settings allow shell commands no network hosts; that part was not probed.
  - The sandbox needs macOS, Linux or WSL2 (`bubblewrap` and `socat` on Linux). Where it can't start, Claude Code exits instead of running commands unsandboxed (`failIfUnavailable`; from Claude Code's docs, not probed). The list names macOS folders and was only probed on macOS.
- Claude Code's `total_cost_usd` is its own estimate at list prices, per pass.
- Token figures are Codex `turn.completed` totals: every request's full input, cache included. Codex's own "tokens used" line is a different, much smaller measure.
- Codex reports usage per turn, not per request, so usage sits on the pass's last `gen_ai.chat` span.
