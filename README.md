# avo-mcp-tools

MCP servers and helpers that let an AI agent work with a person through real tools: a shared memory of
skills and notes, live browser pages, and forms. This repo is an npm-workspace monorepo. Each package lives
in `packages/` and is published to npm on its own.

## Install

**Start here: [INSTALL.md](INSTALL.md).** It has copy-paste steps for each server, the JSON config for your
MCP client (Claude Code, Claude Desktop, VS Code/Copilot), and how to load the browser extension.

The short version: you need Node.js 22 or newer. Start a server, keep it running, then add its URL to your
MCP client.

```sh
npx scaffoldify-mcp --memory-dir ~/memory-bucket   # memory bucket, port 8767
npx js-bridge-mcp                                   # js-bridge-mcp, port 8766
npx mcp-form                                        # mcp-form, port 8765
```

```json
{
  "mcpServers": {
    "memory-bucket": { "type": "http", "url": "http://localhost:8767/mcp" },
    "js-bridge-mcp": { "type": "http", "url": "http://localhost:8766/mcp" },
    "mcp-form":      { "type": "http", "url": "http://localhost:8765/mcp" }
  }
}
```

You only need the servers you want. Each one works without the others.

## Packages

### For end users

| Package | npm | What it does |
| --- | --- | --- |
| [mcp-memory-bucket](packages/mcp-memory-bucket) | `scaffoldify-mcp` | Memory bucket: stores reusable skills and working notes (plans, specs, session summaries) as Markdown files, with search and a web UI. |
| [js-bridge-mcp](packages/js-bridge-mcp) | `js-bridge-mcp` | Turns JavaScript functions in any browser page into MCP tools. Can also proxy other MCP servers. |
| [mcp-form](packages/mcp-form) | `mcp-form` | A live web form that the agent defines and the user fills in, instead of a long run of chat questions. |
| [browser-extension](packages/browser-extension) | not on npm ([releases](https://github.com/anatolipr/avo-mcp-tools/releases)) | Chrome/Firefox extension for js-bridge-mcp. Keeps pages connected across reloads and adds tab, console and network tools. |
| [mcp-terminal](packages/mcp-terminal) | `avo-mcp-terminal` | Sandboxed file and shell tools, as an MCP stdio server or a copy/paste relay page. |
| [human-mcp-relay](packages/human-mcp-relay) | `human-mcp-relay` | A drop-in popup that lets a person relay tool calls by hand into a chat that has no MCP connection. |

### Shared library

| Package | npm | What it does |
| --- | --- | --- |
| [mcp-tenant-lib](packages/mcp-tenant-lib) | `mcp-tenant-lib` | Tenant/session bookkeeping plus MCP, HTTP and WebSocket wiring. Used by `mcp-form`, `js-bridge-mcp` and `browser-extension`. |

Each package's README has its full documentation.

## How the pieces fit

Most servers here follow one pattern: a Node process holds the state, a browser tab syncs to it over
WebSocket, and an MCP endpoint exposes the same state to the agent. The agent and the person see and change
the same thing live.

```
 browser tab  <--WebSocket-->  server (mcp-tenant-lib)  <--MCP over HTTP-->  agent
                               one source of truth
```

## Development

```sh
git clone https://github.com/anatolipr/avo-mcp-tools.git
cd avo-mcp-tools
npm install
npm run build -w mcp-tenant-lib     # build the shared library first
npm run build -w <package>          # then the package you work on
npm start -w <package>              # for the servers
```

Publishing: CI publishes a package to npm when its `version` in `package.json` changes on `main`. The
browser extension is released as zips when a `browser-extension-v*` tag is pushed. If you change
`mcp-tenant-lib`, bump the dependency range in each package that uses it (see [CLAUDE.md](CLAUDE.md)).
