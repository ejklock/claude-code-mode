import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SERVER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/fake-mcp-server.mjs",
);
const LATE_TOOL = "late_echo";
const LIST_CHANGED = "notifications/tools/list_changed";
/** Several of the server's own polls of the marker; a second notice would have come by then. */
const QUIET_MS = 400;
/** How long a wait for the server may last, so a server that never answers fails its case instead of hanging the run. */
const WAIT_LIMIT_MS = 10_000;
/** The outer guard of a case, longer than one wait and the quiet periods a case holds. */
const CASE_TIMEOUT_MS = WAIT_LIMIT_MS * 2;

type Message = {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
};

/** One server process, driven over stdio the way an MCP client does. */
class Client {
  readonly notifications: string[] = [];
  private readonly waiting = new Map<number, (message: Message) => void>();
  private readonly listChanged: (() => void)[] = [];
  private nextId = 1;
  private readonly child: ChildProcessWithoutNullStreams;

  constructor(env: Record<string, string>) {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("FAKE_")),
    );
    this.child = spawn("node", [SERVER], {
      env: { ...inherited, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on("line", (line) =>
      this.take(JSON.parse(line) as Message),
    );
  }

  private take(message: Message): void {
    if (message.id !== undefined) {
      this.waiting.get(message.id)?.(message);
      return;
    }
    this.notifications.push(message.method ?? "");
    if (message.method === LIST_CHANGED)
      for (const wake of this.listChanged.splice(0)) wake();
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Message> {
    const id = this.nextId;
    this.nextId += 1;
    const answer = this.bounded<Message>(
      `the answer to ${method} (request ${id})`,
      (resolveAnswer) => {
        this.waiting.set(id, resolveAnswer);
      },
    );
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    return answer;
  }

  /** Settles once `notifications/tools/list_changed` has arrived, at once when one already did. */
  listChangedSent(): Promise<void> {
    if (this.notifications.includes(LIST_CHANGED)) return Promise.resolve();
    return this.bounded<void>(
      `the ${LIST_CHANGED} notification`,
      (resolveSent) => {
        this.listChanged.push(() => resolveSent());
      },
    );
  }

  /** A wait that rejects, naming what it awaited, once WAIT_LIMIT_MS passed; the server is stopped on that path too. */
  private bounded<T>(
    awaited: string,
    register: (settle: (value: T) => void) => void,
  ): Promise<T> {
    return new Promise<T>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        this.stop();
        rejectWait(
          new Error(
            `the fake MCP server did not send ${awaited} within ${WAIT_LIMIT_MS} ms`,
          ),
        );
      }, WAIT_LIMIT_MS);
      register((value) => {
        clearTimeout(timer);
        resolveWait(value);
      });
    });
  }

  async listedNames(): Promise<string[]> {
    const tools = (await this.request("tools/list")).result?.tools as {
      name: string;
    }[];
    return tools.map((tool) => tool.name);
  }

  callTool(name: string, text: string): Promise<Message> {
    return this.request("tools/call", { name, arguments: { text } });
  }

  stop(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

describe("the fake MCP server in its late mode", () => {
  let scratch = "";
  before(() => {
    scratch = mkdtempSync(join(tmpdir(), "fake-mcp-server-spec-"));
  });
  after(() => rmSync(scratch, { recursive: true, force: true }));

  const late = (
    name: string,
  ): { client: Client; marker: string; log: string } => {
    const marker = join(scratch, `${name}.marker`);
    const log = join(scratch, `${name}.log`);
    const client = new Client({
      FAKE_LATE_TOOL: LATE_TOOL,
      FAKE_LATE_MARKER: marker,
      FAKE_LATE_LOG: log,
    });
    return { client, marker, log };
  };

  it(
    "declares that its tool list can change",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const { client } = late("capability");
      try {
        const capabilities = (
          await client.request("initialize", { protocolVersion: "2025-06-18" })
        ).result?.capabilities;
        assert.deepEqual(capabilities, {
          tools: { listChanged: true },
          resources: {},
        });
      } finally {
        client.stop();
      }
    },
  );

  it(
    "lists no tool and refuses a call of the tool while the marker does not exist",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const { client } = late("before");
      try {
        assert.deepEqual(await client.listedNames(), []);
        const refused = await client.callTool(LATE_TOOL, "too early");
        assert.equal(refused.result, undefined);
        assert.equal(refused.error?.message, `no tool ${LATE_TOOL} is listed`);
        await delay(QUIET_MS);
        assert.deepEqual(client.notifications, []);
      } finally {
        client.stop();
      }
    },
  );

  it(
    "lists the tool and answers its call once the marker appears, after one tools/list_changed notification",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const { client, marker } = late("after");
      try {
        assert.deepEqual(await client.listedNames(), []);
        writeFileSync(marker, "go");
        await client.listChangedSent();
        await delay(QUIET_MS);
        assert.deepEqual(client.notifications, [LIST_CHANGED]);
        assert.deepEqual(await client.listedNames(), [LATE_TOOL]);
        const answered = await client.callTool(LATE_TOOL, "late-ping");
        assert.deepEqual(answered.result, {
          content: [{ type: "text", text: "late-echo: late-ping" }],
        });
      } finally {
        client.stop();
      }
    },
  );

  it(
    "refuses a call of any other tool name after the marker appeared",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const { client, marker } = late("other");
      try {
        writeFileSync(marker, "go");
        await client.listChangedSent();
        const refused = await client.callTool("echo", "hi");
        assert.equal(refused.result, undefined);
        assert.equal(refused.error?.message, "no tool echo is listed");
      } finally {
        client.stop();
      }
    },
  );

  it(
    "logs each list, the marker sighting and the call in the order they happened",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const { client, marker, log } = late("log");
      try {
        await client.listedNames();
        await client.callTool(LATE_TOOL, "early");
        writeFileSync(marker, "go");
        await client.listChangedSent();
        await client.listedNames();
        await client.callTool(LATE_TOOL, "late");
      } finally {
        client.stop();
      }
      assert.deepEqual(
        readFileSync(log, "utf8")
          .split("\n")
          .filter((entry) => entry !== ""),
        ["list\t0", `refused\t${LATE_TOOL}`, "marker", "list\t1", "call\tlate"],
      );
    },
  );

  it(
    "keeps the tools of the plain server, and sends no notification, when only the marker path is set",
    { timeout: CASE_TIMEOUT_MS },
    async () => {
      const marker = join(scratch, "plain.marker");
      writeFileSync(marker, "go");
      const client = new Client({
        FAKE_LATE_MARKER: marker,
        FAKE_LATE_LOG: join(scratch, "plain.log"),
      });
      try {
        const capabilities = (
          await client.request("initialize", { protocolVersion: "2025-06-18" })
        ).result?.capabilities;
        assert.deepEqual(capabilities, { tools: {}, resources: {} });
        assert.deepEqual(await client.listedNames(), [
          "echo",
          "create_record",
          "list_records",
          "seal_record",
        ]);
        const answered = await client.callTool("echo", "plain");
        assert.deepEqual(answered.result, {
          content: [{ type: "text", text: "fake-echo: plain" }],
        });
        await delay(QUIET_MS);
        assert.deepEqual(client.notifications, []);
        assert.equal(existsSync(join(scratch, "plain.log")), false);
      } finally {
        client.stop();
      }
    },
  );
});
