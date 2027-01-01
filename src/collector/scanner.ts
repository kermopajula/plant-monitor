// Listens for Flower Care broadcasts in one window at a time and tells new
// readings from repeated ones.

import { createLogger } from '../lib/log';
import { isMiFlora, parseMiBeacon, XIAOMI_SERVICE_UUID, type PartialMeasurement } from '../lib/miflora';
import { errorMessage, sleep } from '../lib/retry';
import { BlueZ, type BroadcastInfo } from './bluez';

const log = createLogger('ble');

export interface Advert {
  mac: string;
  rssi: number | null;
  localName: string | null;
  /** Values that were not broadcast before this window. */
  values: PartialMeasurement;
}

export interface ScannerOptions {
  /** e.g. "hci1"; empty for the first adapter. */
  adapter?: string;
  /** Wait before connecting to BlueZ again after a failure. */
  retryMs?: number;
}

export class FloraScanner {
  /**
   * Frames heard per sensor in the last window that heard it. A frame holds a
   * counter that goes up with each value, so the same frame again in a later
   * window is an old value, not a new one.
   */
  private readonly heardBefore = new Map<string, Set<string>>();
  private failing = false;

  constructor(private readonly options: ScannerOptions = {}) {}

  /**
   * Listens for `durationMs`, calling `onAdvert` for every Flower Care
   * broadcast. Ends early when `onAdvert` returns true.
   *
   * If Bluetooth fails, it reconnects and listens for the rest of the time.
   * It gives up (throws) once Bluetooth has been failing for `durationMs`.
   */
  async scan(durationMs: number, onAdvert: (a: Advert) => boolean): Promise<void> {
    const old = new Map([...this.heardBefore].map(([mac, frames]) => [mac, new Set(frames)]));
    const current = new Map<string, Set<string>>();

    const handle = (b: BroadcastInfo): boolean => {
      if (!isFlora(b)) return false;
      let values: PartialMeasurement = {};
      if (b.frame) {
        const id = b.frame.toString('hex');
        if (!current.has(b.mac)) this.heardBefore.set(b.mac, setOf(current, b.mac));
        setOf(current, b.mac).add(id);
        if (!old.get(b.mac)?.has(id)) values = parseMiBeacon(b.frame)?.values ?? {};
      }
      return onAdvert({ mac: b.mac, rssi: b.rssi, localName: b.name, values });
    };

    let remaining = durationMs;
    let failingSince: number | null = null;
    while (remaining > 0) {
      const source = new BlueZ(this.options.adapter);
      let startedAt: number | null = null;
      try {
        await source.open();
        for (const b of source.remembered) setOf(old, b.mac).add(b.frame!.toString('hex'));
        const window = listen(source, remaining, handle);
        try {
          await source.start();
          startedAt = Date.now();
          failingSince = null;
          if (this.failing) {
            this.failing = false;
            log.info('Bluetooth is working again');
          }
        } catch (err) {
          window.cancel();
          throw err;
        }
        await window.done;
        // Closing the connection also ends the discovery, so a failure here is harmless.
        await source.stop().catch((err) => log.debug(errorMessage(err)));
        return;
      } catch (err) {
        if (startedAt != null) remaining -= Date.now() - startedAt;
        failingSince ??= Date.now();
        // One warning per run of failures keeps the log readable.
        if (!this.failing) log.warn(`cannot listen for broadcasts: ${errorMessage(err)}; trying again until it works`);
        else log.debug(errorMessage(err));
        this.failing = true;
        if (Date.now() - failingSince >= durationMs) throw err;
      } finally {
        source.close();
      }
      await sleep(this.options.retryMs ?? 5000);
    }
  }
}

function setOf(map: Map<string, Set<string>>, mac: string): Set<string> {
  let s = map.get(mac);
  if (!s) map.set(mac, (s = new Set()));
  return s;
}

function isFlora(b: BroadcastInfo): boolean {
  return isMiFlora({
    address: b.mac,
    localName: b.name ?? undefined,
    serviceData: b.frame ? [{ uuid: XIAOMI_SERVICE_UUID, data: b.frame }] : [],
  });
}

/** Resolves after `ms` or when `handle` returns true; rejects when the source closes. */
function listen(source: BlueZ, ms: number, handle: (b: BroadcastInfo) => boolean) {
  let cancel!: () => void;
  const done = new Promise<void>((resolve, reject) => {
    const finish = (err?: Error) => {
      clearTimeout(timer);
      source.off('broadcast', onBroadcast);
      source.off('closed', onClosed);
      if (err) reject(err);
      else resolve();
    };
    const onBroadcast = (b: BroadcastInfo) => {
      try {
        if (handle(b)) finish();
      } catch (err) {
        log.warn(`failed to handle a broadcast: ${errorMessage(err)}`);
      }
    };
    const onClosed = (reason: string) => finish(new Error(reason));
    const timer = setTimeout(() => finish(), ms);
    source.on('broadcast', onBroadcast);
    source.on('closed', onClosed);
    cancel = () => finish();
  });
  // If start() fails because the source closed, that error is the one reported.
  done.catch(() => undefined);
  return { done, cancel };
}
