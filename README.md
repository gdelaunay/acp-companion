# acp-companion

*[Français](README.fr.md)*

An [ACP extension](https://github.com/gdelaunay/acp-extensions/blob/main/spec.en.md) at the `intercept` level: a pixel-art sticker and a one-line mood in the reply, chosen by the model itself, for every ACP agent.

## How it works

1. The extension adds an `acp-companion` MCP server to the session lifecycle requests (`session/new`, `session/load`, `session/resume`). The agent launches it as a stdio process (`src/bridge.ts`), which pipes to the instance. The instance serves the `set_mood` tool itself.
2. The model calls `set_mood({ mood, note? })` when its mood changes. The guideline travels in the tool description, and in `systemPrompt` (`append`) when the agent takes one (`sessionCapabilities.systemPrompt` in v1, `session.systemPrompt` in v2).
3. The mood is held until the next action: the next tool call, or the end of the turn. The sticker then goes out as an agent message, right before that tool call or the end of the turn. Same mood twice in a turn gives one sticker; a new turn always gets its own.
4. The `set_mood` tool card is masked, and a permission request for it is accepted without bothering the user. Only the extension's own tool counts: `mcp__acp-companion__set_mood` (or the `acp-companion` server named next to `set_mood` in the card title), never another server's `set_mood`.
5. Every sticker is recorded with its place (user message, tool call before which it went, or end of turn) in `~/.acp-companion/sessions/<agent>/`. When the agent replays a session, the extension puts the stickers back at the same places. `session/close` releases the session's state; its record stays on disk.

The sticker set follows the model (the `model` config option, or the legacy `models` state), then the agent name, else `pi`.

## ACP v1 and v2

The extension speaks the version negotiated in `initialize`, on each connection:

| | v1 | v2 |
|---|---|---|
| End of turn | `session/prompt` response | `state_update` `idle` |
| New tool call | `tool_call` | first `tool_call_update` for an id |
| Sticker | `agent_message_chunk` | `agent_message` with its own `messageId` |
| Replay | `session/load`, until its response | `session/resume` with `replayFrom`, until `replay_complete` |
| MCP server | always injected | injected when the agent advertises `session.mcp.stdio` |

On any other version, everything is relayed untouched. Any internal error relays the message as is, and if the MCP server cannot start, the extension relays everything untouched (fail-open).

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `ACP_COMPANION_SET` | model family | Forces the `stickers/` subfolder used |
| `ACP_COMPANION_EMIT` | `each` | `each`: a sticker per `set_mood` call; `end`: one per turn, last mood wins |
| `ACP_COMPANION_SHOW_TOOL` | unset | `1` keeps the `set_mood` tool card in the thread |
| `ACP_COMPANION_HOME` | `~/.acp-companion` | Where sticker placements are stored |

## Running

From a clone, Node 22.18 or later runs the TypeScript sources directly. An installed package runs the build (`npm run build`, run on `npm pack`): the `acp-companion` command is `dist/main.js`.

```bash
npm install
npm test        # unit tests, plus a contract test that plays the client on both ports
npm run check   # type-check
```

To install the packaged build instead:

```bash
npm config set "@gdelaunay:registry" https://forgejo.gdelaunay.fr/api/packages/gdelaunay/npm/
npm install -g @gdelaunay/acp-companion
```

Each `v*` release also attaches the `.tgz` (`gdelaunay-acp-companion-<version>.tgz`), installable without the registry.

The client launches `node src/main.ts` (or `acp-companion` once installed) with `ACP_EXTENSION_AGENT_PORT` set (spec §6.2). Manifest: `acp-extension.json`.

## License

MIT
