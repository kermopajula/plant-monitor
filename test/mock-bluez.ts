// A private message bus with a stand-in for BlueZ on it. Needs dbus-daemon.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the library's types leave out the service side
const dbus: any = require('@homebridge/dbus-native');

const MIBEACON_UUID = '0000fe95-0000-1000-8000-00805f9b34fb';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';

export async function startBus() {
  const dir = mkdtempSync(join(tmpdir(), 'plant-bus-'));
  const conf = join(dir, 'bus.conf');
  const address = `unix:path=${join(dir, 'bus')}`;
  writeFileSync(
    conf,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><listen>${address}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow user="*"/><allow own="*"/><allow send_type="method_call"/><allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>`,
  );
  const daemon = spawn('dbus-daemon', ['--nofork', '--print-address', `--config-file=${conf}`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(daemon.stdout, 'data');
  return {
    address,
    stop: () => {
      daemon.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface MockDevice {
  name?: string;
  rssi?: number;
  /** MiBeacon frame as hex. */
  frame?: string;
}

const devicePath = (mac: string, adapter = 'hci0') => `/org/bluez/${adapter}/dev_${mac.replaceAll(':', '_')}`;

function deviceProps(d: MockDevice) {
  const props: unknown[] = [];
  if (d.name) props.push(['Name', ['s', d.name]]);
  if (d.rssi != null) props.push(['RSSI', ['n', d.rssi]]);
  if (d.frame) props.push(['ServiceData', ['a{sv}', [[MIBEACON_UUID, ['ay', Buffer.from(d.frame, 'hex')]]]]]);
  return props;
}

/** Acts as BlueZ on that bus. */
export class MockBlueZ {
  readonly calls: string[] = [];
  filter: Record<string, unknown> = {};
  powered = true;
  /** D-Bus error name that StartDiscovery fails with. */
  failStart: string | null = null;
  /** Called when a program starts listening: the place to send broadcasts from. */
  onStart: () => void = () => undefined;
  /** What BlueZ still knows from earlier scans. */
  cached: Record<string, MockDevice> = {};
  /** What a connected sensor offers: characteristic UUID -> value. */
  characteristics: Record<string, Buffer> = {};
  /** 'never' does not answer, 'drop' ends the connection right away. */
  connectMode: 'ok' | 'fail' | 'never' | 'drop' = 'ok';
  connected: string | null = null;
  private pendingConnect: ((err: Error) => void) | null = null;
  private bus: any;

  static async start(address: string, adapters = ['hci0']): Promise<MockBlueZ> {
    const mock = new MockBlueZ();
    mock.bus = dbus.createClient({ busAddress: address });
    mock.bus.connection.on('error', () => undefined);
    const handle = (path: string, iface: string, member: string, signature: string, fn: (...args: any[]) => unknown) =>
      mock.bus.setMethodCallHandler(path, iface, member, [
        (...args: unknown[]) => {
          mock.calls.push(path.endsWith('hci1') ? `hci1:${member}` : member);
          return fn(...args);
        },
        signature,
      ]);
    handle('/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', 'a{oa{sa{sv}}}', () => [
      ['/org/bluez', [['org.bluez.AgentManager1', []]]],
      ...Object.entries(mock.cached).map(([mac, d]) => [devicePath(mac), [[DEVICE, deviceProps(d)]]]),
      ...mock.gattObjects(),
      ...adapters.map((a) => [`/org/bluez/${a}`, [[ADAPTER, [['Powered', ['b', mock.powered]]]]]]),
    ]);
    for (const a of adapters) {
      const path = `/org/bluez/${a}`;
      handle(path, ADAPTER, 'SetDiscoveryFilter', '', (f: [string, [unknown, [unknown]]][]) => {
        mock.filter = Object.fromEntries(f.map(([k, v]) => [k, v[1][0]]));
      });
      handle(path, ADAPTER, 'StartDiscovery', '', () => {
        if (mock.failStart) throw Object.assign(new Error('Resource Not Ready'), { dbusName: mock.failStart });
        // After the reply, as real broadcasts are.
        setTimeout(() => mock.onStart(), 5);
      });
      handle(path, ADAPTER, 'StopDiscovery', '', () => undefined);
      handle(path, ADAPTER, 'RemoveDevice', '', () => undefined);
    }
    await new Promise<void>((resolve, reject) =>
      mock.bus.invokeDbus({ member: 'RequestName', signature: 'su', body: ['org.bluez', 0] }, (err: unknown) => (err ? reject(err) : resolve())),
    );
    return mock;
  }

  /** Makes a sensor connectable. */
  connectable(mac: string, { paired = false } = {}) {
    const path = devicePath(mac);
    const mock = this;
    const device = {
      Paired: paired,
      get Connected() {
        return mock.connected === path;
      },
      get ServicesResolved() {
        return mock.connected === path;
      },
      Connect() {
        mock.calls.push('Connect');
        if (mock.connectMode === 'fail') throw Object.assign(new Error('le-connection-abort-by-local'), { dbusName: 'org.bluez.Error.Failed' });
        if (mock.connectMode === 'never') return new Promise((_, reject) => (mock.pendingConnect = reject));
        if (mock.connectMode === 'ok') mock.connected = path;
        return undefined;
      },
      Disconnect() {
        mock.calls.push('Disconnect');
        mock.connected = null;
        mock.pendingConnect?.(Object.assign(new Error('canceled'), { dbusName: 'org.bluez.Error.Failed' }));
      },
    };
    this.bus.exportInterface(device, path, {
      name: DEVICE,
      methods: { Connect: ['', ''], Disconnect: ['', ''] },
      properties: { Paired: 'b', Connected: 'b', ServicesResolved: 'b' },
    });
    Object.keys(this.characteristics).forEach((uuid, i) =>
      this.bus.setMethodCallHandler(`${path}/service0031/char003${i}`, 'org.bluez.GattCharacteristic1', 'ReadValue', [
        () => (this.calls.push('ReadValue'), this.characteristics[uuid]),
        'ay',
      ]),
    );
  }

  private gattObjects() {
    if (!this.connected) return [];
    const service = `${this.connected}/service0031`;
    return [
      [service, [['org.bluez.GattService1', [['UUID', ['s', '00001204-0000-1000-8000-00805f9b34fb']]]]]],
      ...Object.keys(this.characteristics).map((uuid, i) => [`${service}/char003${i}`, [['org.bluez.GattCharacteristic1', [['UUID', ['s', uuid]]]]]]),
    ];
  }

  count(member: string) {
    return this.calls.filter((c) => c === member).length;
  }

  /** A broadcast from a device that BlueZ knows. */
  changed(mac: string, d: MockDevice, adapter = 'hci0') {
    this.signal(devicePath(mac, adapter), 'org.freedesktop.DBus.Properties', 'PropertiesChanged', 'sa{sv}as', [DEVICE, deviceProps(d), []]);
  }

  /** The first broadcast from a device that BlueZ did not know. */
  added(mac: string, d: MockDevice) {
    this.signal('/', 'org.freedesktop.DBus.ObjectManager', 'InterfacesAdded', 'oa{sa{sv}}', [devicePath(mac), [[DEVICE, deviceProps(d)]]]);
  }

  powerOff() {
    this.powered = false;
    this.signal('/org/bluez/hci0', 'org.freedesktop.DBus.Properties', 'PropertiesChanged', 'sa{sv}as', [ADAPTER, [['Powered', ['b', false]]], []]);
  }

  private signal(path: string, iface: string, member: string, signature: string, body: unknown[]) {
    this.bus.sendSignal(path, iface, member, signature, body);
  }

  stop() {
    this.bus.connection.stream.destroy();
  }
}
