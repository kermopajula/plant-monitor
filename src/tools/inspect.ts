// Shows what Flower Care sensors broadcast. It only listens, through BlueZ, so
// the collector and other Bluetooth programs can keep running.
//
//   npm run inspect              list the sensors in range
//   npm run inspect -- <MAC>     also show each broadcast of one sensor

import { BlueZ, type BroadcastInfo } from '../collector/bluez';
import { config } from '../config';
import { isMiFlora, normalizeMac, parseMiBeacon, XIAOMI_SERVICE_UUID } from '../lib/miflora';
import { errorMessage, sleep } from '../lib/retry';

const target = process.argv[2] ? normalizeMac(process.argv[2]) : null;
const LISTEN_MS = Number(process.env.INSPECT_SECONDS ?? 60) * 1000;

function onBroadcast(b: BroadcastInfo, seen: Set<string>) {
  const serviceData = b.frame ? [{ uuid: XIAOMI_SERVICE_UUID, data: b.frame }] : [];
  if (target ? b.mac !== target : !isMiFlora({ address: b.mac, localName: b.name ?? undefined, serviceData })) return;
  if (!seen.has(b.mac)) {
    seen.add(b.mac);
    console.log(`found ${b.mac}  ${b.name ?? ''}  ${b.rssi ?? '?'} dBm`);
  }
  const id = b.frame && `${b.mac} ${b.frame.toString('hex')}`;
  if (!target || !id || seen.has(id)) return;
  seen.add(id);
  const m = parseMiBeacon(b.frame!);
  console.log(
    `  ${b.frame!.toString('hex')}  ` +
      (m ? `product 0x${m.productId.toString(16).padStart(4, '0')}, counter ${m.frameCounter}, encrypted ${m.encrypted}, ${JSON.stringify(m.values)}` : 'not understood'),
  );
}

async function main() {
  const source = new BlueZ(config.bluetoothAdapter);
  const seen = new Set<string>();
  source.on('broadcast', (b) => onBroadcast(b, seen));
  const closed = new Promise<never>((_, reject) => source.once('closed', (reason) => reject(new Error(reason))));
  closed.catch(() => undefined);
  await source.open();
  await source.start();
  console.log(`Listening for ${LISTEN_MS / 1000} s${target ? ` to ${target}` : ''}...`);
  await Promise.race([sleep(LISTEN_MS), closed]);
  if (!seen.size) console.log(target ? `${target} was not heard. Move it closer to the Pi and try again.` : 'No Flower Care sensors heard.');
  else if (!target) console.log('\nRun again with one of these MACs to see its broadcasts.');
  await source.stop().catch(() => undefined);
  source.close();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`Error: ${errorMessage(err)}`);
    process.exit(1);
  });
