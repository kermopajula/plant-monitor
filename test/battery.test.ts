import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { BatteryReader } from '../src/collector/battery';
import { CHAR_FIRMWARE_BATTERY } from '../src/lib/miflora';
import { sleep } from '../src/lib/retry';
import { SENSOR } from './fixtures';
import { MockBlueZ, startBus } from './mock-bluez';

const VALUE = Buffer.from('5715332e332e35', 'hex'); // 87 %, 3.3.5
let bus: Awaited<ReturnType<typeof startBus>>;
let bluez: MockBlueZ;

before(async () => {
  bus = await startBus();
  process.env.DBUS_SYSTEM_BUS_ADDRESS = bus.address;
});
after(() => bus.stop());
beforeEach(async () => {
  bluez = await MockBlueZ.start(bus.address);
  bluez.characteristics = { '00001a00-0000-1000-8000-00805f9b34fb': Buffer.alloc(2), [CHAR_FIRMWARE_BATTERY]: VALUE };
});
afterEach(async () => {
  bluez.stop();
  await sleep(30);
});

/** Nothing may stay connected, or be remembered by BlueZ. */
function assertReleased() {
  assert.equal(bluez.connected, null);
  assert.deepEqual(bluez.calls.slice(-2), ['Disconnect', 'RemoveDevice']);
}

describe('BatteryReader', () => {
  it('connects, reads battery and firmware, and lets go of the sensor', async () => {
    bluez.connectable(SENSOR);
    assert.deepEqual(await new BatteryReader().read(SENSOR), { battery: 87, firmware: '3.3.5' });
    assert.equal(bluez.count('ReadValue'), 1);
    assert.equal(bluez.count('StartDiscovery'), 0);
    assertReleased();
  });

  it('does not make BlueZ forget a sensor that the user paired', async () => {
    bluez.connectable(SENSOR, { paired: true });
    await new BatteryReader().read(SENSOR);
    assert.equal(bluez.count('Disconnect'), 1);
    assert.equal(bluez.count('RemoveDevice'), 0);
  });

  it('says what a sensor without the battery value offers', async () => {
    bluez.characteristics = {};
    bluez.connectable(SENSOR);
    await assert.rejects(new BatteryReader().read(SENSOR), /no characteristic 1a02; its services: 00001204-/);
    assertReleased();
  });

  it('lets go after a failed or lost connection', async () => {
    bluez.connectable(SENSOR);
    bluez.connectMode = 'fail';
    await assert.rejects(new BatteryReader().read(SENSOR), /Connect failed/);
    assertReleased();
    bluez.connectMode = 'drop';
    await assert.rejects(new BatteryReader().read(SENSOR), /ended the connection/);
    assertReleased();
  });

  it('can be cancelled while connecting', async () => {
    bluez.connectable(SENSOR);
    bluez.connectMode = 'never';
    const reader = new BatteryReader();
    const read = assert.rejects(reader.read(SENSOR), /Connect failed/);
    for (let i = 0; i < 400 && !bluez.count('Connect'); i++) await sleep(5);
    await reader.cancel();
    await read;
    assert.ok(bluez.count('Disconnect') >= 1);
  });

  it('fails for a sensor that BlueZ does not know', async () => {
    await assert.rejects(new BatteryReader().read(SENSOR));
    assert.equal(bluez.count('Connect'), 0);
  });
});
