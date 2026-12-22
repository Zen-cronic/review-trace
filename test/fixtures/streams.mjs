// Event-stream fixtures shaped like the real CLI output, with made-up ids and paths.

export const CLAUDE_SESSION = "00000000-0000-4000-8000-00000000c1a0";

const usage1 = {
  input_tokens: 2,
  cache_creation_input_tokens: 6649,
  cache_read_input_tokens: 9665,
  output_tokens: 17,
  service_tier: "standard",
};
const usage2 = {
  input_tokens: 2,
  cache_creation_input_tokens: 256,
  cache_read_input_tokens: 16314,
  output_tokens: 5,
  service_tier: "standard",
};

// Claude Code `-p --output-format stream-json --verbose`.
// Line 1 and 2 are one model response (same message.id, same usage repeated).
// The tool results arrive in the opposite order from the tool calls.
export const claudeEvents = [
  {
    type: "system",
    subtype: "init",
    cwd: "/home/dev/project",
    session_id: CLAUDE_SESSION,
    tools: ["Bash", "Read", "Grep", "Glob"],
    mcp_servers: [],
    model: "claude-haiku-5-5",
  },
  {
    type: "assistant",
    message: {
      model: "claude-haiku-5-5",
      id: "msg_first",
      type: "message",
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls", description: "List files" } },
      ],
      usage: usage1,
    },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "assistant",
    message: {
      model: "claude-haiku-5-5",
      id: "msg_first",
      type: "message",
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/home/dev/project/a.txt" } },
      ],
      usage: usage1,
    },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "user",
    message: {
      role: "user",
      content: [{ tool_use_id: "toolu_read", type: "tool_result", content: "1\thello\n2\t" }],
    },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed" },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "user",
    message: {
      role: "user",
      content: [
        { tool_use_id: "toolu_ls", type: "tool_result", content: "a.txt\nerr.txt\nsample.jsonl", is_error: false },
      ],
    },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "assistant",
    message: {
      model: "claude-haiku-5-5",
      id: "msg_second",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      usage: usage2,
    },
    session_id: CLAUDE_SESSION,
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done.",
    session_id: CLAUDE_SESSION,
    total_cost_usd: 0.0017201900000000001,
    num_turns: 3,
  },
];

export const claudeLines = claudeEvents.map((e) => JSON.stringify(e));

// Builds a small Claude stream with one tool call and the given tool_result block fields.
export function claudeToolStream(resultFields, { resultEvent } = {}) {
  const events = [
    { type: "system", subtype: "init", session_id: CLAUDE_SESSION, model: "claude-haiku-5-5" },
    {
      type: "assistant",
      message: {
        model: "claude-haiku-5-5",
        id: "msg_tool",
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "cat missing.txt" } }],
        usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
      },
      session_id: CLAUDE_SESSION,
    },
    {
      type: "user",
      message: { role: "user", content: [{ tool_use_id: "toolu_x", type: "tool_result", ...resultFields }] },
      session_id: CLAUDE_SESSION,
    },
  ];
  if (resultEvent) events.push({ type: "result", session_id: CLAUDE_SESSION, ...resultEvent });
  return events.map((e) => JSON.stringify(e));
}

export const CODEX_THREAD = "01a29b7b-0000-7000-8000-000000000001";

// Codex `exec --json`: a warning, a tool_call wrapper, one passing and one failing command.
export const codexEvents = [
  { type: "thread.started", thread_id: CODEX_THREAD },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "error", message: "a config warning", severity: "warning" } },
  { type: "item.started", item: { id: "item_1", type: "tool_call", tool: "exec" } },
  {
    type: "item.started",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "/bin/zsh -lc 'git log --oneline -3'",
      aggregated_output: "",
      exit_code: null,
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "/bin/zsh -lc 'git log --oneline -3'",
      aggregated_output: "abc123 first\n",
      exit_code: 0,
      status: "completed",
    },
  },
  { type: "item.completed", item: { id: "item_1", type: "tool_call", tool: "exec" } },
  {
    type: "item.started",
    item: {
      id: "item_3",
      type: "command_execution",
      command: "/bin/zsh -lc 'cat missing.txt'",
      aggregated_output: "",
      exit_code: null,
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_3",
      type: "command_execution",
      command: "/bin/zsh -lc 'cat missing.txt'",
      aggregated_output: "cat: missing.txt: No such file or directory\n",
      exit_code: 1,
      status: "failed",
    },
  },
  {
    type: "item.completed",
    item: { id: "item_4", type: "agent_message", text: "## Findings\n\n### P1 — Example finding\nseverity: P1\n" },
  },
  {
    type: "turn.completed",
    usage: { input_tokens: 120000, cached_input_tokens: 100000, output_tokens: 3000, reasoning_output_tokens: 200 },
  },
];

export const codexLines = codexEvents.map((e) => JSON.stringify(e));
