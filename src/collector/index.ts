// Collector process: listens for Flower Care broadcasts on an interval and stores
// the readings. About once a day it connects to each sensor for its battery level.
//
// Sensors with firmware 3.x broadcast one value at a time, so each cycle listens
// for SCAN_SECONDS, or until every added sensor has reported all four values.
// Between cycles it does not scan.

import { config } from '../config';
import { SETTINGS, Store } from '../db';
import { createLogger } from '../lib/log';
import { errorMessage, sleep } from '../lib/retry';
import { intervalMinutes } from '../plants';
import { BatteryReader } from './battery';
import { runCycle } from './cycle';
import { FloraScanner } from './scanner';

const log = createLogger('collector');
const store = new Store(config.dbPath);
const scanner = new FloraScanner({ adapter: config.bluetoothAdapter });
const batteryReader = new BatteryReader(config.bluetoothAdapter);
const battery =
  config.batteryReadHours > 0
    ? { read: (mac: string) => batteryReader.read(mac), everyMs: config.batteryReadHours * 3600_000 }
    : undefined;

/** Last resort: if a cycle takes longer than this, something hangs: exit and let PM2 restart us. */
const CYCLE_WATCHDOG_MS = 15 * 60_000;
/** After a cycle without working Bluetooth, try again this soon instead of after the whole interval. */
const FAILED_CYCLE_RETRY_MS = 60_000;

let status: Record<string, unknown> = {};
/** Shown on the setup page so you can tell whether the collector is alive. */
function setStatus(patch: Record<string, unknown>) {
  status = { ...status, error: null, ...patch, at: Date.now(), pid: process.pid };
  store.setSetting(SETTINGS.collectorStatus, JSON.stringify(status));
}

async function main() {
  log.info(`starting; db=${config.dbPath}`);
  let lastScanRequest = store.getSetting(SETTINGS.scanRequestedAt);
  for (;;) {
    const cycleStart = Date.now();
    let retryAt = Infinity;
    setStatus({ state: 'scanning', cycleStartedAt: cycleStart });
    const watchdog = setTimeout(() => {
      log.error('cycle watchdog fired, exiting so PM2 restarts the collector');
      process.exit(1);
    }, Math.max(CYCLE_WATCHDOG_MS, config.scanSeconds * 3000));
    try {
      const result = await runCycle(store, scanner, config.scanSeconds * 1000, battery);
      setStatus({ state: 'idle', lastCycleAt: cycleStart, lastCycle: result });
    } catch (err) {
      log.error(`cycle failed: ${errorMessage(err)}`);
      setStatus({ state: 'error', lastCycleAt: cycleStart, error: errorMessage(err) });
      retryAt = Date.now() + FAILED_CYCLE_RETRY_MS;
    } finally {
      clearTimeout(watchdog);
    }

    // Wait for the next cycle, re-reading the interval so changes on the setup
    // page apply without a restart; a "scan now" request starts one immediately.
    for (;;) {
      await sleep(5000);
      const req = store.getSetting(SETTINGS.scanRequestedAt);
      if (req !== lastScanRequest) {
        lastScanRequest = req;
        log.info('scan requested from the setup page');
        break;
      }
      if (Date.now() >= Math.min(retryAt, cycleStart + intervalMinutes(store) * 60_000)) break;
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log.info(`${sig} received, shutting down`);
    // PM2 waits 5 s before it kills the process.
    void Promise.race([batteryReader.cancel(), sleep(3000)]).then(() => {
      store.close();
      process.exit(0);
    });
  });
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
