import { PRESET_REBUILD_WINDOW_MS, TrackerWalletsService } from './tracker-wallets.service';

/**
 * Importar KOLs em lote emite um evento de "preset mudou" por KOL. Cada
 * reconstrução relê o preset, reescreve `TrackerWallet` e re-registra webhooks,
 * então os eventos de uma mesma janela têm que virar UMA reconstrução.
 */
describe('TrackerWalletsService — mudanças do preset em rajada', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function make() {
    const service = new TrackerWalletsService({} as any, { emit: jest.fn() } as any);
    const rebuild = jest.spyOn(service, 'rebuild').mockResolvedValue();
    return { service, rebuild };
  }

  it('500 eventos na mesma janela = 1 reconstrução', () => {
    const { service, rebuild } = make();
    for (let i = 0; i < 500; i++) service.onPresetChanged();
    expect(rebuild).not.toHaveBeenCalled();
    jest.advanceTimersByTime(PRESET_REBUILD_WINDOW_MS);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('a janela conta do PRIMEIRO evento: um lote longo reconstrói durante, não só no fim', () => {
    const { service, rebuild } = make();
    // Um evento por segundo, por 35 s (mais que três janelas).
    for (let s = 0; s < 35; s++) {
      service.onPresetChanged();
      jest.advanceTimersByTime(1000);
    }
    expect(rebuild).toHaveBeenCalledTimes(3);
  });

  it('não reconstrói depois de o módulo ser destruído', () => {
    const { service, rebuild } = make();
    service.onPresetChanged();
    service.onModuleDestroy();
    jest.advanceTimersByTime(PRESET_REBUILD_WINDOW_MS * 2);
    expect(rebuild).not.toHaveBeenCalled();
  });
});
