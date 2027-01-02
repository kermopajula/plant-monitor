import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { nextBatteryRead, runCycle, type Scanner } from '../src/collector/cycle';
import type { Advert } from '../src/collector/scanner';
import { SETTINGS, Store } from '../src/db';
import { CHAR_FIRMWARE_BATTERY } from '../src/lib/miflora';
import { sleep } from '../src/lib/retry';
import { frame, LIGHT_370, MOISTURE_22, SENSOR } from './fixtures';
import { MockBlueZ, startBus } from './mock-bluez';

const advert = (values: Advert['values'], mac = SENSOR): Advert => ({ mac, rssi: -70, localName: 'Flower care', values });
const fakeScanner = (adverts: Advert[], error?: Error): Scanner => ({
  scan: async (_ms, onAdvert) => {
    for (const a of adverts) if (onAdvert(a)) return;
    if (error) throw error;
  },
});
const rows = (s: Store) => s.db.prepare('SELECT mac, temperature, moisture, conductivity, lux, source FROM readings ORDER BY id').all();

function store(adopted = [SENSOR]) {
  const s = new Store(':memory:');
  for (const mac of adopted) {
    s.markSeen(mac, 1, -60, null);
    s.updateSensor(mac, { adopted: 1 });
  }
  return s;
}

describe('runCycle', () => {
  it('stores one row per window, as before, and only values from this window', async () => {
    const s = store();
    await runCycle(s, fakeScanner([advert({ moisture: 22 }), advert({ lux: 370 })]), 10);
    await runCycle(s, fakeScanner([advert({ temperature: 21 })]), 10);
    const base = { mac: SENSOR, temperature: null, moisture: null, conductivity: null, lux: null, source: 'passive' };
    assert.deepEqual(rows(s), [
      { ...base, moisture: 22, lux: 370 },
      { ...base, temperature: 21 },
    ]);
    assert.equal(s.getSensor(SENSOR)!.mode, 'passive');
  });

  it('stores no reading for a sensor that is heard without new values', async () => {
    const s = store();
    const r = await runCycle(s, fakeScanner([advert({})]), 10);
    assert.deepEqual(rows(s), []);
    assert.match(s.getSensor(SENSOR)!.last_error!, /no new readings/);
    assert.equal(r.failed, 1);
  });

  it('ends once every added sensor is complete, and lists new sensors without storing readings', async () => {
    const s = store();
    const all = { temperature: 20, moisture: 1, conductivity: 2, lux: 3 };
    const r = await runCycle(s, fakeScanner([advert({ moisture: 9 }, '5C:85:7E:00:00:09'), advert(all), advert({ moisture: 99 })]), 10);
    assert.equal((rows(s)[0] as { moisture: number }).moisture, 1);
    assert.equal(rows(s).length, 1);
    assert.equal(r.heard, 2);
    assert.equal(s.getSensor('5C:85:7E:00:00:09')!.adopted, 0);
  });

  it('reports a sensor that is not heard, and clears the error when it is back', async () => {
    const s = store();
    await runCycle(s, fakeScanner([]), 10);
    assert.match(s.getSensor(SENSOR)!.last_error!, /Not heard/);
    await runCycle(s, fakeScanner([advert({ moisture: 5 })]), 10);
    assert.equal(s.getSensor(SENSOR)!.last_error, null);
  });

  it('does not blame the sensors when Bluetooth fails, and keeps what was heard', async () => {
    const other = '5C:85:7E:00:00:02';
    const s = store([SENSOR, other]);
    await assert.rejects(runCycle(s, fakeScanner([advert({ moisture: 5 })], new Error('no adapter')), 10), /no adapter/);
    assert.equal(rows(s).length, 1);
    assert.equal(s.getSensor(other)!.last_error, null);
  });

  it('leaves stored battery and firmware alone, but takes a battery level that is broadcast', async () => {
    const s = store();
    s.setDeviceInfo(SENSOR, { battery: 80, firmware: '3.3.5' }, 1000);
    await runCycle(s, fakeScanner([advert({ moisture: 5 })]), 10);
    let row = s.getSensor(SENSOR)!;
    assert.deepEqual([row.battery, row.battery_at, row.firmware], [80, 1000, '3.3.5']);
    await runCycle(s, fakeScanner([advert({ battery: 70 })]), 10);
    row = s.getSensor(SENSOR)!;
    assert.equal(row.battery, 70);
    assert.ok(row.battery_at! > 1000);
  });
});

describe('battery read in a cycle', () => {
  const H = 3600_000;
  const info = { battery: 87, firmware: '3.3.5' };

  it('reads each sensor once per period, one sensor per cycle', async () => {
    const other = '5C:85:7E:00:00:02';
    const s = store([SENSOR, other]);
    const reads: string[] = [];
    const battery = { everyMs: 24 * H, read: async (mac: string) => (reads.push(mac), info) };
    const both = fakeScanner([advert({ moisture: 5 }), advert({ moisture: 6 }, other)]);
    for (let i = 0; i < 4; i++) await runCycle(s, both, 10, battery);
    assert.deepEqual(reads.sort(), [other, SENSOR].sort());
    const row = s.getSensor(SENSOR)!;
    assert.deepEqual([row.battery, row.firmware], [87, '3.3.5']);
  });

  it('does not try again until the next period when it fails, and keeps readings and the old level', async () => {
    const s = store();
    s.setDeviceInfo(SENSOR, { battery: 80, firmware: '3.3.5' }, 1000);
    let tries = 0;
    const battery = { everyMs: 24 * H, read: async () => (tries++, Promise.reject(new Error('no answer'))) };
    for (let i = 0; i < 3; i++) await runCycle(s, fakeScanner([advert({ moisture: 5 })]), 10, battery);
    const row = s.getSensor(SENSOR)!;
    assert.equal(tries, 1);
    assert.equal(rows(s).length, 3);
    assert.deepEqual([row.battery, row.battery_at], [80, 1000]);
    assert.equal(row.last_error, 'Battery/firmware read failed: no answer');
    assert.equal(nextBatteryRead([row], row.info_attempt_at! + 24 * H, 24 * H)?.mac, SENSOR, 'due again after a day');
    s.markInfoAttempt(SENSOR, 0);
    await runCycle(s, fakeScanner([advert({ moisture: 5 })]), 10, { ...battery, read: async () => info });
    assert.equal(s.getSensor(SENSOR)!.last_error, null);
  });

  it('does not connect to sensors that were not heard, or that broadcast their battery', async () => {
    const s = store();
    const battery = { everyMs: 24 * H, read: async () => assert.fail('connected') };
    await runCycle(s, fakeScanner([]), 10, battery);
    s.setDeviceInfo(SENSOR, { firmware: '3.1.8' }, 1000);
    await runCycle(s, fakeScanner([advert({ battery: 70, moisture: 5 })]), 10, battery);
    assert.equal(s.getSensor(SENSOR)!.info_attempt_at, null);
  });
});

describe('collector process', () => {
  it('stores readings from a simulated BlueZ', { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'plant-db-'));
    const dbPath = join(dir, 'plants.db');
    const s = new Store(dbPath);
    s.markSeen(SENSOR, 1, -60, null);
    s.updateSensor(SENSOR, { adopted: 1, name: 'Basil' });
    const bus = await startBus();
    const bluez = await MockBlueZ.start(bus.address);
    bluez.characteristics = { [CHAR_FIRMWARE_BATTERY]: Buffer.from('5715332e332e35', 'hex') };
    bluez.connectable(SENSOR);
    bluez.onStart = () => {
      bluez.changed(SENSOR, { rssi: -71, frame: MOISTURE_22 });
      bluez.changed(SENSOR, { frame: LIGHT_370 });
      bluez.changed(SENSOR, { frame: frame(0xc1, 'temperature', 21.4) });
      bluez.changed(SENSOR, { frame: frame(0xc2, 'conductivity', 431) });
    };
    let output = '';
    const child = spawn(process.execPath, [resolve(__dirname, '../src/collector/index.js')], {
      env: { ...process.env, DB_PATH: dbPath, DBUS_SYSTEM_BUS_ADDRESS: bus.address, SCAN_SECONDS: '30' },
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
    t.after(() => {
      child.kill('SIGKILL');
      s.close();
      bluez.stop();
      bus.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const state = () => JSON.parse(s.getSetting(SETTINGS.collectorStatus) ?? '{}');
    for (let i = 0; i < 400 && state().state !== 'idle'; i++) await sleep(50);
    assert.equal(state().state, 'idle', output);
    assert.deepEqual(rows(s), [{ mac: SENSOR, temperature: 21.4, moisture: 22, conductivity: 431, lux: 370, source: 'passive' }]);
    assert.equal(s.getSensor(SENSOR)!.rssi, -71);
    assert.equal(s.getSensor(SENSOR)!.battery, 87);
    assert.equal(s.getSensor(SENSOR)!.firmware, '3.3.5');
    assert.ok(bluez.calls.indexOf('Connect') > bluez.calls.indexOf('StopDiscovery'), 'connects after listening');
    assert.equal(bluez.count('StopDiscovery'), 1, 'not listening between cycles');

    const exit = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    assert.equal(await exit, 0);
  });
});
