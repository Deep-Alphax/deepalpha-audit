/**
 * Ritmo de requisições AIMD (o mesmo princípio do controle de congestionamento
 * do TCP): sobe 1/min a cada sucesso até o teto; num 429 corta pela metade e
 * pausa pelo tempo pedido. Converge para logo abaixo do limite real do
 * provedor sem saber qual é — o da pump.fun não é documentado.
 */
export class RateGovernor {
  private rate: number;
  private pausedUntil = 0;

  constructor(private readonly opts: { startPerMin: number; minPerMin: number; maxPerMin: number }) {
    this.rate = opts.startPerMin;
  }

  get perMinute(): number {
    return Math.round(this.rate * 10) / 10;
  }

  onSuccess(): void {
    // +1/min a cada ~minuto de sucessos (incremento por requisição = 1/rate).
    this.rate = Math.min(this.opts.maxPerMin, this.rate + 1 / this.rate);
  }

  /**
   * Teto da pausa por 429. A pump.fun manda `Retry-After` de janela fixa e
   * ESCALA a punição para quem insiste (medido: 7 requisições → 600s). Por
   * isso o pedido é respeitado integralmente; o teto só protege contra um
   * valor absurdo (horas) travar o polling para sempre.
   */
  static readonly MAX_PAUSE_MS = 15 * 60_000;

  onRateLimited(pauseMs: number, now = Date.now()): void {
    this.rate = Math.max(this.opts.minPerMin, this.rate / 2);
    const pause = Math.min(Math.max(pauseMs, 0), RateGovernor.MAX_PAUSE_MS);
    this.pausedUntil = Math.max(this.pausedUntil, now + pause);
  }

  /** Segundos restantes de pausa (status do admin). */
  pausedForSec(now = Date.now()): number {
    return Math.max(0, Math.ceil((this.pausedUntil - now) / 1000));
  }

  /** Espera até o próximo passo (respeita a pausa do 429). */
  nextDelayMs(now = Date.now()): number {
    const base = 60_000 / this.rate;
    return Math.max(base, this.pausedUntil - now);
  }
}
