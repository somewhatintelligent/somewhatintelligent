/**
 * THE `commerce.*` NAMESPACE the Code Mode sandbox sees, and the only door it
 * has. Each entry runs HERE, in the console worker, never in the sandbox: the
 * sandbox holds no binding and no network, and reaches Commerce only by asking
 * the host to call one of these by name.
 *
 * WHY THIS IS THE DANGEROUS FILE. Commerce trusts `meta.actor` and does no
 * authorization of its own (see `workers/Commerce.ts`), and the console's
 * server functions are typed pass-throughs whose validators are identity
 * casts — fine for a React form, not for arguments a model wrote. So every
 * argument is decoded against the SAME `OperatorRpcs` payload schema the
 * domain declares for that procedure before anything crosses the binding, and
 * the envelope is minted here from the actor the boundary verified. Sandbox
 * code chooses the input; it cannot choose the actor, the action, or the
 * idempotency key.
 *
 * DELIBERATELY NARROW: the order book, catalogue reads, and stock adjustment.
 * Publishing, deletion, media and catalogue edits stay in the console, where a
 * person is looking at the impact report before confirming.
 */
import type { toRpcAsync } from "alchemy/Cloudflare/Bridge";
import * as Schema from "effect/Schema";

import { deriveIdempotencyKey, type OperatorActor } from "../../domain/Contracts.ts";
import type * as C from "../../domain/Contracts.ts";
import { OperatorRpcs } from "../../domain/Rpc.ts";
import type CommerceWorker from "../../workers/Commerce.ts";

export type CommerceClient = ReturnType<typeof toRpcAsync<typeof CommerceWorker>>;

/** The procedures exposed, split by whether they write. Order is the order they are documented in. */
export const READS = [
  "listOrders",
  "getOrder",
  "orderTimeline",
  "fulfillmentDemand",
  "listProducts",
  "getProduct",
] as const;

export const WRITES = [
  "setOrderStatus",
  "fulfillOrder",
  "markDelivered",
  "recordExternalOrder",
  "adjustStock",
] as const;

export type MethodName = (typeof READS)[number] | (typeof WRITES)[number];

/** Same rule `operatorCall` enforces for the browser: the key is namespaced, so a junk one collides with itself. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Decode one sandbox argument against the procedure's declared payload.
 *
 * `payloadSchema` is typed `Schema.Top` off the group's map, so the decoded
 * value is cast to the Contracts input type at each call site below — the
 * schema and that type are the same declaration seen from two sides, which is
 * what `domain/Contracts.ts` derives its DTOs from in the first place.
 */
const decode = (method: MethodName, args: unknown): Record<string, unknown> => {
  const rpc = OperatorRpcs.requests.get(method);
  if (rpc === undefined) throw new Error(`${method}: no such procedure in OperatorRpcs`);
  try {
    return Schema.decodeUnknownSync(rpc.payloadSchema as Schema.Codec<Record<string, unknown>>)(
      args ?? {},
    );
  } catch (cause) {
    throw new Error(
      `${method}: invalid arguments — ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
};

/**
 * Split the caller's `commandId` off a write's arguments.
 *
 * OPTIONAL for the sandbox, where the browser must always send one: a model
 * writing a one-shot script has no retry loop to keep a key stable across, so
 * a fresh one per call is the honest default. Supplying one is how a script
 * that might be re-run makes the write replay instead of repeating.
 */
const withCommand = (method: MethodName, args: unknown) => {
  const raw = (args ?? {}) as Record<string, unknown>;
  const commandId = raw["commandId"] ?? crypto.randomUUID();
  if (typeof commandId !== "string" || !UUID.test(commandId)) {
    throw new Error(`${method}: commandId must be a UUID, got ${JSON.stringify(commandId)}`);
  }
  const { commandId: _, ...input } = decode(method, { ...raw, commandId });
  return { commandId, input };
};

const readMeta = (actor: OperatorActor, action: string): C.OperatorMeta => ({
  actor,
  requestId: crypto.randomUUID(),
  idempotencyKey: `${actor.sub}:${action}:read`,
});

/**
 * The action names match the console's server functions exactly, so the audit
 * ledger reads the same whichever surface a person used. The commandId is a
 * fresh UUID either way, so the two cannot collide.
 */
const writeCall = <T>(actor: OperatorActor, action: string, commandId: string, input: T) => ({
  input,
  meta: {
    actor,
    requestId: crypto.randomUUID(),
    idempotencyKey: deriveIdempotencyKey(actor.sub, action, commandId),
  },
});

export type CommerceFns = Record<MethodName, (args?: unknown) => Promise<unknown>>;

export const commerceFns = (client: CommerceClient, actor: OperatorActor): CommerceFns => ({
  listOrders: async (args) =>
    client.listOrders({
      input: decode("listOrders", args) as C.OrderListInput,
      meta: readMeta(actor, "listOrders"),
    }),

  getOrder: async (args) =>
    client.getOrder({
      input: decode("getOrder", args) as { orderNumber: string },
      meta: readMeta(actor, "getOrder"),
    }),

  orderTimeline: async (args) =>
    client.orderTimeline((decode("orderTimeline", args) as { orderNumber: string }).orderNumber),

  fulfillmentDemand: async () =>
    client.fulfillmentDemand({ input: {}, meta: readMeta(actor, "fulfillmentDemand") }),

  listProducts: async (args) =>
    client.listProducts({
      input: decode("listProducts", args) as C.ListProductsInput,
      meta: readMeta(actor, "listProducts"),
    }),

  getProduct: async (args) =>
    client.getProduct({
      input: decode("getProduct", args) as { productId: string },
      meta: readMeta(actor, "getProduct"),
    }),

  setOrderStatus: async (args) => {
    const { commandId, input } = withCommand("setOrderStatus", args);
    return client.setOrderStatus(
      writeCall(actor, "setOrderStatus", commandId, input as unknown as C.SetOrderStatusInput),
    );
  },

  fulfillOrder: async (args) => {
    const { commandId, input } = withCommand("fulfillOrder", args);
    return client.fulfillOrder(
      writeCall(actor, "fulfillOrder", commandId, input as unknown as C.FulfillOrderInput),
    );
  },

  markDelivered: async (args) => {
    const { commandId, input } = withCommand("markDelivered", args);
    return client.markDelivered(
      writeCall(actor, "markDelivered", commandId, input as unknown as { orderNumber: string }),
    );
  },

  recordExternalOrder: async (args) => {
    const { commandId, input } = withCommand("recordExternalOrder", args);
    return client.recordExternalOrder(
      writeCall(
        actor,
        "recordExternalOrder",
        commandId,
        input as unknown as C.RecordExternalOrderInput,
      ),
    );
  },

  adjustStock: async (args) => {
    const { commandId, input } = withCommand("adjustStock", args);
    return client.adjustStock(
      writeCall(actor, "adjustStock", commandId, input as unknown as C.AdjustStockInput),
    );
  },
});

/**
 * What the model reads before it writes a line. Hand-written rather than
 * generated, because the useful part is the prose — which transitions are
 * legal, what money is denominated in — and a JSON-Schema dump carries none of
 * it. `tests/unit/mcp-api.test.ts` pins that every exposed method is declared
 * here, so the list cannot drift from `commerceFns`.
 */
export const COMMERCE_TYPES = `
/** Every write and most reads answer a result envelope; check \`ok\` before using \`value\`. */
type Result<T> = { ok: true; value: T } | { ok: false; error: string; message?: string };

type OrderStatus = "pending" | "paid" | "shipped" | "delivered" | "cancelled";
type Market = "CA" | "US";
/** All money is integer minor units (cents) in the order's \`currency\`. Times are epoch milliseconds. */
type Cents = number;

interface ShippingAddress {
  name: string; line1: string; line2?: string; city: string; region: string;
  postal: string; country: "CA" | "US"; phone?: string;
}
interface OrderSummary {
  orderNumber: string; email: string; shipName: string | null; totalCents: Cents;
  status: OrderStatus; paymentStatus: string; createdAt: number;
}
interface OrderLine {
  productId: string; variantId: string; preorder: boolean; expectedShipAt: number | null;
  title: string; size: string; unitPriceCents: Cents; quantity: number;
}
interface OrderDetail {
  orderId: string; orderNumber: string; email: string; receiptEmail: string | null;
  status: OrderStatus; paymentStatus: string;
  externalPayment: { method: string; reference: string | null } | null;
  subtotalCents: Cents; shippingCents: Cents; taxCents: Cents; totalCents: Cents;
  currency: string; refundedCents: Cents; shipping: ShippingAddress | null;
  carrier: string | null; trackingNumber: string | null; fulfillmentNote: string | null;
  shippedAt: number | null; deliveredAt: number | null; createdAt: number; items: OrderLine[];
}
interface TimelineEntry {
  at: number; source: "operator" | "customer" | "payment"; action: string;
  actor: string | null; outcome: string; detail: string | null;
}

/**
 * Writes accept an optional \`commandId\` (a UUID). Omit it and each call is a new
 * command; pass the same one again and the write replays instead of repeating.
 */
interface Command { commandId?: string }

declare const commerce: {
  /** One page of the order book, newest first. Follow \`nextCursor\` for more. Default limit 24, max 100. */
  listOrders(args?: { status?: OrderStatus | "all"; limit?: number; cursor?: string }):
    Promise<Result<{ orders: OrderSummary[]; nextCursor: string | null }>>;
  /** One order by its order number (as listOrders returns it). */
  getOrder(args: { orderNumber: string }): Promise<Result<OrderDetail>>;
  /** Every operator action and payment event on one order, merged and ordered. */
  orderTimeline(args: { orderNumber: string }): Promise<Result<TimelineEntry[]>>;
  /** All paid-but-unshipped demand, aggregated per variant: what to pack. */
  fulfillmentDemand(): Promise<Result<{ orderCount: number; unitCount: number;
    lines: Omit<OrderLine, "unitPriceCents">[] }>>;
  /** Catalogue page (drafts and status). */
  listProducts(args?: { status?: "draft" | "active" | "unavailable" | "archived" | "all"; limit?: number; cursor?: string }):
    Promise<Result<{ products: unknown[]; nextCursor: string | null }>>;
  /** One product with its variants, stock, releases and media. */
  getProduct(args: { productId: string }): Promise<Result<unknown>>;

  /** Only \`paid\` and \`cancelled\` may be set directly; Commerce refuses illegal transitions. */
  setOrderStatus(args: Command & { orderNumber: string; status: "paid" | "cancelled" }): Promise<Result<OrderDetail>>;
  /** Mark a PAID order shipped. Refused with \`payment_incomplete\` if it is not paid. */
  fulfillOrder(args: Command & { orderNumber: string; carrier: string; trackingNumber: string; note?: string }):
    Promise<Result<OrderDetail>>;
  /** Mark a shipped order delivered. */
  markDelivered(args: Command & { orderNumber: string }): Promise<Result<OrderDetail>>;
  /** Write in an order paid outside checkout (e-transfer, cash, terminal). Reserves stock like a checkout. */
  recordExternalOrder(args: Command & {
    market: Market; email: string; shipping: ShippingAddress;
    items: { variantId: string; quantity: number; unitPriceCents: Cents }[];
    shippingCents: Cents; taxCents: Cents; payment: { method: string; reference?: string };
  }): Promise<Result<{ orderNumber: string; totalCents: Cents; currency: string }>>;
  /** Move a variant's stock by a guarded relative delta. \`reason\` is recorded in the audit log. */
  adjustStock(args: Command & { variantId: string; delta: number; reason: string }): Promise<Result<{ stock: number }>>;
};
`.trim();
