# Install

How to install and connect three MCP servers from this repo, and the browser extension:

- [Memory bucket](#memory-bucket-scaffoldify-mcp): skills and memory docs.
- [js-bridge-mcp](#js-bridge-mcp): MCP tools that come from a browser page.
- [mcp-form](#mcp-form): a live form that an agent and a person both fill in.
- [Browser extension](#browser-extension-load-unpacked): keeps js-bridge-mcp pages connected.

## Before you start

- Install Node.js 22 or newer. Check with `node --version`.
- Each server is a long-running process that serves MCP over HTTP on its own port. Start the server first and
  keep it running. Then point your MCP client (Claude Code, Claude Desktop, Copilot, Cursor) at its URL.
  The client does not start the server for you.

| Server | Start command | MCP URL |
| --- | --- | --- |
| Memory bucket | `npx scaffoldify-mcp` | `http://localhost:8767/mcp` |
| js-bridge-mcp | `npx js-bridge-mcp` | `http://localhost:8766/mcp` |
| mcp-form | `npx mcp-form` | `http://localhost:8765/mcp` |

To stop a server, run the same command with `stop`, for example `npx js-bridge-mcp stop`.
To use a different port, set `PORT`, for example `PORT=9000 npx mcp-form`. Change the URL in the client
config to match.

### Where the client config goes

| Client | File |
| --- | --- |
| Claude Code (one project) | `.mcp.json` in the project root |
| Claude Code (all projects) | Run `claude mcp add --scope user --transport http <name> <url>` |
| Claude Desktop | `claude_desktop_config.json` (Settings → Developer → Edit Config) |
| VS Code / Copilot | `.vscode/mcp.json` (uses `"servers"` instead of `"mcpServers"`) |

Restart the client after you edit its config.

---

## Memory bucket (scaffoldify-mcp)

Stores reusable skills (`skill_*` tools) and working-context docs such as plans and specs (`memory_*` tools)
as Markdown files in folders you choose. The npm package is `scaffoldify-mcp`. Its old name,
`mcp-memory-bucket`, still works as a command alias.

### 1. Start the server

Pick a base folder for your bucket, then start the server there:

```sh
npx scaffoldify-mcp --memory-dir ~/memory-bucket
```

Without `--memory-dir`, the server uses the current folder. On first start:

- A web UI opens in your browser. If no skill or memory folder exists yet, the UI asks you to add one.
- A small search model (about 33 MB) downloads once. Until it is ready, search uses keywords only.

To set the folders in a file instead, put `memory-bucket.config.json` in the base folder:

```json
{
  "skill_sources": ["./skills"],
  "memory_sources": ["./docs"]
}
```

More options (several folders, sharing, environment variables): see
[packages/mcp-memory-bucket/README.md](packages/mcp-memory-bucket/README.md#configuration).

### 2. Connect your MCP client

```json
{
  "mcpServers": {
    "memory-bucket": {
      "type": "http",
      "url": "http://localhost:8767/mcp"
    }
  }
}
```

Claude Code, one command:

```sh
claude mcp add --scope user --transport http memory-bucket http://localhost:8767/mcp
```

### 3. Check it works

Ask the agent: "Search my memory bucket for skills about deploys." It calls `bucket_recall` or
`skill_search`.

Tip: to make the agent check the bucket on its own, add a line to your global agent instructions (for
example `~/.claude/CLAUDE.md`): "Before nontrivial work, call `bucket_recall` from the memory-bucket MCP
server to look for relevant skills."

---

## js-bridge-mcp

Turns JavaScript functions in any browser page into MCP tools. The page connects to the server over a
WebSocket, and the agent calls the page's tools through MCP.

### Option A: let the MCP client start it (no terminal)

Add js-bridge-mcp as a stdio server. The client runs `js-bridge-mcp --stdio`, which starts the server in the
background when it is not already running and relays to it. All clients share that one server.

```json
{
  "mcpServers": {
    "js-bridge-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "js-bridge-mcp", "--stdio"]
    }
  }
}
```

Claude Code, one command:

```sh
claude mcp add --scope user js-bridge-mcp -- npx -y js-bridge-mcp --stdio
```

VS Code / Copilot (`.vscode/mcp.json` or your user `mcp.json`):

```json
{
  "servers": {
    "js-bridge-mcp": { "type": "stdio", "command": "npx", "args": ["-y", "js-bridge-mcp", "--stdio"] }
  }
}
```

The server keeps running after the client exits, so connected pages stay connected. It does not open the
dashboard; go to `http://localhost:8766` to see it. Its log is in `~/.js-bridge-mcp.log`. To stop it, run
`npx js-bridge-mcp stop`.

Then go to [step 3](#3-connect-a-page).

### Option B: start the server yourself

#### 1. Start the server

```sh
npx js-bridge-mcp
```

The server listens on port 8766 and opens its dashboard in your browser. Run `npx js-bridge-mcp --help` to
see all options. By default, only this machine can connect.

#### 2. Connect your MCP client

```json
{
  "mcpServers": {
    "js-bridge-mcp": {
      "type": "http",
      "url": "http://localhost:8766/mcp"
    }
  }
}
```

Claude Code, one command:

```sh
claude mcp add --scope user --transport http js-bridge-mcp http://localhost:8766/mcp
```

### 3. Connect a page

Ask the agent: "Get the js-bridge-mcp embed snippet." It calls `get_embed_snippet` and returns one line of
JavaScript. Paste that line into the DevTools console of the page you want to connect. The page's tools then
show up in the agent.

To keep a page connected across reloads and navigation, install the
[browser extension](#browser-extension-load-unpacked).

More (page tool format, channels, MCP proxies): see
[packages/js-bridge-mcp/README.md](packages/js-bridge-mcp/README.md).

---

## mcp-form

A live web form. The agent reads and writes the fields through MCP, and you see the changes in the browser
as they happen. You can also type into the form and submit it to the agent.

### 1. Start the server

```sh
npx mcp-form
```

The server listens on port 8765 and prints the URL of the form.

### 2. Connect your MCP client

```json
{
  "mcpServers": {
    "mcp-form": {
      "type": "http",
      "url": "http://localhost:8765/mcp"
    }
  }
}
```

Claude Code, one command:

```sh
claude mcp add --scope user --transport http mcp-form http://localhost:8765/mcp
```

### 3. Check it works

Ask the agent: "What's the form URL?" Open the URL it gives you. Then ask: "Set firstName to Joe." The field
updates in the browser.

More (field types, multi-step forms): see [packages/mcp-form/README.md](packages/mcp-form/README.md).

---

## All three servers in one config

```json
{
  "mcpServers": {
    "memory-bucket": { "type": "http", "url": "http://localhost:8767/mcp" },
    "js-bridge-mcp": { "type": "http", "url": "http://localhost:8766/mcp" },
    "mcp-form":      { "type": "http", "url": "http://localhost:8765/mcp" }
  }
}
```

---

## Browser extension (load unpacked)

The extension works with js-bridge-mcp. It is not in the Chrome Web Store or on Firefox Add-ons, so you load
it "unpacked".

### Get the extension

Download `chrome.zip` or `firefox.zip` from the latest `browser-extension-v*` release on the
[GitHub releases page](https://github.com/anatolipr/avo-mcp-tools/releases). Unzip it to a folder that you
will keep. The browser loads the extension from that folder.

To build it from this repo instead:

```sh
npm install
npm run build -w mcp-tenant-lib
npm run build -w browser-extension
```

The build writes `packages/browser-extension/dist/chrome/` and `packages/browser-extension/dist/firefox/`.

### Chrome (and Edge, Brave)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the unzipped `chrome` folder (the folder that contains
   `manifest.json`).

To update, replace the folder contents and click the reload icon on the extension card.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` inside the unzipped `firefox` folder.

Firefox removes a temporary add-on when the browser closes. Load it again after each restart.
