import { describe, expect, it } from "vitest";
import { canCancel, cancelDeadline, cancelWindowFrom } from "./cancel-window";

const at = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 2, h, m));

describe("prazo para desmarcar", () => {
  const w = { on: true, hours: 2 };
  it("deixa desmarcar antes do prazo", () => expect(canCancel(at(15), at(12, 59), w)).toBe(true));
  it("não deixa desmarcar no prazo ou depois", () => {
    expect(canCancel(at(15), at(13), w)).toBe(false);
    expect(canCancel(at(15), at(14), w)).toBe(false);
  });
  it("desligado: pode até a hora do atendimento", () => {
    expect(canCancel(at(15), at(14, 59), { on: false, hours: 2 })).toBe(true);
    expect(canCancel(at(15), at(15), { on: false, hours: 2 })).toBe(false);
  });
  it("calcula o último momento", () => expect(cancelDeadline(at(15), { on: true, hours: 24 }).toISOString()).toBe("2026-11-01T15:00:00.000Z"));
  it("configuração estranha não quebra", () => {
    expect(cancelWindowFrom(true, "6")).toEqual({ on: true, hours: 6 });
    expect(cancelWindowFrom(true, "abc")).toEqual({ on: true, hours: 2 });
    expect(cancelWindowFrom(true, 500)).toEqual({ on: true, hours: 72 });
    expect(cancelWindowFrom(true, -3)).toEqual({ on: true, hours: 0 });
  });
});
