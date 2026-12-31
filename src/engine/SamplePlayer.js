/**
 * SamplePlayer — laadt sample-buffers en speelt ze af met random variatie.
 *
 * Pack-driven: configuratie (welke tracks, welke sounds, welke sample-paden,
 * welke combos) komt uit een InstrumentPack en optioneel een VoicePack die
 * vooraf via `setInstrumentPack()` / `setVoicePack()` worden gezet.
 *
 * De klassieke API blijft hetzelfde:
 *   - playSlot(topSymbol, bottomSymbol, track, when, gain, accT, accB)
 *   - play(symbol, track, when, gain)
 *   - playGong(when)
 *   - setSampleSet('kendang' | 'vox')
 *   - loadAll(), waitForVox()
 *
 * `SYMBOL_TO_SOUND` en `DEFAULT_SOUND_SETTINGS` worden nog steeds geëxporteerd
 * voor SettingsPanel / App.jsx — deze worden in een latere stap vervangen door
 * een pack-aware UI.
 */

import { errorLog } from '../utils/errorLog.js';
import { packRegistry } from './PackRegistry.js';

// ----- Sound settings: per-track (gain + pitch per geluid per track) ---------
//
// Schema:
//   {
//     tracks: { <trackId>: { <soundId>: { gain, pitch } } },
//     aux:    { <auxId>:   { gain, pitch } }
//   }
//
// De default-waarden hieronder zijn de Sunda-kendang baseline; bij wisseling
// van instrumentPack genereert buildDefaultSoundSettings() een nieuwe basis.

const PER_SOUND_DEFAULT = { gain: 3.0, pitch: 1.0 };

const SUNDA_TRACK_SOUNDS = {
  anak:   ['tung', 'dong', 'ting', 'det', 'dededet', 'pling', 'pang', 'ping', 'pong', 'plak', 'pak', 'peung'],
  indung: ['tung', 'dong', 'ting', 'det', 'dededet',          'pang', 'ping', 'pong', 'plak', 'pak', 'peung'],
};

const buildSundaDefaults = () => {
  const tracks = {};
  for (const [t, sounds] of Object.entries(SUNDA_TRACK_SOUNDS)) {
    tracks[t] = Object.fromEntries(sounds.map(s => [s, { ...PER_SOUND_DEFAULT }]));
  }
  return { tracks, aux: { gong: { ...PER_SOUND_DEFAULT } } };
};

export const DEFAULT_SOUND_SETTINGS = buildSundaDefaults();

/** Bouw default-settings uit een geladen instrumentPack (track.sounds.defaults). */
export const buildDefaultSoundSettings = (instrumentPack) => {
  if (!instrumentPack?.tracks) return buildSundaDefaults();
  const tracks = {};
  for (const t of instrumentPack.tracks) {
    tracks[t.id] = {};
    for (const sid of t.soundIds || []) {
      const def = instrumentPack.sounds?.[sid]?.defaults || PER_SOUND_DEFAULT;
      tracks[t.id][sid] = { ...def };
    }
  }
  const aux = {};
  if (instrumentPack.auxiliary) {
    for (const [auxId, auxDef] of Object.entries(instrumentPack.auxiliary)) {
      aux[auxId] = { ...(auxDef.defaults || PER_SOUND_DEFAULT) };
    }
  }
  return { tracks, aux };
};

/**
 * Migreer oude flat-shape sound-settings naar nieuwe per-track shape.
 * Idempotent. De legacy waarden gaan naar elke track (anak + indung) zodat
 * de gebruiker ze daarna apart kan bijstellen.
 */
export const migrateSoundSettings = (s) => {
  if (s && typeof s === 'object' && s.tracks) return s; // al nieuwe shape
  const base = buildSundaDefaults();
  if (!s || typeof s !== 'object') return base;
  const aux = { ...base.aux };
  if (s.gong && typeof s.gong === 'object') aux.gong = { ...PER_SOUND_DEFAULT, ...s.gong };
  const tracks = {};
  for (const trackId of Object.keys(base.tracks)) {
    tracks[trackId] = { ...base.tracks[trackId] };
    for (const sid of Object.keys(base.tracks[trackId])) {
      if (s[sid] && typeof s[sid] === 'object') {
        tracks[trackId][sid] = { ...PER_SOUND_DEFAULT, ...s[sid] };
      }
    }
  }
  return { tracks, aux };
};

export const SYMBOL_TO_SOUND = {
  'N': 'tung',
  'C': 'dong',
  '?': 'ting',
  'V': 'det',
  'S': 'dededet',
  'A': 'pling',
  'J': 'pang',
  ';': 'ping',
  ':': 'pong',
  'L': 'plak',
  'G': 'pak',
  'F': 'peung',
};

// Zo lang na een tik mag een nog ladend geluid alsnog klinken. Later hoort het
// niet meer bij de slag.
const LATE_TAP_MS = 1000;

/** Opnamenummer van een sample-key ("anak_dong_03" → 3); zonder nummer → 1. */
export const variantOf = (key) => Number(/_(\d+)$/.exec(key)?.[1] ?? 1);

// ----- SamplePlayer ----------------------------------------------------------

export class SamplePlayer {
  constructor() {
    this.audioCtx = null;
    this.buffers    = {};   // instrument-buffers: key → AudioBuffer
    this.voxBuffers = {};   // voice-buffers: key → AudioBuffer
    this.transientOffsets = {};
    this.settings   = {};
    this.sampleSet  = 'kendang';   // 'kendang' | 'vox'
    this._voxLoadPromise = null;
    this._pending   = new Map();   // key → lopende laadbeurt
    // Klaar zodra van elke instrumentklank één opname binnen is.
    this._kitReady  = new Promise((resolve) => { this.markKitReady = resolve; });

    // Pack-state
    this.instrumentPack = null;
    this.voicePack      = null;
    this._instrumentUrls = {};     // sampleKey → resolved URL
    this._voiceUrls      = {};
    this._comboLookup    = {};     // "soundA+soundB" (sorted) → comboId
  }

  /** Stel de actieve InstrumentPack in. Roep VOOR loadAll() aan. */
  setInstrumentPack(pack) {
    this.instrumentPack = pack;
    this._instrumentUrls = pack ? packRegistry.buildInstrumentSampleMap(pack) : {};
  }

  /** Stel de actieve VoicePack in (of `null` om vox uit te schakelen). */
  setVoicePack(pack) {
    this.voicePack = pack;
    if (pack && this.instrumentPack) {
      this._voiceUrls   = packRegistry.buildVoiceSampleMap(pack, this.instrumentPack);
      this._comboLookup = packRegistry.buildComboLookup(pack);
    } else {
      this._voiceUrls   = {};
      this._comboLookup = {};
    }
    // Eventuele voorgaande vox-buffers invalideren.
    this._voxLoadPromise = null;
    this.voxBuffers = {};
    // Als sampleSet al op 'vox' staat, kick de load alsnog af.
    if (this.sampleSet === 'vox' && pack && this.instrumentPack) {
      this._voxLoadPromise = this.loadVox();
    }
  }

  updateSettings(settings) {
    // Auto-migreer in geval er nog legacy flat-shape doorgegeven wordt.
    this.settings = migrateSoundSettings(settings);
  }

  setSampleSet(set) {
    this.sampleSet = set;
    if (set === 'vox' && !this._voxLoadPromise && this.voicePack) {
      this._voxLoadPromise = this.loadVox();
    }
  }

  /** Wacht tot vox samples geladen zijn (resolved direct als al klaar of niet van toepassing). */
  waitForVox() {
    return this._voxLoadPromise || Promise.resolve();
  }

  /** Wacht tot elke klank speelbaar is, maar nooit langer dan maxMs. */
  waitForKit(maxMs = Infinity) {
    if (maxMs === Infinity) return this._kitReady;
    return Promise.race([this._kitReady, new Promise((r) => setTimeout(r, maxMs))]);
  }

  _initCtx() {
    if (!this.audioCtx) {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    }
    if (!this.masterGain) {
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.connect(this._bridge?.node ?? this.audioCtx.destination);
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }
  }

  /**
   * Loopt de geluidsklok echt? Chrome kan een context geven die nooit start:
   * resume() blijft dan eeuwig hangen, zonder fout, en cursor én geluid staan
   * stil. Daarom wachten we nooit op resume() zelf, maar kijken we of de tijd
   * vooruitgaat.
   */
  async clockRuns(maxMs = 2500) {
    const ctx = this.audioCtx;
    if (!ctx || ctx.state === 'closed') return false;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    const from = ctx.currentTime;
    const deadline = performance.now() + maxMs;
    while (performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      if (ctx.state === 'running' && ctx.currentTime > from) return true;
    }
    return false;
  }

  /**
   * Nieuwe context, zonder opnieuw te laden: AudioBuffers horen niet bij een context.
   *
   * Waar het kan (Chrome) via een reserveroute: de context krijgt géén
   * geluidsapparaat, zodat zijn klok daar niet op kan vastlopen, en een gewoon
   * audio-element speelt het resultaat af. Dat is de weg die video's gebruiken.
   */
  replaceContext() {
    this._dropContext();
    const Ctx = window.AudioContext;
    if (Ctx && 'setSinkId' in Ctx.prototype) {
      try {
        this.audioCtx = new Ctx({ latencyHint: 'interactive', sinkId: { type: 'none' } });
        const node = this.audioCtx.createMediaStreamDestination();
        const element = new Audio();
        element.srcObject = node.stream;
        this._bridge = { node, element };
        this._bridge.started = element.play().then(() => true, () => false);
      } catch (e) {
        errorLog.warn('SamplePlayer', 'bridge unavailable', e?.message);
        this._dropContext();
      }
    }
    this._initCtx();
    this._warmup();
    return this.audioCtx;
  }

  _dropContext() {
    try { this.audioCtx?.close()?.catch(() => {}); } catch (_) { /* al dicht */ }
    if (this._bridge) { this._bridge.element.pause(); this._bridge.element.srcObject = null; }
    this._bridge = null;
    this.audioCtx = null;
    this.masterGain = null;
  }

  /** Speelt het geluid via de reserveroute, en is die echt begonnen? */
  async bridgeRuns(maxMs = 2000) {
    if (!this._bridge) return false;
    return Promise.race([this._bridge.started, new Promise((r) => setTimeout(() => r(false), maxMs))]);
  }

  /** Korte code voor bij een foutmelding, zodat een gebruiker hem kan doorgeven. */
  audioCode() {
    const c = this.audioCtx;
    const chrome = /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? '-';
    return `${c?.state ?? 'geen'}-${c?.sampleRate ?? 0}-${this._bridge ? 'B' : 'A'}-${chrome}`;
  }

  /**
   * Force-recreate the AudioContext when it's in an unrecoverable state.
   * Re-decodes all loaded samples into the new context.
   */
  async resetAudioContext() {
    this._dropContext();
    if (this._keepAliveId) { clearInterval(this._keepAliveId); this._keepAliveId = null; }

    this._initCtx();
    await this.loadAll();
    if (this.sampleSet === 'vox' && this.voicePack) {
      this._voxLoadPromise = this.loadVox();
      await this._voxLoadPromise;
    }
    this._warmup();
    return this.audioCtx;
  }

  /** Master output node — route all audio through this so it can be silenced. */
  getMasterDestination() {
    if (!this.masterGain) this._initCtx();
    return this.masterGain;
  }

  /** Disconnect the master gain so any pending/queued audio is silenced. */
  silenceAll() {
    if (this.masterGain) {
      try { this.masterGain.disconnect(); } catch (_) {}
      this.masterGain = null;
    }
  }

  async loadAll() {
    this._initCtx();
    if (!this.instrumentPack) {
      errorLog.warn('SamplePlayer', 'loadAll without instrument pack — nothing to load');
      return;
    }
    // Eerst van elke klank één opname, zodat de hele set snel speelbaar is; de
    // variaties volgen daarna. Alles tegelijk laten laden houdt op een trage
    // verbinding alle pads tientallen seconden stil.
    const entries = Object.entries(this._instrumentUrls);
    const loadSet = (set) => Promise.allSettled(set.map(([key, url]) => this._load(key, url, this.buffers)));
    await loadSet(entries.filter(([key]) => variantOf(key) === 1));
    this.markKitReady();
    await loadSet(entries.filter(([key]) => variantOf(key) !== 1));
    this._warmup();
  }

  async loadVox() {
    this._initCtx();
    if (!this.voicePack || !this.instrumentPack) return;
    const promises = [];
    for (const [key, url] of Object.entries(this._voiceUrls)) {
      promises.push(this._load(key, url, this.voxBuffers));
    }
    await Promise.allSettled(promises);
  }

  _warmup() {
    if (!this.audioCtx) return;
    const doWarmup = () => {
      try {
        const silent = this.audioCtx.createBuffer(1, 1, this.audioCtx.sampleRate);
        const src = this.audioCtx.createBufferSource();
        src.buffer = silent;
        src.connect(this.audioCtx.destination);
        src.start(0);
      } catch (_) {}
    };
    if (this.audioCtx.state === 'running') {
      doWarmup();
    } else {
      this.audioCtx.resume().then(doWarmup).catch(() => {});
    }

    // Keep-alive: silent buffer every 20s so iOS doesn't suspend the context.
    if (this._keepAliveId) clearInterval(this._keepAliveId);
    this._keepAliveId = setInterval(() => {
      if (!this.audioCtx || this.audioCtx.state === 'closed') {
        clearInterval(this._keepAliveId);
        return;
      }
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      try {
        const silent = this.audioCtx.createBuffer(1, 1, this.audioCtx.sampleRate);
        const src = this.audioCtx.createBufferSource();
        src.buffer = silent;
        src.connect(this.audioCtx.destination);
        src.start(0);
      } catch (_) {}
    }, 20000);
  }

  /**
   * Zoek de eerste transient in een AudioBuffer. Geeft de offset in seconden
   * terug (met 1ms veiligheidsmarge, zodat de attack niet wordt afgeknipt).
   */
  _findTransient(buffer, threshold = 0.02) {
    const sr = buffer.sampleRate;
    const channelData = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      channelData.push(buffer.getChannelData(c));
    }
    for (let i = 0; i < buffer.length; i++) {
      for (const data of channelData) {
        if (Math.abs(data[i]) > threshold) {
          const margin = Math.floor(sr * 0.001);
          return Math.max(0, (i - margin) / sr);
        }
      }
    }
    return 0;
  }

  /** Laad één sample; loopt die laadbeurt al, dan delen we hem. */
  _load(key, url, target) {
    if (!this._pending.has(key)) {
      this._pending.set(key, this._fetchSample(key, url, target).finally(() => this._pending.delete(key)));
    }
    return this._pending.get(key);
  }

  async _fetchSample(key, url, target) {
    try {
      const res = await fetch(url);
      if (!res.ok) { errorLog.warn('SamplePlayer', '404 loading sample', url); return; }
      const arr = await res.arrayBuffer();
      const buf = await this.audioCtx.decodeAudioData(arr);
      target[key] = buf;
      this.transientOffsets[key] = this._findTransient(buf);
    } catch (e) {
      errorLog.error('SamplePlayer', 'decode error', `${url} — ${e?.message}`);
    }
  }

  _variantsFor(set) {
    if (set === 'vox') return this.voicePack?.samples?.variants || 4;
    return this.instrumentPack?.samples?.variants || 4;
  }

  /**
   * Resolve een slot-waarde naar een soundId.
   *   - leeg / '.' / null     → null (niets te spelen)
   *   - bekende soundId       → soundId (pass-through)
   *   - legacy glyph          → soundId via compat-mapping
   */
  _resolveSound(value) {
    if (!value || value === '.') return null;
    if (this.instrumentPack?.sounds?.[value]) return value;
    return SYMBOL_TO_SOUND[value] || null;
  }

  /**
   * Speel een slot af (top + bottom tegelijk), met combo-detectie in vox-modus.
   * `topSound` / `bottomSound` mogen soundIds zijn (nieuwe data) of legacy
   * glyphs (bv. 'N', 'C') — beide worden ondersteund.
   */
  playSlot(topSound, bottomSound, track, when = 0, trackGain = 1.0, accentTop = false, accentBottom = false) {
    const top    = this._resolveSound(topSound);
    const bottom = this._resolveSound(bottomSound);

    if (this.sampleSet === 'vox' && top && bottom) {
      const key = [top, bottom].sort().join('+');
      const combo = this._comboLookup[key];
      if (combo) {
        const comboGain = trackGain * ((accentTop || accentBottom) ? 1.3 : 1.0);
        this._playVoxCombo(combo, track, when, comboGain);
        return;
      }
    }

    if (top)    this._playSingle(top,    track, when, trackGain * (accentTop    ? 1.3 : 1.0));
    if (bottom) this._playSingle(bottom, track, when, trackGain * (accentBottom ? 1.3 : 1.0));
  }

  /** Speel een enkel geluid af (DrumPad / live input). Accepteert soundId of legacy glyph. */
  play(value, track, when = 0, trackGain = 1.0) {
    const sound = this._resolveSound(value);
    if (!sound) return;
    this._playSingle(sound, track, when, trackGain);
  }

  _playSingle(sound, track, when, trackGain) {
    const s = this.settings.tracks?.[track]?.[sound]
           || DEFAULT_SOUND_SETTINGS.tracks?.[track]?.[sound]
           || PER_SOUND_DEFAULT;
    const gain = (s.gain ?? 1.0) * trackGain;

    if (this.sampleSet === 'vox') {
      const voxKey = this._pickLoaded(`vox_${track}_${sound}`, 'vox', this.voxBuffers);
      if (voxKey) {
        this._trigger(voxKey, when, gain, s.pitch ?? 1.0, this.voxBuffers);
        return;
      }
      // Fallback naar instrument-buffer als vox nog niet geladen / sample mist
    }
    const base = `${track}_${sound}`;
    const key = this._pickLoaded(base, 'kendang', this.buffers);
    if (key) this._trigger(key, when, gain, s.pitch ?? 1.0, this.buffers);
    else if (!when) this._playWhenLoaded(`${base}_01`, gain, s.pitch ?? 1.0);
  }

  /** Willekeurige opname uit wat al geladen is, of null als er nog niets is. */
  _pickLoaded(base, set, buffers) {
    const keys = [];
    for (let i = 1; i <= this._variantsFor(set); i++) {
      const key = `${base}_${String(i).padStart(2, '0')}`;
      if (buffers[key]) keys.push(key);
    }
    return keys.length ? keys[Math.floor(Math.random() * keys.length)] : null;
  }

  /**
   * Live tik op een klank die nog niet binnen is: speel hem zodra hij er is, als
   * dat snel genoeg gebeurt. Een eerder mislukte download krijgt zo een nieuwe kans.
   */
  async _playWhenLoaded(key, gain, pitch) {
    const url = this._instrumentUrls[key];
    if (!url) return;
    const tappedAt = performance.now();
    await this._load(key, url, this.buffers);
    if (performance.now() - tappedAt <= LATE_TAP_MS) this._trigger(key, 0, gain, pitch, this.buffers);
  }

  _playVoxCombo(combo, track, when, trackGain) {
    const variants = this._variantsFor('vox');
    const variant  = Math.floor(Math.random() * variants) + 1;
    const key = `vox_combo_${track}_${combo}_${variant}`;
    // Combo's krijgen dezelfde default per-klank-gain als losse klanken. Zonder
    // dit speelden combo's op 1.0 terwijl losse klanken op PER_SOUND_DEFAULT.gain
    // (3.0) spelen → ~9,5 dB zachter. De oude combo-opnames compenseerden dat door
    // heter opgenomen te zijn; de nieuwe staan op hetzelfde bestandsniveau als de
    // losse klanken, dus deze gelijktrekking herstelt de balans (geen clipping:
    // hoogste combo-peak −11,4 dBFS × 3 = −1,9 dBFS).
    this._trigger(key, when, trackGain * PER_SOUND_DEFAULT.gain, 1.0, this.voxBuffers);
  }

  /** Speel de auxiliary "gong" af (uit de InstrumentPack). */
  playGong(when = 0) {
    const auxId = 'gong';
    const aux = this.instrumentPack?.auxiliary?.[auxId];
    if (!aux) return;
    const defaults = aux.defaults || PER_SOUND_DEFAULT;
    const s = this.settings.aux?.[auxId] || defaults;
    this._trigger(auxId, when, s.gain ?? 1.0, s.pitch ?? 1.0, this.buffers);
  }

  _trigger(key, when, gainValue = 1.0, pitchValue = 1.0, buffers) {
    const buf = (buffers || this.buffers)[key];
    if (!buf || !this.audioCtx) return;

    const schedule = (forceNow = false) => {
      const src = this.audioCtx.createBufferSource();
      src.buffer = buf;
      if (pitchValue !== 1.0) src.playbackRate.value = pitchValue;

      const dest = this.getMasterDestination();
      if (gainValue !== 1.0) {
        const gain = this.audioCtx.createGain();
        gain.gain.value = gainValue;
        src.connect(gain);
        gain.connect(dest);
      } else {
        src.connect(dest);
      }

      const t = forceNow ? this.audioCtx.currentTime + 0.003 : (when > 0 ? when : this.audioCtx.currentTime + 0.003);
      const offset = this.transientOffsets[key] ?? 0;
      src.start(t, offset);
    };

    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().then(() => schedule(true));
    } else {
      schedule(false);
    }
  }

  /** Geeft de AudioContext terug (zodat AudioScheduler die kan delen) */
  getContext() {
    this._initCtx();
    return this.audioCtx;
  }
}

