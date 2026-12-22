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

Options: `--model` (default `gpt-6.3-astra`) and `--effort` (default `high`). Set `CODEX_BIN` if `codex` is not on your PATH, and `SENTRY_DEBUG=1` to see the SDK's logs.

The prompts and command outputs are sent to Sentry as span attributes (clipped to a few thousand characters). Don't point it at code you can't send there.

## What I found

On one change with a known bug, the sibling fix first looked like it worked: the plain reviewer missed the bug 3 of 3 times and the one-prompt fix caught it 3 of 3. A few hours later the plain reviewer caught it every time with the identical command. Run side by side (plain, one-prompt and two-pass started together, three rounds, scored blind), all three caught it 3 of 3. The fixes only added findings: 14 to 15 P1s for one-prompt and 23 to 26 for two-pass, against 10 to 12 for plain, and the two-pass version used about 4.1M tokens a run against 1.2M. A Sentry metric monitor on `max(gen_ai.usage.total_tokens)` flags any single agent pass over 2M tokens, which only the second pass crosses.

The lesson: run the baseline at the same time as every fix.

## Known limits

- `review.serious_findings` counts lines like `severity: P1`. Reports written with `### P1` headings (the one-prompt arm often does this) count as 0, so count those by hand.
- Token figures are Codex `turn.completed` totals: every request's full input, cache included. Codex's own "tokens used" line is a different, much smaller measure.
- Codex reports usage per turn, not per request, so usage sits on the pass's last `gen_ai.chat` span.
