// Receives Bluetooth broadcasts through BlueZ (bluetoothd) on the system D-Bus.
//
// BlueZ shares one adapter between programs. Controlling the adapter directly,
// as noble does, disturbs every other program that uses it (e.g. Homebridge).

import { EventEmitter } from 'node:events';
import { systemBus, type MessageBus } from '@homebridge/dbus-native';
import { normalizeMac } from '../lib/miflora';

const SIGNAL = 4;
const CALL_TIMEOUT_MS = 10_000;
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const MIBEACON_UUID = '0000fe95-0000-1000-8000-00805f9b34fb';

/** A D-Bus variant as the library returns it: [type tree, [value]]. */
type Variant = [unknown, [unknown]];
/** A D-Bus dictionary with string keys: a list of [key, variant] pairs. */
type Dict = [string, Variant][];
type Interfaces = [string, Dict][];

interface Message {
  type: number;
  path?: string;
  interface?: string;
  member?: string;
  body?: unknown[];
}

const lookup = (dict: Dict, key: string): unknown => dict.find(([k]) => k === key)?.[1]?.[1]?.[0];
const propsOf = (interfaces: Interfaces, name: string): Dict | undefined => interfaces.find(([n]) => n === name)?.[1];

export interface BroadcastInfo {
  mac: string;
  rssi: number | null;
  name: string | null;
  /** MiBeacon frame (service data 0xFE95), if this broadcast had one. */
  frame: Buffer | null;
}

export interface BlueZEvents {
  broadcast: [BroadcastInfo];
  /** BlueZ, the adapter or the bus connection went away. This object cannot be used any more. */
  closed: [reason: string];
}

/** One connection to BlueZ: open(), start(), stop(), close(). Make a new one after 'closed'. */
export class BlueZ extends EventEmitter<BlueZEvents> {
  /**
   * Frames that BlueZ remembered from before this connection. They can be from
   * any time in the past, so they must not count as new readings.
   */
  readonly remembered: BroadcastInfo[] = [];
  private bus?: MessageBus;
  private adapter?: string;
  private closed = false;
  private readonly names = new Map<string, string>();

  /** `adapterName`: e.g. "hci1"; empty for the first adapter. */
  constructor(private readonly adapterName = '') {
    super();
  }

  async open(): Promise<void> {
    const bus = systemBus();
    this.bus = bus;
    bus.connection.on('error', (err: Error) => this.fail(`system bus: ${err.message}`));
    bus.connection.on('end', () => this.fail('the system bus closed the connection'));
    bus.connection.on('message', (msg: Message) => this.onMessage(msg));

    for (const rule of [
      `type='signal',sender='org.bluez',interface='${PROPERTIES}',member='PropertiesChanged',arg0='${DEVICE}'`,
      `type='signal',sender='org.bluez',interface='${PROPERTIES}',member='PropertiesChanged',arg0='${ADAPTER}'`,
      `type='signal',sender='org.bluez',interface='${OBJECT_MANAGER}'`,
      "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.bluez'",
    ]) {
      await this.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's', [rule]);
    }

    const objects = (await this.call('org.bluez', '/', OBJECT_MANAGER, 'GetManagedObjects')) as [string, Interfaces][];
    const adapter = objects.find(
      ([path, interfaces]) => propsOf(interfaces, ADAPTER) && (!this.adapterName || path.endsWith(`/${this.adapterName}`)),
    );
    if (!adapter) throw new Error(`Bluetooth adapter ${this.adapterName ? `${this.adapterName} ` : ''}not found`);
    if (lookup(propsOf(adapter[1], ADAPTER)!, 'Powered') !== true) throw new Error('the Bluetooth adapter is switched off');
    this.adapter = adapter[0];
    for (const [path, interfaces] of objects) {
      const device = propsOf(interfaces, DEVICE);
      const info = device && this.broadcastInfo(path, device);
      if (info?.frame) this.remembered.push(info);
    }
    await this.adapterCall('SetDiscoveryFilter', 'a{sv}', [
      [
        ['Transport', ['s', 'le']],
        // Without this, BlueZ reports a sensor once and keeps quiet about its next broadcasts.
        ['DuplicateData', ['b', true]],
      ],
    ]);
  }

  async start(): Promise<void> {
    await this.adapterCall('StartDiscovery');
  }

  async stop(): Promise<void> {
    await this.adapterCall('StopDiscovery');
  }

  /** BlueZ also ends our discovery by itself when the connection closes. */
  close(): void {
    this.closed = true;
    this.bus?.connection.stream.destroy();
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.close();
    this.emit('closed', reason);
  }

  private onMessage(msg: Message): void {
    // Until open() knows the adapter, its own calls report what is wrong.
    if (msg.type !== SIGNAL || !msg.body || !this.adapter || this.closed) return;
    const [first, second] = msg.body;
    switch (msg.member) {
      case 'PropertiesChanged':
        if (first === ADAPTER && msg.path === this.adapter && lookup(second as Dict, 'Powered') === false) {
          this.fail('the Bluetooth adapter was switched off');
        } else if (first === DEVICE && msg.path) {
          this.onDevice(msg.path, second as Dict);
        }
        break;
      case 'InterfacesAdded': {
        const device = propsOf(second as Interfaces, DEVICE);
        if (device) this.onDevice(first as string, device);
        break;
      }
      case 'InterfacesRemoved':
        if (first === this.adapter && (second as string[]).includes(ADAPTER)) this.fail('the Bluetooth adapter was removed');
        break;
      case 'NameOwnerChanged':
        if (first === 'org.bluez') this.fail('BlueZ was stopped or restarted');
        break;
    }
  }

  private onDevice(path: string, device: Dict): void {
    const info = this.broadcastInfo(path, device);
    // Other changes, such as "Connected", do not mean that the sensor was heard.
    if (info && (info.frame || info.rssi != null)) this.emit('broadcast', info);
  }

  private broadcastInfo(path: string, device: Dict): BroadcastInfo | undefined {
    if (!path.startsWith(`${this.adapter}/`)) return undefined;
    const address = /\/dev_((?:[0-9A-F]{2}_){5}[0-9A-F]{2})$/i.exec(path)?.[1];
    if (!address) return undefined;
    const mac = normalizeMac(address);
    const name = lookup(device, 'Name') as string | undefined;
    if (name) this.names.set(mac, name);
    const services = lookup(device, 'ServiceData') as Dict | undefined;
    const data = services && (services.find(([uuid]) => uuid.toLowerCase() === MIBEACON_UUID)?.[1]?.[1]?.[0] as Uint8Array | undefined);
    return {
      mac,
      rssi: (lookup(device, 'RSSI') as number | undefined) ?? null,
      name: this.names.get(mac) ?? null,
      frame: data ? Buffer.from(data) : null,
    };
  }

  private adapterCall(member: string, signature?: string, body?: unknown[]): Promise<unknown> {
    return this.call('org.bluez', this.adapter!, ADAPTER, member, signature, body);
  }

  private call(destination: string, path: string, iface: string, member: string, signature?: string, body?: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const finish = (err: Error | null, value?: unknown) => {
        clearTimeout(timer);
        this.off('closed', onClosed);
        if (err) reject(err);
        else resolve(value);
      };
      // A call that is in flight when the bus goes away never gets an answer.
      const timer = setTimeout(() => finish(new Error(`${member} got no answer`)), CALL_TIMEOUT_MS);
      const onClosed = (reason: string) => finish(new Error(reason));
      this.once('closed', onClosed);
      if (this.closed) return finish(new Error('the connection to BlueZ is closed'));
      this.bus!.invoke({ destination, path, interface: iface, member, signature, body }, (err, value) =>
        finish(err ? new Error(`${member} failed: ${err.message || err.name} (${err.name})`) : null, value),
      );
    });
  }
}
