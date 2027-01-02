// Broadcasts of a real Flower Care sensor. Its Bluetooth address, which is part
// of the data, is replaced: this repository is public.

export const SENSOR = '5C:85:7E:12:34:56';
const MAC_LE = '5634127e855c';

export const MOISTURE_22 = `71209800b9${MAC_LE}0d08100116`;
export const LIGHT_370 = `71209800c0${MAC_LE}0d071003720100`;

/** A broadcast like the real ones, with another counter, value or sensor. */
export function frame(counter: number, type: 'temperature' | 'light' | 'moisture' | 'conductivity' | 'battery', value: number, mac = SENSOR): string {
  const [id, size] = { temperature: [0x1004, 2], light: [0x1007, 3], moisture: [0x1008, 1], conductivity: [0x1009, 2], battery: [0x100a, 1] }[type];
  const data = Buffer.alloc(size);
  if (type === 'temperature') data.writeInt16LE(Math.round(value * 10));
  else data.writeUIntLE(value, 0, size);
  const address = Buffer.from(mac.replaceAll(':', ''), 'hex').reverse();
  return Buffer.concat([Buffer.from([0x71, 0x20, 0x98, 0x00, counter]), address, Buffer.from([0x0d, id & 0xff, id >> 8, size]), data]).toString('hex');
}
