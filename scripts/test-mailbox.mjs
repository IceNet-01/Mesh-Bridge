#!/usr/bin/env node
/**
 * Tests for bridge-server/mailbox.mjs (store-and-forward). No radio, nothing transmitted:
 *   node scripts/test-mailbox.mjs
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Mailbox, resolveTarget } from '../bridge-server/mailbox.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- target resolution
const nodes = [
  { num: 0xa1b2c3d4, nodeId: '!a1b2c3d4', shortName: 'RDG', longName: 'Ridge Repeater' },
  { num: 0xc0ffee01, nodeId: '!c0ffee01', shortName: 'TRK', longName: 'Farm Truck' },
  { num: 0xc0ffee02, nodeId: '!c0ffee02', shortName: 'trk', longName: 'Tractor' },
  { num: 0xdeadbe02, nodeId: '!deadbe02', shortName: 'BSE', longName: 'Base Camp' },
];
check('short name (case-insensitive)', resolveTarget(nodes, 'rdg').node?.num === 0xa1b2c3d4);
check('ambiguous short name refused', !!resolveTarget(nodes, 'TRK').error);
check('long name', resolveTarget(nodes, 'base camp').node?.num === 0xdeadbe02);
check('long-name prefix', resolveTarget(nodes, 'Ridge').node?.num === 0xa1b2c3d4);
check('!id of a known node', resolveTarget(nodes, '!c0ffee01').node?.longName === 'Farm Truck');
check('!id of an unknown node still accepted', resolveTarget(nodes, '!0badf00d').node?.num === 0x0badf00d);
check('unknown name refused', !!resolveTarget(nodes, 'nobody').error);

const dir = mkdtempSync(join(tmpdir(), 'mb-test-'));
try {
  const delivered = [], notified = [];
  let failNext = 0;
  const mk = () => {
    const mb = new Mailbox({
      dataDir: dir,
      deliver: async (item, text) => {
        if (failNext > 0) { failNext--; throw new Error('Not confirmed by the mesh: MAX_RETRANSMIT'); }
        delivered.push(text);
      },
      notify: async (to, text) => { notified.push([to, text]); },
    });
    mb.config = { ...mb.config, spacingSeconds: 0.01, retryMinutes: 10 };
    return mb;
  };

  const mb = mk();
  const a = mb.add({ to: 0xa1b2c3d4, toName: 'Ridge Repeater', from: 0xc0ffee01, fromName: 'TRK', text: 'Battery swap at noon' });
  mb.add({ to: 0xa1b2c3d4, toName: 'Ridge Repeater', from: 'dashboard', fromName: 'Demo Relay', text: 'Second note', source: 'dashboard' });
  check('held messages start waiting', mb.waitingFor(0xa1b2c3d4).length === 2 && a.status === 'waiting');

  let threw = false;
  try { mb.add({ to: 0xa1b2c3d4, from: 1, text: '   ' }); } catch { threw = true; }
  check('empty text refused', threw);

  // Persistence: a new instance (= restart) sees the same messages
  const mb2 = mk();
  check('survives a restart', mb2.waitingFor(0xa1b2c3d4).length === 2);

  // Heard -> one burst delivers both, spaced, and notifies the mesh sender
  await mb2.onHeard(0xa1b2c3d4);
  await sleep(50);
  check('burst delivers everything waiting', delivered.length === 2, delivered.join(' | '));
  check('delivery text names the sender', delivered[0].startsWith('✉️ From TRK: Battery swap'));
  check('mesh sender notified, dashboard sender not', notified.length === 1 && notified[0][0] === 0xc0ffee01);
  check('nothing left waiting', mb2.waitingFor(0xa1b2c3d4).length === 0);

  // Failure: stays waiting, burst stops, cooldown holds, retry later succeeds
  mb2.add({ to: 0xdeadbe02, toName: 'Base Camp', from: 0xc0ffee01, fromName: 'TRK', text: 'one' });
  mb2.add({ to: 0xdeadbe02, toName: 'Base Camp', from: 0xc0ffee01, fromName: 'TRK', text: 'two' });
  failNext = 1;
  await mb2.onHeard(0xdeadbe02);
  const w = mb2.waitingFor(0xdeadbe02);
  check('failed delivery stays waiting, burst stopped', w.length === 2 && w[0].attempts === 1 && w[1].attempts === 0, w.map(x => x.attempts).join(','));
  check('cooldown: heard again right away does nothing', mb2.onHeard(0xdeadbe02) === null);
  mb2.lastBurst.set(0xdeadbe02, 0); // cooldown over
  await mb2.onHeard(0xdeadbe02);
  check('retry after cooldown delivers both', mb2.waitingFor(0xdeadbe02).length === 0);

  // Max attempts -> failed
  const x = mb2.add({ to: 0xfacade03, toName: 'Hiker', from: 'dashboard', fromName: 'D', text: 'x' });
  mb2.config.maxAttempts = 2;
  for (let i = 0; i < 2; i++) { failNext = 1; mb2.lastBurst.set(0xfacade03, 0); await mb2.onHeard(0xfacade03); }
  check('gives up after maxAttempts', x.status === 'failed');

  // Cap per node
  mb2.config.maxPerNode = 2;
  mb2.add({ to: 0x0badf00d, from: 'dashboard', text: '1' });
  mb2.add({ to: 0x0badf00d, from: 'dashboard', text: '2' });
  threw = false;
  try { mb2.add({ to: 0x0badf00d, from: 'dashboard', text: '3' }); } catch { threw = true; }
  check('per-node cap', threw);

  // Expiry and cancel
  const y = mb2.waitingFor(0x0badf00d)[0];
  y.expires = new Date(Date.now() - 1000).toISOString();
  mb2.prune();
  check('expires after ttl', y.status === 'expired');
  const z = mb2.waitingFor(0x0badf00d)[0];
  check('cancel', mb2.cancel(z.id) && z.status === 'cancelled');

  // A restart mid-delivery puts it back to waiting
  const q = mb2.add({ to: 0x12345678, from: 'dashboard', text: 'q' });
  q.status = 'delivering';
  mb2.save();
  check('interrupted delivery resumes after restart', mk().items.find(i => i.id === q.id).status === 'waiting');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} test(s) FAILED` : '\nall tests passed');
process.exit(failures ? 1 : 0);
