/**
 * THE CONSOLE'S MCP SURFACE, at `/mcp` on the operator hostname — Code Mode,
 * so ONE tool.
 *
 * Instead of a tool per procedure, the client gets `code`: it writes an async
 * arrow function against the typed `commerce.*` namespace in `api.ts`, and that
 * function runs in a throwaway Dynamic Worker. Listing the paid orders,
 * filtering them and pulling each one's timeline is one round trip and one
 * result, not thirty tool calls with every intermediate page in the model's
 * context.
 *
 * NOTHING HERE AUTHENTICATES. By the time a request reaches this module
 * `app/worker.ts` has already resolved a verified `OperatorActor` from the
 * Access assertion — the same gate, the same refusal of service tokens, as the
 * console itself. Access's managed OAuth is what lets an MCP client get that
 * assertion without a browser cookie: the client follows the
 * `WWW-Authenticate` that Access answers an unauthenticated `/mcp` with, the
 * person logs in once, and every later request arrives here carrying the
 * same `Cf-Access-Jwt-Assertion` a browser would.
 *
 * THE SANDBOX IS SEALED. `globalOutbound: null` makes `fetch()` and `connect()`
 * throw inside it, and it is handed no bindings. Its only effect on the world is
 * calling a `commerce.*` function, which executes on THIS side of the RPC
 * boundary, under the verified actor, after schema validation.
 */
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { toRpcAsync } from "alchemy/Cloudflare/Bridge";
import { z } from "zod";

import type { OperatorActor } from "../../domain/Contracts.ts";
import type CommerceWorker from "../../workers/Commerce.ts";
import type { OperatorEnv } from "../operator-env.ts";
import { COMMERCE_TYPES, commerceFns } from "./api.ts";

const SERVER_NAME = "somewhatintelligent-commerce";
const SERVER_VERSION = "0.1.0";
export const MCP_ROUTE = "/mcp";

/**
 * Below the executor's 60s default. The calls are D1 reads and single-row
 * writes over a service binding; a script that runs this long is looping, and
 * an MCP client gives up on a silent call well before a minute.
 */
const EXECUTION_TIMEOUT_MS = 30_000;

/** A result the model cannot read whole is a result it re-requests. */
const MAX_RESULT_CHARS = 60_000;

const INSTRUCTIONS = `The somewhatintelligent store's operator surface: the order book, the catalogue (read-only), and stock.

Call the \`code\` tool with an async arrow function. Inside it, \`commerce.*\` is the whole API. Return what you want to see — return a summary rather than every raw page when you can.

You are acting as the signed-in operator. Writes (setOrderStatus, fulfillOrder, markDelivered, recordExternalOrder, adjustStock) change the live store, notify nobody automatically beyond what the store itself does, and are recorded in the audit log under that operator. Read first, write second, and confirm a write with the person before running it.`;

const DESCRIPTION = `Run JavaScript against the store. Write an async arrow function that returns a JSON-serialisable value; \`console.log\` output is returned too. There is no network access — \`commerce.*\` is the only API.

${COMMERCE_TYPES}

Example: async () => { const r = await commerce.listOrders({ status: "paid" }); return r.ok ? r.value.orders.map(o => o.orderNumber) : r; }`;

const CODE_INPUT = z.object({
  code: z
    .string()
    .min(1)
    .describe("An async arrow function, e.g. `async () => { ... return result; }`."),
});

const text = (value: unknown, isError = false): CallToolResult => {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const clipped =
    body !== undefined && body.length > MAX_RESULT_CHARS
      ? `${body.slice(0, MAX_RESULT_CHARS)}\n… truncated at ${MAX_RESULT_CHARS} characters; return less.`
      : (body ?? "undefined");
  return { content: [{ type: "text", text: clipped }], ...(isError ? { isError: true } : {}) };
};

/** A fresh server per request: it closes over the request's actor, and concurrent requests must not share one. */
const createServer = (env: OperatorEnv, actor: OperatorActor): McpServer => {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );
  const executor = new DynamicWorkerExecutor({
    loader: env.LOADER,
    timeout: EXECUTION_TIMEOUT_MS,
    globalOutbound: null,
  });
  const fns = commerceFns(toRpcAsync<typeof CommerceWorker>(env.COMMERCE), actor);

  server.registerTool(
    "code",
    { description: DESCRIPTION, inputSchema: CODE_INPUT },
    async ({ code }) => {
      /**
       * `execute` never throws by contract — a sandbox fault, a timeout and an
       * error thrown by a `commerce.*` call all come back in `error`. A tool
       * failure belongs in the result with `isError`, never as a JSON-RPC
       * error: a protocol error is invisible to the model, so it cannot fix
       * its code and try again.
       */
      const outcome = await executor.execute(code, [
        { name: "commerce", fns: fns as Record<string, (...args: unknown[]) => Promise<unknown>> },
      ]);
      const logs = outcome.logs?.length ? { logs: outcome.logs } : {};
      if (outcome.error !== undefined) {
        console.log(`commerce.mcp.code.error actor=${actor.sub} — ${outcome.error}`);
        return text({ error: outcome.error, ...logs }, true);
      }
      return text({ result: outcome.result ?? null, ...logs });
    },
  );

  return server;
};

export type McpRequestHandler = (
  request: Request,
  env: OperatorEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/**
 * Host and Origin pinned to the hostname the request arrived on — the
 * stateless handler's defaults are localhost-only, which would refuse the
 * deployed hostname. A Host the zone does not route never reaches the Worker,
 * so this cannot be widened by a forged header.
 */
export const serveMcp = (
  request: Request,
  env: OperatorEnv,
  ctx: ExecutionContext,
  actor: OperatorActor,
): Promise<Response> => {
  const hostname = new URL(request.url).hostname;
  const handler = createMcpHandler(() => createServer(env, actor), {
    route: MCP_ROUTE,
    allowedHostnames: [hostname],
    allowedOriginHostnames: [hostname],
  });
  return handler(request, env, ctx);
};
