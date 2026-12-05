import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  LeaderboardIngestGuard,
  isValidIngestKey,
} from './leaderboard-ingest.guard';

/** Chave do coletor: sem variável = 503; chave errada/ausente = 401; certa = passa. */

const ctx = (headers: Record<string, unknown>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;

const guard = (key: string | undefined) =>
  new LeaderboardIngestGuard({ get: () => key } as any);

describe('LeaderboardIngestGuard', () => {
  it('503 quando LEADERBOARD_INGEST_KEY não está no ambiente', () => {
    expect(() =>
      guard(undefined).canActivate(ctx({ 'x-leaderboard-key': 'x' })),
    ).toThrow(ServiceUnavailableException);
    expect(() =>
      guard('   ').canActivate(ctx({ 'x-leaderboard-key': '' })),
    ).toThrow(ServiceUnavailableException);
  });

  it('401 sem header ou com chave errada', () => {
    expect(() => guard('segredo').canActivate(ctx({}))).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      guard('segredo').canActivate(ctx({ 'x-leaderboard-key': 'outro' })),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard('segredo').canActivate(ctx({ 'x-leaderboard-key': 'segredo2' })),
    ).toThrow(UnauthorizedException);
  });

  it('passa com a chave certa', () => {
    expect(
      guard('segredo').canActivate(ctx({ 'x-leaderboard-key': 'segredo' })),
    ).toBe(true);
    expect(
      guard('segredo').canActivate(ctx({ 'x-leaderboard-key': ['segredo'] })),
    ).toBe(true);
  });

  it('isValidIngestKey recusa tipos estranhos', () => {
    expect(isValidIngestKey(undefined, 'k')).toBe(false);
    expect(isValidIngestKey(123, 'k')).toBe(false);
    expect(isValidIngestKey('k', '')).toBe(false);
    expect(isValidIngestKey('k', 'k')).toBe(true);
  });
});
