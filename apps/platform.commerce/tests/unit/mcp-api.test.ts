/**
 * The `/mcp` Code Mode namespace, without a sandbox or a binding.
 *
 * What matters about `app/mcp/api.ts` is what it refuses to let sandbox code
 * choose. Commerce trusts `meta.actor` and does no authorization of its own, so
 * these pin that the actor, the action and the idempotency key are minted on
 * the host, and that every argument is decoded against the procedure's
 * `OperatorRpcs` payload before it can reach Commerce.
 */
import { describe, expect, test } from "bun:test";

import {
  COMMERCE_TYPES,
  commerceFns,
  type CommerceClient,
  READS,
  WRITES,
} from "../../app/mcp/api.ts";
import type { OperatorActor } from "../../domain/Contracts.ts";

const actor: OperatorActor = { sub: "access:abc123", email: "op@example.com" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A client that records what it was called with and answers `{ ok: true }`. */
const recording = () => {
  const calls: { method: string; arg: unknown }[] = [];
  const client = new Proxy(
    {},
    {
      get: (_, method: string) => async (arg: unknown) => {
        calls.push({ method, arg });
        return { ok: true, value: null };
      },
    },
  ) as CommerceClient;
  return { calls, fns: commerceFns(client, actor) };
};

type Envelope = {
  input: Record<string, unknown>;
  meta: { actor: OperatorActor; requestId: string; idempotencyKey: string };
};

describe("the exposed surface", () => {
  test("every exposed method is implemented and documented to the model", () => {
    const { fns } = recording();
    for (const method of [...READS, ...WRITES]) {
      expect(typeof fns[method]).toBe("function");
      expect(COMMERCE_TYPES).toContain(`${method}(`);
    }
    expect(Object.keys(fns).sort()).toEqual([...READS, ...WRITES].sort());
  });

  test("deletion, publishing and media are not reachable", () => {
    const { fns } = recording();
    for (const method of ["deleteProduct", "publishProduct", "ingestProductMedia", "placeOrder"]) {
      expect(method in fns).toBe(false);
    }
  });
});

describe("reads", () => {
  test("carry the verified actor and the decoded input", async () => {
    const { calls, fns } = recording();
    await fns.listOrders({ status: "paid", limit: 10 });
    const [call] = calls;
    expect(call?.method).toBe("listOrders");
    const envelope = call?.arg as Envelope;
    expect(envelope.input).toEqual({ status: "paid", limit: 10 });
    expect(envelope.meta.actor).toEqual(actor);
    expect(envelope.meta.idempotencyKey).toBe(`${actor.sub}:listOrders:read`);
  });

  test("an actor smuggled into the arguments does not become the actor", async () => {
    const { calls, fns } = recording();
    await fns.getOrder({ orderNumber: "1001", actor: { sub: "someone-else", email: "x@y.z" } });
    const envelope = calls[0]?.arg as Envelope;
    expect(envelope.meta.actor).toEqual(actor);
    expect(envelope.input).toEqual({ orderNumber: "1001" });
  });

  test("ill-typed arguments are refused before Commerce is called", async () => {
    const { calls, fns } = recording();
    await expect(fns.getOrder({ orderNumber: 1001 })).rejects.toThrow(/getOrder: invalid/);
    await expect(fns.listOrders({ status: "lost" })).rejects.toThrow(/listOrders: invalid/);
    await expect(fns.getOrder(undefined)).rejects.toThrow(/getOrder: invalid/);
    expect(calls).toHaveLength(0);
  });

  test("orderTimeline takes the bare order number the surface types it with", async () => {
    const { calls, fns } = recording();
    await fns.orderTimeline({ orderNumber: "1001" });
    expect(calls[0]).toEqual({ method: "orderTimeline", arg: "1001" });
  });
});

describe("writes", () => {
  test("the idempotency key is namespaced by actor and action, and commandId stays out of the input", async () => {
    const { calls, fns } = recording();
    const commandId = "6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6";
    await fns.fulfillOrder({
      commandId,
      orderNumber: "1001",
      carrier: "Canada Post",
      trackingNumber: "TRK1",
    });
    const envelope = calls[0]?.arg as Envelope;
    expect(calls[0]?.method).toBe("fulfillOrder");
    expect(envelope.meta.actor).toEqual(actor);
    expect(envelope.meta.idempotencyKey).toBe(`${actor.sub}:fulfillOrder:${commandId}`);
    expect(envelope.input).toEqual({
      orderNumber: "1001",
      carrier: "Canada Post",
      trackingNumber: "TRK1",
    });
  });

  test("a missing commandId is minted, fresh per call", async () => {
    const { calls, fns } = recording();
    await fns.markDelivered({ orderNumber: "1001" });
    await fns.markDelivered({ orderNumber: "1001" });
    const [a, b] = calls.map((c) => (c.arg as Envelope).meta.idempotencyKey.split(":").at(-1));
    expect(a).toMatch(UUID);
    expect(b).toMatch(UUID);
    expect(a).not.toBe(b);
  });

  test("a non-UUID commandId is refused", async () => {
    const { calls, fns } = recording();
    await expect(fns.markDelivered({ orderNumber: "1001", commandId: "retry-1" })).rejects.toThrow(
      /commandId must be a UUID/,
    );
    expect(calls).toHaveLength(0);
  });

  test("the domain's own payload rules apply", async () => {
    const { calls, fns } = recording();
    // Only `paid` and `cancelled` may be set directly; `shipped` comes from fulfillOrder.
    await expect(fns.setOrderStatus({ orderNumber: "1001", status: "shipped" })).rejects.toThrow(
      /setOrderStatus: invalid/,
    );
    await expect(
      fns.fulfillOrder({ orderNumber: "1001", carrier: "", trackingNumber: "TRK1" }),
    ).rejects.toThrow(/fulfillOrder: invalid/);
    await expect(
      fns.adjustStock({ variantId: "v1", delta: 1.5, reason: "recount" }),
    ).rejects.toThrow(/adjustStock: invalid/);
    expect(calls).toHaveLength(0);
  });
});
