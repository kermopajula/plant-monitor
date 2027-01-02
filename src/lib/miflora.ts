// Mi Flora / Flower Care protocol: parsing of MiBeacon broadcasts and of the battery/firmware value.

export interface Measurement {
  temperature: number | null; // °C
  moisture: number | null; // %
  conductivity: number | null; // µS/cm
  lux: number | null; // lx
}

export type PartialMeasurement = Partial<Measurement> & { battery?: number };

export const METRIC_KEYS = ['temperature', 'moisture', 'conductivity', 'lux'] as const;

export const XIAOMI_SERVICE_UUID = 'fe95';
export const MIFLORA_PRODUCT_ID = 0x0098;
export const MIFLORA_NAMES = ['flower care', 'flower mate'];
export const MIFLORA_MAC_PREFIXES = ['C4:7C:8D'];

export interface MiBeacon {
  productId: number;
  frameCounter: number;
  mac: string | null;
  encrypted: boolean;
  values: PartialMeasurement;
}

export function formatMac(bytes: Buffer | number[]): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join(':')
    .toUpperCase();
}

export function normalizeMac(mac: string): string {
  const hex = mac.replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return mac.toUpperCase();
  return hex.match(/../g)!.join(':');
}

/** Parse the 0xFE95 service data of a Xiaomi MiBeacon advertisement. Returns null if malformed. */
export function parseMiBeacon(buf: Buffer): MiBeacon | null {
  if (buf.length < 5) return null;
  const frameControl = buf.readUInt16LE(0);
  const encrypted = (frameControl & 0x08) !== 0;
  const hasMac = (frameControl & 0x10) !== 0;
  const hasCapability = (frameControl & 0x20) !== 0;
  const hasObject = (frameControl & 0x40) !== 0;

  const result: MiBeacon = {
    productId: buf.readUInt16LE(2),
    frameCounter: buf[4],
    mac: null,
    encrypted,
    values: {},
  };

  let i = 5;
  if (hasMac) {
    if (buf.length < i + 6) return null;
    result.mac = formatMac(Buffer.from(buf.subarray(i, i + 6)).reverse());
    i += 6;
  }
  if (hasCapability) {
    if (buf.length < i + 1) return null;
    const capability = buf[i];
    i += 1;
    if (capability & 0x20) i += 2; // IO capability bytes
  }
  if (!hasObject || encrypted) return result;

  while (i + 3 <= buf.length) {
    const type = buf.readUInt16LE(i);
    const len = buf[i + 2];
    const data = buf.subarray(i + 3, i + 3 + len);
    if (data.length < len) break;
    decodeObject(type, data, result.values);
    i += 3 + len;
  }
  return result;
}

function decodeObject(type: number, d: Buffer, out: PartialMeasurement): void {
  switch (type) {
    case 0x1004:
      if (d.length >= 2) {
        const t = d.readInt16LE(0) / 10;
        if (t >= -40 && t <= 80) out.temperature = t;
      }
      break;
    case 0x1007:
      if (d.length >= 3) out.lux = d[0] | (d[1] << 8) | (d[2] << 16);
      break;
    case 0x1008:
      if (d.length >= 1 && d[0] <= 100) out.moisture = d[0];
      break;
    case 0x1009:
      if (d.length >= 2) out.conductivity = d.readUInt16LE(0);
      break;
    case 0x100a:
      if (d.length >= 1 && d[0] <= 100) out.battery = d[0];
      break;
  }
}

export interface AdvertisementLike {
  address?: string;
  localName?: string;
  serviceData?: { uuid: string; data: Buffer }[];
}

/** Heuristic: is this advertisement from a Mi Flora sensor? */
export function isMiFlora(adv: AdvertisementLike): boolean {
  const name = adv.localName?.toLowerCase() ?? '';
  if (MIFLORA_NAMES.includes(name)) return true;
  const sd = adv.serviceData?.find((s) => s.uuid.toLowerCase() === XIAOMI_SERVICE_UUID);
  if (sd && sd.data.length >= 4 && sd.data.readUInt16LE(2) === MIFLORA_PRODUCT_ID) return true;
  const mac = adv.address ? normalizeMac(adv.address) : '';
  return MIFLORA_MAC_PREFIXES.some((p) => mac.startsWith(p));
}

/** Characteristic with battery and firmware version, read over a connection. */
export const CHAR_FIRMWARE_BATTERY = '00001a02-0000-1000-8000-00805f9b34fb';

/** Byte 0 = battery %, bytes 2.. = ASCII firmware version, e.g. "3.2.1". */
export function parseFirmwareBattery(buf: Buffer): { battery: number; firmware: string | null } {
  if (buf.length < 3) throw new Error(`battery/firmware value too short (${buf.length} bytes)`);
  if (buf[0] > 100) throw new Error(`impossible battery level ${buf[0]} %`);
  const firmware = buf
    .subarray(2)
    .toString('ascii')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
  return { battery: buf[0], firmware: firmware || null };
}
