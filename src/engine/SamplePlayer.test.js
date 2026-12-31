import { describe, it, expect, vi } from 'vitest';
import { SamplePlayer, variantOf } from './SamplePlayer.js';

const urls = {
  anak_dong_01: '1', anak_dong_02: '2', anak_tung_01: '3', anak_tung_02: '4', gong: '5',
};

/** Speler met nagebootst laden: per key zelf te beslissen wanneer hij binnen is. */
function makePlayer() {
  const p = new SamplePlayer();
  p.audioCtx = { state: 'running' };
  p._initCtx = () => {};
  p._warmup = () => {};
  p._trigger = vi.fn();
  p.instrumentPack = { samples: { variants: 2 }, sounds: { dong: {}, tung: {} } };
  p._instrumentUrls = urls;
  const release = {};
  p._fetchSample = vi.fn((key, url, target) => new Promise((resolve) => {
    release[key] = (ok = true) => { if (ok) target[key] = {}; resolve(); };
  }));
  return { p, release };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('SamplePlayer laden', () => {
  it('leest het opnamenummer uit de key', () => {
    expect(variantOf('anak_dong_03')).toBe(3);
    expect(variantOf('gong')).toBe(1);
  });

  it('haalt eerst van elke klank één opname op', async () => {
    const { p, release } = makePlayer();
    p.loadAll();
    expect(Object.keys(release).sort()).toEqual(['anak_dong_01', 'anak_tung_01', 'gong']);
    Object.values(release).forEach((r) => r());
    await p.waitForKit();
    await flush();
    expect(Object.keys(release)).toContain('anak_dong_02');
  });

  it('speelt een tik tijdens het laden alsnog, zonder dubbel te downloaden', async () => {
    const { p, release } = makePlayer();
    p.loadAll();
    p.play('dong', 'anak');
    expect(p._trigger).not.toHaveBeenCalled();
    release.anak_dong_01();
    await flush();
    expect(p._trigger).toHaveBeenCalledTimes(1);
    expect(p._fetchSample.mock.calls.filter(([k]) => k === 'anak_dong_01')).toHaveLength(1);
  });

  it('kiest alleen uit geladen opnames', () => {
    const { p } = makePlayer();
    p.buffers = { anak_dong_02: {} };
    for (let i = 0; i < 20; i++) p.play('dong', 'anak');
    expect(p._trigger.mock.calls.every(([k]) => k === 'anak_dong_02')).toBe(true);
    expect(p._trigger).toHaveBeenCalledTimes(20);
  });
});

describe('SamplePlayer geluidsklok', () => {
  const withCtx = (ctx) => { const p = new SamplePlayer(); p.audioCtx = ctx; return p; };

  it('ziet een lopende klok', async () => {
    let time = 0;
    expect(await withCtx({ state: 'running', get currentTime() { return time++; } }).clockRuns(200)).toBe(true);
  });

  it('blijft niet hangen op een resume() die nooit klaar is', async () => {
    const p = withCtx({ state: 'suspended', currentTime: 0, resume: () => new Promise(() => {}) });
    expect(await p.clockRuns(50)).toBe(false);
  });

  it('herkent een context die "running" zegt maar stilstaat', async () => {
    expect(await withCtx({ state: 'running', currentTime: 3 }).clockRuns(50)).toBe(false);
  });
});
