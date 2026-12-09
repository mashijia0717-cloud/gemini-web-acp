# Gemini Web (ACP Harness)

Run Cindy tasks directly against the Gemini web app (`gemini.google.com`) as a native Cindy model provider and ACP task engine, adapted from the [`magpie-community/plugins`](https://github.com/magpie-community/plugins) `gemini-web` protocol.

## Features

- **Direct `StreamGenerate` HTTPS streaming**: Sends prompts directly to `gemini.google.com` using native stateful multi-turn conversations (`cid`/`rid`/`rcid`, **1M token context window**) with real-time reasoning and text streaming — no browser extension or DOM automation required.
- **Dynamic account models & thinking effort (`otAQ7b`)**: Reads your signed-in account's live model catalog (such as **4 Carbon**, **4 Neon**, **4 Hydrogen**, **Auto**, etc.) and exposes Cindy's native thinking-effort selector (`low` / `medium` / `high`) for models that support configurable thinking levels.
- **Full autonomous coding agent loop**:
  - Built-in local workspace tools: `Read` (including directory listing & ultra-long line slicing), `Write`, `Edit` (CRLF-safe with mismatch line hints), `LS`, `Glob`, `Grep` (centered snippet window for minified bundles), and `Bash`, with up to 40 tool rounds per turn.
  - Connects Cindy HTTP MCP servers (`cindy_browser`, `cindy_ssh`, `cindy_computer`, `cindy_memory`, `cindy_helper`, `cindy_docs`, `cindy_orca`, `cindy`, etc.) as well as remote/guest/hostToolsOnly workspace isolation (`cindy_exec`).
  - Resilient `<tool_call>` parser with 3-pass JSON repair (handles raw newlines and regex escapes in code), anti-hallucination post-tool truncation, malformed-call recovery, and false-refusal self-healing.
  - Native ACP capabilities: permission modes (`default`, `acceptEdits`, `auto`, `plan`), per-turn permission gate, mid-turn `_session/steering`, and `resource_link` / `embeddedContext` file attachments.
- **Multi-account & automatic cookie keep-alive**: Manage one or more Google accounts under **Settings → Model Providers → Gemini Web** via independent Chrome sign-in, Cindy's encrypted Cookie input card, or Visitor mode, with automatic `RotateCookies` / headless Chrome renewal and cached account status checks.

## Attribution & License

Protocol client concepts adapted from `@magpie-community/opencode-gemini-web-auth` (MIT). Licensed under the [MIT License](LICENSE).
