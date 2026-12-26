// Prazo para o cliente desmarcar pelo app (Recursos → "Prazo para desmarcar").
// A mesma regra está no banco, na função cancel_my_appointment (0016_cancel_window.sql).

export interface CancelWindow {
  on: boolean;
  /** Até quantas horas antes do horário o cliente ainda pode desmarcar pelo app. */
  hours: number;
}

export const DEFAULT_CANCEL_WINDOW: CancelWindow = { on: true, hours: 2 };
export const MAX_CANCEL_HOURS = 72;

/** Último momento em que o cliente ainda pode desmarcar. */
export function cancelDeadline(startsAt: Date, w: CancelWindow): Date {
  return new Date(startsAt.getTime() - (w.on ? w.hours : 0) * 3_600_000);
}

/** O cliente ainda pode desmarcar este horário pelo app? */
export function canCancel(startsAt: Date, now: Date, w: CancelWindow): boolean {
  return now < cancelDeadline(startsAt, w);
}

/** Lê a configuração salva (texto, número ou vazio) sem nunca quebrar. */
export function cancelWindowFrom(enabled: boolean, hours: unknown): CancelWindow {
  const h = Number(hours);
  return { on: enabled, hours: Number.isFinite(h) ? Math.min(MAX_CANCEL_HOURS, Math.max(0, Math.round(h))) : DEFAULT_CANCEL_WINDOW.hours };
}
