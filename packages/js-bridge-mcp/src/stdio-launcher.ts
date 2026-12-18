/**
 * `js-bridge-mcp --stdio`: lets an MCP client (Claude Code, VS Code Copilot,
 * Cursor, Claude Desktop, ...) use js-bridge-mcp as a plain stdio server, so
 * nobody has to start the HTTP server in a terminal first.
 *
 * The HTTP server cannot simply become a per-client stdio process: browser
 * pages connect to one fixed port (8766 by default), so every client must
 * share one long-running server. This launcher therefore:
 *
 * 1. Checks whether a js-bridge-mcp server already answers on PORT.
 * 2. If not, starts one as a detached background process (no dashboard tab,
 *    log in ~/.js-bridge-mcp.log) and waits until it answers.
 * 3. Relays JSON-RPC messages unchanged between stdio and the server's /mcp
 *    endpoint, notifications included, so tools/list_changed still reaches
 *    the client when a page connects or disconnects.
 *
 * The background server outlives this launcher on purpose: bridged tabs and
 * MCP proxies stay connected when the client exits. Stop it with
 * `js-bridge-mcp stop`. If the server goes away while the client is running
 * (stopped, or replaced by a newer version), the launcher starts it again,
 * opens a new session with the client's original `initialize` request, and
 * tells the client to reload the tool list.
 *
 * stdout carries only JSON-RPC. Everything else goes to stderr.
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

const IDENTITY_NAME = 'js-bridge-mcp';
const PORT = process.env.PORT ? Number(process.env.PORT) : 8766;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const START_TIMEOUT_MS = 20_000;
const LOG_PATH = process.env.JS_BRIDGE_MCP_LOG_PATH ?? path.join(os.homedir(), '.js-bridge-mcp.log');
const LOCK_DIR = path.join(os.tmpdir(), `js-bridge-mcp-${PORT}.start.lock`);
const REINIT_ID_PREFIX = 'js-bridge-mcp-stdio-reinit-';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// <pkg>/src under tsx, <pkg>/dist/src once built.
const packageRoot = __dirname.endsWith(`${path.sep}dist${path.sep}src`)
  ? path.join(__dirname, '..', '..')
  : path.join(__dirname, '..');
const BIN_PATH = path.join(packageRoot, 'bin', 'js-bridge-mcp.js');

const log = (message: string) => console.error(`[js-bridge-mcp --stdio] ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type ServerState = 'ours' | 'other' | 'none';

/** What answers on PORT: a js-bridge-mcp server, something else, or nothing. */
async function probeServer(): Promise<ServerState> {
  try {
    const res = await fetch(`${BASE_URL}/api/identity`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return 'other';
    const body = await res.json().catch(() => null) as { name?: string } | null;
    return body?.name === IDENTITY_NAME ? 'ours' : 'other';
  } catch {
    return 'none';
  }
}

/**
 * Only one launcher starts the server. Without this, two clients starting at
 * the same moment would each spawn one, and the second server would replace
 * the first (it stops any older js-bridge-mcp on its port), dropping the
 * first client's session. mkdir is atomic; a lock older than the start
 * timeout is left over from a crashed launcher and is taken over.
 */
function tryLock(): boolean {
  try {
    fs.mkdirSync(LOCK_DIR);
    return true;
  } catch {
    try {
      if (Date.now() - fs.statSync(LOCK_DIR).mtimeMs > START_TIMEOUT_MS) {
        fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        fs.mkdirSync(LOCK_DIR);
        return true;
      }
    } catch { /* another launcher took it in between */ }
    return false;
  }
}

function unlock() {
  fs.rmSync(LOCK_DIR, { recursive: true, force: true });
}

function spawnServer(serverArgs: string[]) {
  const logFd = fs.openSync(LOG_PATH, 'a');
  const child = spawn(process.execPath, [BIN_PATH, ...serverArgs], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, JS_BRIDGE_MCP_NO_OPEN: '1' },
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(logFd);
  log(`started server (pid ${child.pid}) on port ${PORT}, log: ${LOG_PATH}`);
}

/** Makes sure a js-bridge-mcp server answers on PORT, starting one if needed. */
async function ensureServer(serverArgs: string[]): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let locked = false;
  try {
    while (Date.now() < deadline) {
      const state = await probeServer();
      if (state === 'ours') return;
      if (state === 'other') {
        throw new Error(`port ${PORT} is in use by something that is not js-bridge-mcp. Stop it or set PORT to a free port.`);
      }
      if (!locked && tryLock()) {
        locked = true;
        spawnServer(serverArgs);
      }
      await sleep(200);
    }
    throw new Error(`js-bridge-mcp did not start on port ${PORT} within ${START_TIMEOUT_MS / 1000}s. See ${LOG_PATH}.`);
  } finally {
    if (locked) unlock();
  }
}

export async function runStdioLauncher(serverArgs: string[]) {
  await ensureServer(serverArgs);

  const downstream = new StdioServerTransport();
  let upstream: StreamableHTTPClientTransport | null = null;
  /** The client's own initialize request, replayed to open a new session after a server restart. */
  let initializeRequest: JSONRPCMessage | null = null;
  /** Client requests sent upstream that have no response yet, answered with an error if the session is lost. */
  const pending = new Set<string | number>();
  let recovering: Promise<void> | null = null;
  let reinitCount = 0;
  let closing = false;

  const isRequest = (m: JSONRPCMessage): m is JSONRPCMessage & { id: string | number; method: string } =>
    'method' in m && 'id' in m && m.id !== undefined;
  const isResponse = (m: JSONRPCMessage): m is JSONRPCMessage & { id: string | number } =>
    !('method' in m) && 'id' in m;

  function connectUpstream(onReinitResponse?: (m: JSONRPCMessage) => void): StreamableHTTPClientTransport {
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`));
    transport.onmessage = (message) => {
      if (isResponse(message)) {
        if (typeof message.id === 'string' && message.id.startsWith(REINIT_ID_PREFIX)) {
          onReinitResponse?.(message);
          return;
        }
        pending.delete(message.id);
        if (initializeRequest && 'id' in initializeRequest && initializeRequest.id === message.id && 'result' in message) {
          const version = (message.result as { protocolVersion?: string }).protocolVersion;
          if (version) transport.setProtocolVersion(version);
        }
      }
      downstream.send(message).catch((err) => log(`could not write to client: ${err}`));
    };
    // The SSE stream drops when the server stops. Check whether the server
    // is still there; if not, recover right away rather than on the next call.
    transport.onerror = (err) => {
      if (closing || recovering) return;
      log(`upstream error: ${err.message}`);
      probeServer().then((state) => {
        if (state !== 'ours' && !recovering) recover().catch((e) => log(`recovery failed: ${e.message}`));
      });
    };
    return transport;
  }

  /** Starts the server again if needed, opens a new session and tells the client to reload its lists. */
  function recover(): Promise<void> {
    recovering ??= (async () => {
      log('server session lost, reconnecting');
      const old = upstream;
      upstream = null;
      old?.close().catch(() => {});
      for (const id of pending) {
        downstream.send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'js-bridge-mcp server restarted during this call; try again' } })
          .catch(() => {});
      }
      pending.clear();
      await ensureServer(serverArgs);
      if (!initializeRequest) return; // the next message opens a fresh transport
      const reinitId = `${REINIT_ID_PREFIX}${++reinitCount}`;
      let resolveInit!: (m: JSONRPCMessage) => void;
      const initDone = new Promise<JSONRPCMessage>((resolve) => { resolveInit = resolve; });
      const fresh = connectUpstream((m) => { if ('id' in m && m.id === reinitId) resolveInit(m); });
      await fresh.start();
      await fresh.send({ ...initializeRequest, id: reinitId } as JSONRPCMessage);
      const response = await Promise.race([initDone, sleep(START_TIMEOUT_MS).then(() => null)]);
      if (!response || !('result' in response)) throw new Error('server did not answer initialize');
      const version = (response.result as { protocolVersion?: string }).protocolVersion;
      if (version) fresh.setProtocolVersion(version);
      await fresh.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      upstream = fresh;
      for (const method of ['notifications/tools/list_changed', 'notifications/resources/list_changed', 'notifications/prompts/list_changed']) {
        await downstream.send({ jsonrpc: '2.0', method }).catch(() => {});
      }
      log('reconnected');
    })().finally(() => { recovering = null; });
    return recovering;
  }

  /** One shared start, so concurrent first messages do not each open a transport. */
  let starting: Promise<StreamableHTTPClientTransport> | null = null;
  async function getUpstream(): Promise<StreamableHTTPClientTransport> {
    if (upstream) return upstream;
    starting ??= (async () => {
      const transport = connectUpstream();
      await transport.start();
      upstream = transport;
      return transport;
    })().finally(() => { starting = null; });
    return starting;
  }

  async function forward(message: JSONRPCMessage, retried = false): Promise<void> {
    if (recovering) await recovering.catch(() => {});
    const transport = await getUpstream();
    if ('method' in message && message.method === 'initialize' && 'id' in message) initializeRequest = message;
    if (isRequest(message)) pending.add(message.id);
    try {
      await transport.send(message);
    } catch (err) {
      if (isRequest(message)) pending.delete(message.id);
      // A lost session (404 after a server restart) or a server that is not
      // running: recover once and resend. initialize itself is not resent
      // after recovery, which already replayed it.
      const isInitialize = 'method' in message && message.method === 'initialize';
      if (!retried && !closing && (initializeRequest || isInitialize)) {
        log(`send failed (${(err as Error).message}), recovering`);
        if (isInitialize) {
          upstream = null;
          await ensureServer(serverArgs);
          return forward(message, true);
        }
        await recover();
        return forward(message, true);
      }
      if (isRequest(message)) {
        await downstream.send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: `js-bridge-mcp unreachable: ${(err as Error).message}` } });
      } else {
        log(`dropped message: ${(err as Error).message}`);
      }
    }
  }

  downstream.onmessage = (message) => {
    forward(message).catch((err) => log(`forward failed: ${err.message}`));
  };
  downstream.onerror = (err) => log(`client stream error: ${err.message}`);

  // The client closed stdin: end this session only. The server keeps running.
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await upstream?.terminateSession();
    } catch { /* server already gone */ }
    await upstream?.close().catch(() => {});
    process.exit(0);
  };
  downstream.onclose = () => { shutdown(); };
  process.stdin.on('end', () => { shutdown(); });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { shutdown(); });

  await downstream.start();
  log(`relaying stdio to ${BASE_URL}/mcp`);
}
