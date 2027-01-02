import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { FloraScanner, type Advert } from '../src/collector/scanner';
import { sleep } from '../src/lib/retry';
import { frame, LIGHT_370, MOISTURE_22, SENSOR } from './fixtures';
import { MockBlueZ, startBus } from './mock-bluez';

const OTHER = '5C:85:7E:00:00:02';
let bus: Awaited<ReturnType<typeof startBus>>;
let bluez: MockBlueZ;
const warnings: string[] = [];
const original = { warn: console.warn, log: console.log };

before(async () => {
  bus = await startBus();
  process.env.DBUS_SYSTEM_BUS_ADDRESS = bus.address;
  console.warn = (...a) => void warnings.push(a.join(' '));
  console.log = () => undefined;
});
after(() => {
  Object.assign(console, original);
  bus.stop();
});
beforeEach(async () => {
  warnings.length = 0;
  bluez = await MockBlueZ.start(bus.address);
});
afterEach(async () => {
  bluez.stop();
  await sleep(30);
});

/** Values per sensor over one window. Ends early once `until` is true. */
async function collect(scanner: FloraScanner, ms: number, until: (v: Record<string, Advert['values']>) => boolean = () => false) {
  const out: Record<string, Advert['values']> = {};
  await scanner.scan(ms, (a) => {
    Object.assign((out[a.mac] ??= {}), a.values);
    return until(out);
  });
  return out;
}

describe('FloraScanner', () => {
  it('asks for LE and every broadcast, and stops listening after the window', async () => {
    await collect(new FloraScanner(), 50);
    assert.deepEqual(bluez.filter, { Transport: 'le', DuplicateData: true });
    assert.deepEqual(bluez.calls, ['GetManagedObjects', 'SetDiscoveryFilter', 'StartDiscovery', 'StopDiscovery']);
  });

  it('collects one value per broadcast from new and known devices', async () => {
    bluez.onStart = () => {
      bluez.added(SENSOR, { name: 'Flower care', rssi: -70, frame: MOISTURE_22 });
      bluez.changed(SENSOR, { frame: LIGHT_370 });
      bluez.changed(SENSOR, { frame: frame(0xc1, 'temperature', -2.5) });
      bluez.changed(SENSOR, { frame: frame(0xc2, 'conductivity', 431) });
    };
    const started = Date.now();
    const got = await collect(new FloraScanner(), 10_000, (v) => Object.keys(v[SENSOR] ?? {}).length === 4);
    assert.deepEqual(got, { [SENSOR]: { moisture: 22, lux: 370, temperature: -2.5, conductivity: 431 } });
    assert.ok(Date.now() - started < 5000, 'ends the window early');
    assert.equal(bluez.count('StopDiscovery'), 1);
  });

  it('does not report a repeated frame as new in a later window', async () => {
    const scanner = new FloraScanner();
    bluez.onStart = () => bluez.changed(SENSOR, { rssi: -70, frame: MOISTURE_22 });
    assert.deepEqual(await collect(scanner, 100), { [SENSOR]: { moisture: 22 } });
    assert.deepEqual(await collect(scanner, 100), { [SENSOR]: {} }, 'heard, but nothing new');
    assert.deepEqual(await collect(scanner, 100), { [SENSOR]: {} });
    bluez.onStart = () => bluez.changed(SENSOR, { frame: frame(0xba, 'moisture', 22) });
    assert.deepEqual(await collect(scanner, 100), { [SENSOR]: { moisture: 22 } }, 'same value, new counter');
  });

  it('does not use values that BlueZ remembered from before', async () => {
    bluez.cached = { [SENSOR]: { name: 'Flower care', frame: MOISTURE_22 } };
    assert.deepEqual(await collect(new FloraScanner(), 100), {});
    bluez.onStart = () => {
      bluez.changed(SENSOR, { frame: MOISTURE_22 });
      bluez.changed(SENSOR, { frame: LIGHT_370 });
    };
    assert.deepEqual(await collect(new FloraScanner(), 100), { [SENSOR]: { lux: 370 } });
  });

  it('ignores other devices and other adapters', async () => {
    bluez.onStart = () => {
      bluez.changed('11:22:33:44:55:66', { name: 'Speaker', rssi: -40 });
      bluez.changed(SENSOR, { frame: MOISTURE_22 }, 'hci1');
      bluez.changed(OTHER, { frame: frame(1, 'moisture', 40, OTHER) });
    };
    assert.deepEqual(await collect(new FloraScanner(), 100), { [OTHER]: { moisture: 40 } });
  });

  it('can use another adapter', async () => {
    bluez.stop();
    await sleep(30);
    bluez = await MockBlueZ.start(bus.address, ['hci0', 'hci1']);
    await collect(new FloraScanner({ adapter: 'hci1' }), 50);
    assert.equal(bluez.count('hci1:StartDiscovery'), 1);
    assert.equal(bluez.count('StartDiscovery'), 0);
  });

  it('recovers when BlueZ restarts during a window, keeping what it heard', async () => {
    bluez.onStart = () => bluez.changed(SENSOR, { frame: MOISTURE_22 });
    const scan = collect(new FloraScanner({ retryMs: 30 }), 10_000, (v) => v[SENSOR]?.lux != null);
    for (let i = 0; i < 400 && !bluez.count('StartDiscovery'); i++) await sleep(5);
    await sleep(50);
    bluez.stop();
    await sleep(100);
    bluez = await MockBlueZ.start(bus.address);
    bluez.onStart = () => bluez.changed(SENSOR, { frame: LIGHT_370 });
    assert.deepEqual(await scan, { [SENSOR]: { moisture: 22, lux: 370 } });
    assert.deepEqual(bluez.filter, { Transport: 'le', DuplicateData: true }, 'sets the filter again');
    assert.equal(warnings.length, 1, 'one warning per outage');
  });

  it('recovers when the adapter is switched off and on', async () => {
    const scan = collect(new FloraScanner({ retryMs: 30 }), 10_000, (v) => v[SENSOR] != null);
    for (let i = 0; i < 400 && !bluez.count('StartDiscovery'); i++) await sleep(5);
    bluez.powerOff();
    await sleep(150);
    assert.match(warnings[0], /switched off/);
    bluez.onStart = () => bluez.changed(SENSOR, { frame: MOISTURE_22 });
    bluez.powered = true;
    assert.deepEqual(await scan, { [SENSOR]: { moisture: 22 } });
  });

  it('gives up with the reason when Bluetooth stays broken, and works in a later window', async () => {
    const scanner = new FloraScanner({ retryMs: 20 });
    bluez.failStart = 'org.bluez.Error.NotReady';
    await assert.rejects(collect(scanner, 150), /StartDiscovery failed: Resource Not Ready/);
    assert.ok(bluez.count('StartDiscovery') > 1, 'tried more than once');
    assert.equal(warnings.length, 1);
    bluez.failStart = null;
    bluez.onStart = () => bluez.changed(SENSOR, { frame: MOISTURE_22 });
    assert.deepEqual(await collect(scanner, 100), { [SENSOR]: { moisture: 22 } });
  });

  it('survives a system bus that is not there', async () => {
    process.env.DBUS_SYSTEM_BUS_ADDRESS = 'unix:path=/nonexistent/bus';
    try {
      await assert.rejects(collect(new FloraScanner({ retryMs: 20 }), 100), /system bus/);
    } finally {
      process.env.DBUS_SYSTEM_BUS_ADDRESS = bus.address;
    }
  });
});
