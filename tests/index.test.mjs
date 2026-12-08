import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_SAMPLE_RATE,
  analyze,
  analyzeAudioBuffer,
  camelot,
  compatibleCamelots,
  computeTapBpm,
  formatBpm,
  keyLong,
  keyShort,
  parseKey,
  relative,
  transpose,
} from '../dist/index.js';

function clicks(bpm, seconds, sampleRate = DEFAULT_SAMPLE_RATE, seed = 1) {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  let r = seed;
  const rnd = () => ((r = (r * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
  const period = (60 / bpm) * sampleRate;
  for (let b = 0; b * period < out.length; b++) {
    const start = Math.round(b * period);
    const gain = b % 4 === 0 ? 0.9 : 0.5;
    const burst = Math.round((2000 * sampleRate) / DEFAULT_SAMPLE_RATE);
    for (let i = 0; i < burst && start + i < out.length; i++) {
      out[start + i] += gain * rnd() * Math.exp(-i / ((300 * sampleRate) / DEFAULT_SAMPLE_RATE));
    }
  }
  return out;
}

function chords(progression, seconds, cents = 0, sampleRate = DEFAULT_SAMPLE_RATE) {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  const per = sampleRate;
  for (let i = 0; i < out.length; i++) {
    const chord = progression[Math.floor(i / per) % progression.length];
    const t = i / sampleRate;
    let s = 0;
    for (const midi of chord) {
      const f = 440 * 2 ** ((midi - 69 + cents / 100) / 12);
      for (let h = 1; h <= 4; h++) s += Math.sin(2 * Math.PI * f * h * t) / h;
    }
    out[i] = (0.1 * s) / chord.length;
  }
  return out;
}

const C = [48, 60, 64, 67];
const F = [53, 60, 65, 69];
const G = [43, 59, 62, 67];
const Am = [45, 60, 64, 69];
const Dm = [50, 62, 65, 69];
const E = [40, 59, 64, 68];

describe('key & Camelot helpers', () => {
  it('maps keys to the Camelot wheel', () => {
    const cases = [
      [{ tonic: 0, mode: 'major' }, '8B'],
      [{ tonic: 9, mode: 'minor' }, '8A'],
      [{ tonic: 7, mode: 'major' }, '9B'],
      [{ tonic: 11, mode: 'major' }, '1B'],
      [{ tonic: 5, mode: 'major' }, '7B'],
      [{ tonic: 4, mode: 'minor' }, '9A'],
      [{ tonic: 6, mode: 'minor' }, '11A'],
      [{ tonic: 3, mode: 'major' }, '5B'],
    ];
    for (const [k, code] of cases) assert.equal(camelot(k), code);
  });

  it('formats, parses, transposes and relates keys', () => {
    assert.deepEqual(parseKey('Bbm'), { tonic: 10, mode: 'minor' });
    assert.deepEqual(parseKey('F#'), { tonic: 6, mode: 'major' });
    assert.equal(parseKey('H'), null);
    assert.equal(keyLong({ tonic: 9, mode: 'minor' }), 'A minor');
    assert.equal(keyShort(transpose(parseKey('Am'), 2)), 'Bm');
    assert.equal(keyShort(transpose(parseKey('C'), -1)), 'B');
    assert.equal(keyShort(relative(parseKey('Am'))), 'C');
    assert.equal(keyShort(relative(parseKey('Eb'))), 'Cm');
  });

  it('computes compatible Camelot wheel neighbors with 1..12 wraparound', () => {
    assert.deepEqual(compatibleCamelots(parseKey('Am')), { same: '8A', down: '7A', up: '9A', relative: '8B' });
    assert.deepEqual(compatibleCamelots(parseKey('B')), { same: '1B', down: '12B', up: '2B', relative: '1A' });
    assert.deepEqual(compatibleCamelots(parseKey('E')), { same: '12B', down: '11B', up: '1B', relative: '12A' });
  });

  it('computes tap tempo and resets after long pauses', () => {
    assert.equal(computeTapBpm([1000]), null);
    assert.deepEqual(computeTapBpm([0, 500, 1000, 1500, 2000]), { bpm: 120, taps: 5 });
    assert.deepEqual(computeTapBpm([0, 500, 1000, 5000, 5600, 6200]), { bpm: 100, taps: 3 });
  });

  it('formats main, half-time and double-time BPM cleanly', () => {
    assert.deepEqual(formatBpm(120.2), { main: '120', half: '60', double: '240' });
    assert.deepEqual(formatBpm(121), { main: '121', half: '60.5', double: '242' });
    assert.deepEqual(formatBpm(100.5), { main: '100.5', half: '50.25', double: '201' });
  });
});

describe('tempo detection', () => {
  for (const bpm of [90, 100.5, 128, 140]) {
    it(`finds ${bpm} BPM at 44.1 kHz`, async () => {
      const left = clicks(bpm, 40);
      const r = await analyze({ left, right: left });
      assert.ok(Math.abs(r.bpm - bpm) < 0.6, `expected ~${bpm}, got ${r.bpm}`);
    });
  }

  it('finds 120 BPM accurately at 48 kHz mono via analyzeAudioBuffer', async () => {
    const mono = clicks(120, 32, 48_000);
    const fakeBuffer = {
      sampleRate: 48_000,
      numberOfChannels: 1,
      getChannelData: () => mono,
    };
    const r = await analyzeAudioBuffer(fakeBuffer);
    assert.ok(Math.abs(r.bpm - 120) < 0.6, `expected ~120, got ${r.bpm}`);
  });

  it('returns 174 BPM or its half-time equivalent', async () => {
    const left = clicks(174, 40);
    const r = await analyze({ left });
    assert.ok(Math.min(Math.abs(r.bpm - 174), Math.abs(r.bpm * 2 - 174)) < 0.6, `got ${r.bpm}`);
  });
});

describe('key detection', () => {
  it('finds C major in I-IV-V-I', async () => {
    const r = await analyze({ left: chords([C, F, G, C], 24) });
    assert.equal(keyShort(r.key), 'C');
  });

  it('finds A minor in i-iv-V-i at 48 kHz', async () => {
    const r = await analyze({ left: chords([Am, Dm, E, Am], 24, 0, 48_000), sampleRate: 48_000 });
    assert.equal(keyShort(r.key), 'Am');
  });

  it('finds D major when tuned 40 cents sharp', async () => {
    const up = (c) => c.map((m) => m + 2);
    const r = await analyze({ left: chords([up(C), up(F), up(G), up(C)], 24, 40) });
    assert.equal(keyShort(r.key), 'D');
    assert.ok(r.tuningOffset > 0.25, `expected tuningOffset > 0.25, got ${r.tuningOffset}`);
  });
});

describe('input guards', () => {
  it('rejects clips shorter than 10 seconds', async () => {
    await assert.rejects(() => analyze({ left: clicks(120, 9) }), { reason: 'short' });
  });

  it('rejects silent audio', async () => {
    await assert.rejects(() => analyze({ left: new Float32Array(DEFAULT_SAMPLE_RATE * 20) }), { reason: 'silent' });
  });
});
