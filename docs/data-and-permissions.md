# Data and permissions

## What goes to Sentry

Each run sends your prompt, the report, the agent's commands and their output, model names, token counts and times. Long text is redacted first, then shortened.

A trace looks like this:

```text
review.run                              the whole run
  gen_ai.invoke_agent reviewer          the first pass
    gen_ai.chat                         a model step
    gen_ai.execute_tool shell           a command and its output
  gen_ai.invoke_agent sibling_search    the second pass, two-pass version only
```

Every span carries `review.arm`, `review.run` and `review.engine`, so you can filter by version, run or engine.

The Sentry SDK also sends your computer's host name. Set `SENTRY_NAME` to send another name.

## What is hidden first

| Found in the text | Sent as |
|---|---|
| Common key formats, PEM private keys, `Authorization` headers, and values whose name contains TOKEN, KEY, SECRET, PASSWORD or DSN | `<redacted>` |
| Email addresses | `<email>` |
| Your home folder | `~` |
| Your username | `<user>` |
| `--read-dir` and `--read-file` paths | `<read-dir>` and `<read-file>` |
| Your own private terms | `<private>` |

To hide your own terms, list them one per line in `~/.config/agent-harness/private-terms.txt`. If that file exists but can't be read, the run stops and sends nothing.

**Redaction catches common shapes, not everything.** Don't review code you can't send to Sentry.

**Files in the `--out` folder are not redacted.** Check them before you share them.

## What the agent can read and write

**Codex** runs in its own read-only sandbox. It can read files outside the folder under review.

**Claude Code** runs with a short list of allowed tools, inside its own sandbox:

- **Tools:** it can read and search files, and run read-only commands such as `git diff`, `git log`, `ls`, `cat` and `grep`. Editing, web and subagent tools are off. Your own Claude Code settings, hooks and MCP servers are not loaded.
- **Settings in the reviewed folder:** its `.claude/settings.local.json` is still loaded and can allow more commands. In a test, the sandbox still blocked their writes.
- **Writes blocked:** the folder under review, your home folder, extra read paths and system folders.
- **Writes allowed:** temp folders, and any folder outside that list that your user can already write to.
- **Reads not blocked:** shell commands can read any file your user can, except the credential folders the sandbox hides by default (SSH, AWS, Google Cloud and GnuPG).
- **Network:** shell commands are given no allowed hosts. This setting has not been tested.

Claude Code itself runs outside its sandbox. It saves its session under `~/.claude` and can create an empty `.claude/.cc-writes` folder in the folder under review.

Claude Code's write blocks were tested on macOS only. The sandbox also needs `bubblewrap` and `socat` on Linux or WSL2. If it can't start, Claude Code is set to exit instead of running without it.

**OpenCode** has no read-only sandbox, and this script doesn't add one. Its agent can change or delete any file your user can. Run it on a copy of your code, inside a sandbox or container of your own. Set `OPENCODE_BIN` to a script that starts it there. Free models may log what you send them, so check the provider's terms.

This script removes its own `SENTRY_` settings from OpenCode's environment.
