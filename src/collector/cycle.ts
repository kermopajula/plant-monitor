// One collector cycle: listen for a while, then store what was heard.

import type { SensorRow, Store } from '../db';
import { createLogger } from '../lib/log';
import { METRIC_KEYS, type PartialMeasurement } from '../lib/miflora';
import type { Advert } from './scanner';

const log = createLogger('collector');

/** The part of FloraScanner that a cycle needs. */
export interface Scanner {
  scan(durationMs: number, onAdvert: (a: Advert) => boolean): Promise<void>;
}

interface Heard {
  rssi: number | null;
  localName: string | null;
  values: PartialMeasurement;
}

const isComplete = (v: PartialMeasurement | undefined) => !!v && METRIC_KEYS.every((k) => v[k] != null);
const hasAnyValue = (v: PartialMeasurement) => METRIC_KEYS.some((k) => v[k] != null);
const label = (s: SensorRow) => (s.name ? `${s.name} (${s.mac})` : s.mac);

/** Returns the summary shown on the setup page. Throws if Bluetooth does not work. */
export async function runCycle(store: Store, scanner: Scanner, scanMs: number): Promise<Record<string, unknown>> {
  const started = Date.now();
  const adopted = store.listSensors(true);
  const heard = new Map<string, Heard>();

  let scanError: unknown = null;
  try {
    await scanner.scan(scanMs, (a) => {
      const h = heard.get(a.mac) ?? { rssi: null, localName: null, values: {} };
      h.rssi = a.rssi ?? h.rssi;
      h.localName ??= a.localName;
      // Each broadcast carries one value, so they add up over the window.
      Object.assign(h.values, a.values);
      heard.set(a.mac, h);
      return adopted.length > 0 && adopted.every((s) => isComplete(heard.get(s.mac)?.values));
    });
  } catch (err) {
    scanError = err; // first store what was heard before it failed
  }

  const now = Date.now();
  for (const [mac, h] of heard) {
    const known = store.getSensor(mac);
    store.markSeen(mac, now, h.rssi ?? known?.rssi ?? null, h.localName);
    if (!known) log.info(`discovered new Flower Care sensor ${mac} (rssi ${h.rssi ?? 'unknown'})`);
  }

  // `active` is always 0 now; the setup page still shows it.
  const summary = { passive: 0, active: 0, missing: 0, failed: 0 };
  for (const s of adopted) {
    const h = heard.get(s.mac);
    if (!h) {
      if (scanError) continue; // Bluetooth failed, which says nothing about the sensor
      summary.missing++;
      log.warn(`${label(s)}: not heard during scan`);
      store.setError(s.mac, 'Not heard during the last scan (out of range or battery empty?)', now);
      continue;
    }
    // Older 3.x firmware broadcasts its battery level.
    if (h.values.battery != null) store.setDeviceInfo(s.mac, { battery: h.values.battery }, now);
    if (hasAnyValue(h.values)) {
      store.insertReading(s.mac, now, h.values, 'passive');
      store.setMode(s.mac, 'passive');
      summary.passive++;
      if (s.last_error) store.setError(s.mac, null, now);
    } else if (!scanError) {
      summary.failed++;
      log.warn(`${label(s)}: heard, but without new readings`);
      store.setError(s.mac, 'Heard during the last scan, but it broadcast no new readings (firmware 2.x does not broadcast them)', now);
    }
  }
  if (scanError) throw scanError;

  const result = { ...summary, heard: heard.size, adopted: adopted.length, durationMs: Date.now() - started };
  log.info(`cycle done: ${JSON.stringify(result)}`);
  return result;
}
