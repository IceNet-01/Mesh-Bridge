#!/usr/bin/env node
/**
 * Tests for bridge-server/weatherAlerts.mjs. No radio, no network, nothing transmitted:
 *   node scripts/test-weather-alerts.mjs
 * Optional live check against api.weather.gov (still transmits nothing):
 *   node scripts/test-weather-alerts.mjs --live XXZ000,XXC000
 */
import { readFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { WeatherAlertService, formatAlert, passesFilter, DEFAULT_WEATHER_CONFIG } from '../bridge-server/weatherAlerts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(here, 'fixtures', 'nws-alert-sample.json'), 'utf8')).features[0].properties;
// The recorded alert has long ended by the time these tests run; expired alerts are skipped, so move it ahead
sample.ends = new Date(Date.now() + 6 * 3600e3).toISOString();
sample.expires = new Date(Date.now() + 8 * 3600e3).toISOString();
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fakeFetch = (alerts) => async () => ({ ok: true, json: async () => ({ features: alerts.map(p => ({ properties: p })) }) });

// ---- formatting
for (const kind of ['new', 'update', 'cancel']) {
  const text = formatAlert(sample, kind, 'America/Denver');
  check(`format ${kind} fits 200 chars`, text.length <= 200, `${text.length}: ${text}`);
}
check('format new names the event and end time', /High Wind Warning until \w{3} /.test(formatAlert(sample, 'new', 'America/Denver')));

// ---- filter
const cfg = { ...DEFAULT_WEATHER_CONFIG };
check('warning passes by default', passesFilter(sample, cfg));
check('watch excluded by default', !passesFilter({ ...sample, event: 'Winter Storm Watch' }, cfg));
check('watch included when enabled', passesFilter({ ...sample, event: 'Winter Storm Watch' }, { ...cfg, includeWatches: true }));
check('minor advisory excluded', !passesFilter({ ...sample, event: 'Wind Advisory', severity: 'Minor' }, cfg));
check('severe statement included', passesFilter({ ...sample, event: 'Special Weather Statement', severity: 'Severe' }, cfg));
check('test message excluded', !passesFilter({ ...sample, status: 'Test' }, cfg));

// ---- service: dedupe, update, cancel, persistence, rate limit
const dir = mkdtempSync(join(tmpdir(), 'wx-test-'));
try {
  const sent = [];
  const mk = (alerts) => {
    const svc = new WeatherAlertService({ dataDir: dir, send: async (text) => { sent.push(text); return 'sent'; }, fetchImpl: fakeFetch(alerts) });
    svc.config = { ...svc.config, zones: ['XXZ000'], minSpacingSeconds: 0.01 };
    return svc;
  };

  const a = mk([sample]);
  await a.poll();
  await sleep(100);
  check('new alert broadcast once', sent.length === 1, sent[0]);
  await a.poll();
  await sleep(100);
  check('same alert not repeated', sent.length === 1);

  const update = { ...sample, id: `${sample.id}.upd`, messageType: 'Update', references: [{ identifier: sample.id }] };
  const b = mk([update]);           // new instance: also proves state survives a restart
  await b.poll();
  await sleep(100);
  check('update after restart: announced as update', sent.length === 2 && sent[1].startsWith('🔄'), sent[1]);

  const cancel = { ...sample, id: `${sample.id}.can`, messageType: 'Cancel', references: [{ identifier: update.id }] };
  const c = mk([cancel]);
  await c.poll();
  await sleep(100);
  check('cancel of an announced alert: announced', sent.length === 3 && sent[2].startsWith('✅'), sent[2]);

  const unrelatedUpdate = { ...sample, id: 'urn:x:unrelated', messageType: 'Update', references: [{ identifier: 'urn:x:never-seen' }], event: 'Wind Advisory', severity: 'Minor' };
  const d = mk([unrelatedUpdate]);
  await d.poll();
  await sleep(100);
  check('update of something never announced and below the floor: silent', sent.length === 3);

  const many = [1, 2, 3].map(i => ({ ...sample, id: `urn:x:many-${i}` }));
  const e = mk(many);
  e.config.maxPerHour = 2;
  await e.poll();
  await sleep(300);
  check('hourly limit holds the third broadcast', sent.length === 5 && e.queue.length === 1, `sent ${sent.length}, queued ${e.queue.length}`);
  e.stop();
  if (e.sendTimer) clearTimeout(e.sendTimer);

  const dry = mk([{ ...sample, id: 'urn:x:dry' }]);
  const preview = await dry.poll({ dryRun: true });
  check('dry run reports, sends nothing', preview.wouldSend.length === 1 && sent.length === 5);

  let bad = false;
  try { dry.update({ zones: ['NOTAZONE'] }); } catch { bad = true; }
  check('invalid zone code rejected', bad);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- optional live check (transmits nothing)
const liveIdx = process.argv.indexOf('--live');
if (liveIdx > 0) {
  const zones = process.argv[liveIdx + 1].split(',');
  const dir2 = mkdtempSync(join(tmpdir(), 'wx-live-'));
  const svc = new WeatherAlertService({ dataDir: dir2, send: async () => { throw new Error('must not send'); } });
  svc.config = { ...svc.config, zones };
  const res = await svc.poll({ dryRun: true });
  console.log(`LIVE  ${res.active} active alert(s) for the given zones; would broadcast now:`);
  for (const w of res.wouldSend) console.log(`      ${w.kind}: ${w.text}`);
  rmSync(dir2, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} test(s) FAILED` : '\nall tests passed');
process.exit(failures ? 1 : 0);
