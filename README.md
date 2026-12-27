# <img src="docs/images/logo.svg" width="44" height="44" align="top" alt=""> review-trace

Have an agent review your code with the Codex CLI, Claude Code or OpenCode, then see its steps, time and tokens in Sentry.

**[Replay two real reviews in your browser](https://review-trace-replay.vercel.app)**

[![The replay page, comparing one plain review at $1.64 with one two-pass review at $3.54.](docs/images/replay-page.webp)](https://review-trace-replay.vercel.app)

## What it does

You give it a folder of code and a review prompt. The agent reads the code and writes a report, and the script sends a trace of the run to Sentry.

It was built to test one idea: after finding a serious problem, should the agent search for the same problem elsewhere? You can compare three versions:

| Version | `--arm` | What the agent does |
|---|---|---|
| Plain | `plain` | Reviews the code once. |
| One-prompt | `oneprompt` | Reviews once, with a prompt that also asks for the search. |
| Two-pass | `sibling` | Reviews once, then goes back and searches in a second pass. |

## What you see in Sentry

Each run is one row, with its time, tokens and estimated cost. Pass `--spec` and each row also shows which spec the agent read, as a file name and a short fingerprint. These two reviews ran on the same code with the same prompt, and both specs are called `spec.md`. The fingerprints show they are different files.

![Sentry's table of two reviews. Both read spec.md, but the fingerprints are 9de42d63fae9 and 8ef6bf19790d. One reported 14 serious findings, the other 12.](docs/images/sentry-two-specs.png)

Open a run to see its model steps and commands in order. The second pass is called `sibling_search`.

![Sentry's timeline of a two-pass review costing $2.85. The reviewer pass takes 3.25 minutes, then sibling_search takes 5.46 minutes.](docs/images/sentry-two-passes.png)

You can also set up an alert in Sentry, for example when one pass uses more than 2 million tokens.

Runs appear in Sentry under the project's earlier name, `sibling-review`.

## Results

### One rule in the spec

Twelve plain reviews of the same code change started together. Half read the full spec. The other half read a copy without the one rule that covers a known bug.

| Six runs of each | Full spec | One rule removed |
|---|---|---|
| Found the known bug | 6 of 6 | 0 of 6 |
| Serious findings per report | 12 to 14 | 10 to 12 |
| Cost per run, average | $1.67 | $1.68 |

Every review finished normally, so the cost and the number of findings don't show which spec was missing the rule. This is one bug and one spec. Adding the same rule to an older spec helped in only 1 of 4 runs.

### Searching again

All three versions, reading the full spec, reviewed the same code change, which had one known bug. They started together in each of ten rounds, separate from the pair on the replay page. Serious means rated P0 or P1.

| Ten runs of each | Plain | One-prompt | Two-pass |
|---|---|---|---|
| Found the known bug | 10 of 10 | 10 of 10 | 10 of 10 |
| Serious findings per report, average | 10.6 | 15.9 | 27.5 |
| Cost per run, average | $1.51 | $1.85 | $3.04 |

**The extra searching cost more and did not find the known bug more often.** A separate agent, not told which version wrote which report, scored them. It did not check whether the extra findings are real. Costs are Sentry's estimates, not a bill.

One thing was noticed afterwards: the bug shows up in two places. Plain named only one of them in 9 of 10 reports. The other versions named both every time.

## Run it

You need Node 22.12 or later, a Sentry project, and one of these: the Codex CLI or Claude Code, signed in, or OpenCode.

```sh
npm install
cp .env.example .env   # then set SENTRY_DSN
npm run review -- --arm plain --run plain-1 \
  --target /path/to/checkout --brief /path/to/review-prompt.txt --out runs/plain-1
```

You write the review prompt. Start from [this example](docs/usage.md#the-review-prompt), because the script counts findings by their severity lines.

Before your first run:

- Prompts, reports, commands and their output go to Sentry. Common secrets are hidden first, but some can get through. Don't review code you can't send there.
- The reports and logs on your computer are not redacted.
- The agent's shell commands can read files outside the folder you give it.
- OpenCode can also change files, because this script doesn't sandbox it. [Read this first](docs/data-and-permissions.md#what-the-agent-can-read-and-write).
- With `SENTRY_DSN` unset, the review still runs and nothing goes to Sentry.

## Docs

- [Usage](docs/usage.md): options, environment variables, the review prompt and output files.
- [Data and permissions](docs/data-and-permissions.md): what goes to Sentry, what is hidden, and what the agent can read and write.

## License

[ISC](LICENSE)
