import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { CODE, makePackage, makeHistoryEntry, status } = require("./fixtures");
const { normalizeTrackingCode, buildTracking, statusOf, MAX_EVENTS } = require("../lib/tracking");

const NOW = new Date("2026-12-07T12:00:00Z");

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("normalizeTrackingCode", () => {
  it("upper-cases and drops spaces", () => {
    expect(normalizeTrackingCode(" am 1007 5035 94lg ")).toBe(CODE);
    expect(normalizeTrackingCode("KIF511LG3LGGA3U8G28B4200NA")).toBe("KIF511LG3LGGA3U8G28B4200NA");
  });

  it("refuses empty or implausible input with BAD_INPUT", () => {
    for (const bad of ["", "  ", "ab12", "código?!", "x/y/z123", "x".repeat(60), null]) {
      expect(thrown(() => normalizeTrackingCode(bad)).code).toBe("BAD_INPUT");
    }
  });
});

describe("statusOf", () => {
  it.each([
    [1, "label_created"],
    [2, "cancelled"],
    [5, "delivered"],
    [6, "delivery_failed"],
    [7, "returned"],
    [9, "lost"],
    [10, "awaiting_pickup"],
    [11, "in_transit"],
    [18, "delivery_failed"],
    [19, "damaged"],
    [22, "needs_store_action"],
    [24, "held"],
    [31, "exception"],
    [999, "in_transit"],
    [undefined, "in_transit"],
  ])("%s → %s", (code, expected) => {
    expect(statusOf(code)).toBe(expected);
  });
});

describe("buildTracking", () => {
  it("returns status, history newest first and the expected delivery", () => {
    const r = buildTracking(CODE, { packages: [makePackage()] }, { now: NOW });
    expect(r.trackingCode).toBe(CODE);
    expect(r.carrier).toBe("Loggi");
    expect(r.status).toBe("in_transit");
    expect(r.statusLabel).toBe("Em rota");
    expect(r.location).toBe("Campinas/SP");
    expect(r.expectedDelivery).toBe("2026-12-08");
    expect(r.delivered).toBe(false);
    expect(r.events.map((e) => e.label)).toEqual(["Em rota", "Chegou em uma base", "Coletado"]);
    expect(r.tracking.isStale).toBe(false);
    expect(r.summary).toContain("Em rota");
    expect(r.summary).toContain("2026-12-08");
  });

  it("never returns the receiver, their document, proof links or the pickup driver", () => {
    const delivered = makePackage({
      status: status(5, "Entregue", "O pacote chegou ao destino final.", "2026-12-06T15:00:00Z"),
      trackingHistory: [makeHistoryEntry(5, "Entregue", "2026-12-06T15:00:00Z")],
    });
    const text = JSON.stringify(buildTracking(CODE, { packages: [delivered] }, { now: NOW }));
    for (const secret of ["Maria", "123456789-01", "CONCIERGE", "sig.png", "Caprio", "ABC4E67", "KIF511"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reports a delivery and drops the expected date", () => {
    const pkg = makePackage({
      status: status(5, "Entregue", "O pacote chegou ao destino final.", "2026-12-06T15:00:00Z"),
      trackingHistory: [
        makeHistoryEntry(14, "Coletado", "2026-12-04T09:00:00Z"),
        makeHistoryEntry(5, "Entregue", "2026-12-06T15:00:00Z"),
      ],
    });
    const r = buildTracking(CODE, { packages: [pkg] }, { now: NOW });
    expect(r.delivered).toBe(true);
    expect(r.deliveredAt).toBe("2026-12-06T15:00:00Z");
    expect(r.expectedDelivery).toBeUndefined();
    expect(r.summary).toContain("Delivered on 2026-12-06T15:00:00Z");
  });

  it("flags stale parcels from the store's threshold", () => {
    const pkg = makePackage({
      status: status(17, "Chegou em uma base", "Tudo certo.", "2026-11-25T08:00:00Z"),
      trackingHistory: [
        makeHistoryEntry(14, "Coletado", "2026-11-24T09:00:00Z"),
        makeHistoryEntry(17, "Chegou em uma base", "2026-11-25T08:00:00Z"),
      ],
    });
    const r = buildTracking(CODE, { packages: [pkg] }, { now: NOW });
    expect(r.tracking.isStale).toBe(true);
    expect(r.summary).toMatch(/No movement for 12 days/);
  });

  it("passes on an open action and tells the agent to hand off", () => {
    const pkg = makePackage({
      status: status(22, "Aguardando ação do remetente", "O pacote está parado.", "2026-12-06T10:00:00Z", {
        actionRequired: {
          reasonLabel: "Problemas no endereço",
          reasonDescription: "cidade não é compatível com o CEP",
        },
      }),
    });
    const r = buildTracking(CODE, { packages: [pkg] }, { now: NOW });
    expect(r.status).toBe("needs_store_action");
    expect(r.actionRequired).toEqual({
      label: "Problemas no endereço",
      description: "cidade não é compatível com o CEP",
    });
    expect(r.summary).toMatch(/hand off to the store team/);
  });

  it("shows the Correios agency for a parcel waiting for pickup", () => {
    const pkg = makePackage({
      status: status(10, "Retirar nos correios", "Disponível na agência.", "2026-12-06T10:00:00Z", {
        pickupAgency: {
          address: "RUA ANTONIO LEITE DE GOIS, S/N",
          city: "Imaculada",
          state: "PB",
          postalCode: "58745971",
        },
      }),
    });
    const r = buildTracking(CODE, { packages: [pkg] }, { now: NOW });
    expect(r.status).toBe("awaiting_pickup");
    expect(r.pickupAgency.city).toBe("Imaculada");
    expect(r.summary).toContain("Correios agency RUA ANTONIO LEITE DE GOIS, S/N, Imaculada, PB");
  });

  it("uses the current status when there is no history and caps long histories", () => {
    const bare = buildTracking(CODE, { packages: [makePackage({ trackingHistory: [] })] }, { now: NOW });
    expect(bare.eventCount).toBe(1);
    expect(bare.lastEvent.label).toBe("Em rota");

    const many = Array.from({ length: 30 }, (_, i) =>
      makeHistoryEntry(17, "Chegou em uma base", new Date(Date.UTC(2026, 11, 1, i)).toISOString()),
    );
    const r = buildTracking(CODE, { packages: [makePackage({ trackingHistory: many })] }, { now: NOW });
    expect(r.eventCount).toBe(30);
    expect(r.events).toHaveLength(MAX_EVENTS);
  });

  it("lists several parcels under one code", () => {
    const r = buildTracking(CODE, { packages: [makePackage(), makePackage()] }, { now: NOW });
    expect(r.packageCount).toBe(2);
    expect(r.packages).toHaveLength(2);
    expect(r.summary).toMatch(/^2 Loggi parcels/);
  });

  it("answers NOT_FOUND for a 404 or an empty list, without calling it lost", () => {
    for (const raw of [null, { packages: [] }]) {
      const err = thrown(() => buildTracking(CODE, raw, { now: NOW }));
      expect(err.code).toBe("NOT_FOUND");
      expect(err.message).toMatch(/Do not say the parcel is lost/);
    }
  });
});
