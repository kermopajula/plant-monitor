// Reads battery and firmware by connecting to a sensor through BlueZ. Firmware
// 3.2.1 and newer does not broadcast them.

import { CHAR_FIRMWARE_BATTERY, parseFirmwareBattery } from '../lib/miflora';
import { BlueZ } from './bluez';

export interface DeviceInfo {
  battery: number;
  firmware: string | null;
}

export class BatteryReader {
  private active: { source: BlueZ; mac: string } | null = null;

  constructor(private readonly adapter = '') {}

  async read(mac: string): Promise<DeviceInfo> {
    const source = new BlueZ(this.adapter);
    try {
      await source.open();
      this.active = { source, mac };
      return parseFirmwareBattery(await source.readCharacteristic(mac, CHAR_FIRMWARE_BATTERY));
    } finally {
      this.active = null;
      source.close();
    }
  }

  /** For shutdown: BlueZ keeps a connection open even when this process is gone. */
  async cancel(): Promise<void> {
    await this.active?.source.release(this.active.mac).catch(() => undefined);
  }
}
