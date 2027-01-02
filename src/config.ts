import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseTimeOfDay } from './lib/digest';

/** Project root (this file compiles to dist/src/config.js). */
export const ROOT = resolve(__dirname, '..', '..');

const envFile = resolve(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  return n;
}

const str = (name: string, fallback = '') => process.env[name]?.trim() || fallback;

export const config = {
  dbPath: resolve(ROOT, str('DB_PATH', 'data/plants.db')),

  // Web
  host: str('HOST', '0.0.0.0'),
  port: num('PORT', 3000),

  // Collector
  /** Default read interval; can be changed on the setup page (stored in the DB). */
  defaultIntervalMinutes: num('READ_INTERVAL_MINUTES', 20),
  scanSeconds: num('SCAN_SECONDS', 90),
  /** e.g. "hci1"; empty for the first adapter. */
  bluetoothAdapter: str('BLUETOOTH_ADAPTER'),
  /** How often to connect to a sensor for battery/firmware; 0 = never. */
  batteryReadHours: num('BATTERY_READ_HOURS', 24),

  // Open Plant Book
  plantbookApiKey: str('PLANTBOOK_API_KEY'),
  plantbookBaseUrl: str('PLANTBOOK_BASE_URL', 'https://open.plantbook.io/api/v1'),

  // Alerts
  defaultAlertAfterMinutes: num('ALERT_AFTER_MINUTES', 120),
  alertSendResolved: /^(1|true|yes)$/i.test(str('ALERT_SEND_RESOLVED')),
  ntfyUrl: str('NTFY_URL'),
  ntfyToken: str('NTFY_TOKEN'),
  webhookUrl: str('WEBHOOK_URL'),
  resendApiKey: str('RESEND_API_KEY'),
  resendFrom: str('RESEND_FROM'),
  /** Comma-separated recipients. */
  resendTo: str('RESEND_TO'),
  /** Local time (HH:MM) of the daily email digest. */
  resendDigestTime: parseTimeOfDay(str('RESEND_DIGEST_TIME', '08:00')),
  /** Default quiet hours for ntfy/webhook ("off" to disable); can be changed on the setup page. */
  defaultQuietHours: str('QUIET_HOURS', '21:00-08:00'),
  /** Default winter season (MM-DD..MM-DD, "off" to disable); can be changed on the setup page. */
  defaultWinterSeason: str('WINTER_SEASON', '10-01..03-01'),
  /** In winter, light only counts as too low below this share of the plant's minimum. */
  winterLightFactor: num('WINTER_LIGHT_FACTOR', 0.3),
  dashboardUrl: str('DASHBOARD_URL'),
};

export type Config = typeof config;
