import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { makeEvent, makeTracking } = require("./fixtures");
const {
  normalizeTrackingNumber,
  buildTracking,
  eventStatus,
  MAX_EVENTS,
} = require("../lib/tracking");

const CODE = "AA123456789BR";
const NOW = new Date("2026-12-03T12:00:00-03:00");
const SERVICE = { carrier: "Correios", service: "SEDEX", serviceCode: "03220" };

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("normalizeTrackingNumber", () => {
  it("upper-cases and drops spaces", () => {
    expect(normalizeTrackingNumber(" aa 123 456 789 br ")).toBe(CODE);
    expect(normalizeTrackingNumber("1234567890")).toBe("1234567890");
    expect(normalizeTrackingNumber("JAD-2026/001")).toBe("JAD-2026/001");
  });

  it("refuses empty or implausible input with BAD_INPUT", () => {
    for (const bad of ["", "   ", "ab", "código?!", "x".repeat(60), null]) {
      expect(thrown(() => normalizeTrackingNumber(bad)).code).toBe("BAD_INPUT");
    }
  });
});

describe("eventStatus", () => {
  it.each([
    ["Objeto entregue ao destinatário", "delivered"],
    ["Entrega realizada", "delivered"],
    ["Objeto saiu para entrega ao destinatário", "out_for_delivery"],
    ["Objeto aguardando retirada no endereço indicado", "awaiting_pickup"],
    ["Objeto não entregue - destinatário ausente", "delivery_failed"],
    ["Tentativa de entrega não efetuada", "delivery_failed"],
    ["Objeto devolvido ao remetente", "returned"],
    ["Objeto entregue ao remetente", "returned"],
    ["Objeto entregue ao REMETENTE em Curitiba / PR", "returned"],
    ["Objeto em trânsito - por favor aguarde", "in_transit"],
    ["Objeto postado", "in_transit"],
    [undefined, "in_transit"],
  ])("%s → %s", (description, status) => {
    expect(eventStatus(description)).toBe(status);
  });
});

describe("buildTracking", () => {
  it("sorts events newest first and reports the delivery", () => {
    const raw = makeTracking(CODE, [
      makeEvent({ EventDateTime: "2026-11-28T09:00:00", EventDescription: "Objeto postado" }),
      makeEvent({
        EventDateTime: "2026-12-02T15:30:00",
        EventDescription: "Objeto entregue ao destinatário",
        EventLocation: "SAO PAULO/SP",
      }),
      makeEvent({ EventDateTime: "2026-11-30T08:00:00" }),
    ]);
    const r = buildTracking(CODE, raw, SERVICE, { now: NOW });
    expect(r.status).toBe("delivered");
    expect(r.delivered).toBe(true);
    expect(r.deliveredAt).toBe("2026-12-02T15:30:00-03:00");
    expect(r.events.map((e) => e.timestamp)).toEqual([
      "2026-12-02T15:30:00-03:00",
      "2026-11-30T08:00:00-03:00",
      "2026-11-28T09:00:00-03:00",
    ]);
    expect(r.lastEvent.location).toBe("SAO PAULO/SP");
    expect(r.carrier).toBe("Correios");
    expect(r.service).toBe("SEDEX");
    expect(r.trackingUrl).toBe(`https://rastreamento.example/${CODE}`);
    expect(r.tracking.isStale).toBe(false);
    expect(r.summary).toMatch(/Delivered on 2026-12-02/);
  });

  it("flags a parcel that has not moved for longer than the threshold", () => {
    const raw = makeTracking(CODE, [
      makeEvent({ EventDateTime: "2026-11-20T09:00:00", EventDescription: "Objeto postado" }),
      makeEvent({ EventDateTime: "2026-11-21T09:00:00" }),
    ]);
    const r = buildTracking(CODE, raw, SERVICE, { now: NOW });
    expect(r.status).toBe("in_transit");
    expect(r.delivered).toBe(false);
    expect(r.tracking.isStale).toBe(true);
    expect(r.tracking.daysSinceLastUpdate).toBe(12);
    expect(r.summary).toMatch(/No movement for 12 days/);
  });

  it("says what to do for a failed delivery and a return, without calling them stale", () => {
    const failed = buildTracking(
      CODE,
      makeTracking(CODE, [
        makeEvent({
          EventDateTime: "2026-11-01T09:00:00",
          EventDescription: "Destinatário ausente",
        }),
      ]),
      SERVICE,
      { now: NOW },
    );
    expect(failed.status).toBe("delivery_failed");
    expect(failed.summary).toMatch(/could not deliver/);
    const returned = buildTracking(
      CODE,
      makeTracking(CODE, [makeEvent({ EventDescription: "Objeto devolvido ao remetente" })]),
      SERVICE,
      { now: NOW },
    );
    expect(returned.status).toBe("returned");
    expect(returned.summary).toMatch(/returned to the store/);
  });

  it("keeps an unreadable date as rawTimestamp instead of dropping it", () => {
    const r = buildTracking(
      CODE,
      makeTracking(CODE, [makeEvent({ EventDateTime: "ontem às 10h" })]),
      SERVICE,
      { now: NOW },
    );
    expect(r.lastEvent.timestamp).toBeUndefined();
    expect(r.lastEvent.rawTimestamp).toBe("ontem às 10h");
    expect(r.tracking.isStale).toBe(false);
  });

  it("caps the history and reports the full count", () => {
    const events = Array.from({ length: 30 }, (_, i) =>
      makeEvent({
        EventDateTime: `2026-12-01T${String(i % 24).padStart(2, "0")}:${String(i).padStart(2, "0")}:00`,
      }),
    );
    const r = buildTracking(CODE, makeTracking(CODE, events), SERVICE, { now: NOW });
    expect(r.eventCount).toBe(30);
    expect(r.events).toHaveLength(MAX_EVENTS);
  });

  it("answers NOT_FOUND for empty tracking, with Frenet's message, and never says lost", () => {
    for (const raw of [
      makeTracking(CODE, [], { ErrorMessage: "Objeto não encontrado na base" }),
      makeTracking(CODE, null),
      null,
    ]) {
      const err = thrown(() => buildTracking(CODE, raw, SERVICE, { now: NOW }));
      expect(err.code).toBe("NOT_FOUND");
      expect(err.message).toMatch(/Do not say the parcel is lost/);
      expect(err.details.trackingCode).toBe(CODE);
    }
    const err = thrown(() =>
      buildTracking(
        CODE,
        makeTracking(CODE, [], { ErrorMessage: "Objeto não encontrado" }),
        SERVICE,
      ),
    );
    expect(err.details.frenetMessage).toBe("Objeto não encontrado");
  });
});
