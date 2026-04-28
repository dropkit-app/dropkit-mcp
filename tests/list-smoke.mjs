#!/usr/bin/env node
/**
 * End-to-end: spawn the server, call dropkit_list against the deployed
 * /v1/files endpoint with the demo key, confirm we get rows back.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'dist', 'index.js');
const child = spawn('node', [bin], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
const r = new Map();
child.stdout.on('data', (c) => {
  buf += c.toString('utf-8');
  for (;;) {
    const nl = buf.indexOf('\n');
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined) {
      const fn = r.get(m.id);
      if (fn) {
        r.delete(m.id);
        fn(m);
      }
    }
  }
});
child.stderr.on('data', (c) => process.stderr.write(`[stderr] ${c}`));

let id = 1;
const call = (method, params) =>
  new Promise((res) => {
    const i = id++;
    r.set(i, res);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
  });
const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);

async function main() {
  await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'list-smoke', version: '0' },
  });
  notify('notifications/initialized');

  const listRes = await call('tools/call', {
    name: 'dropkit_list',
    arguments: { limit: 5 },
  });
  const text = listRes.result?.content?.[0]?.text ?? '';
  if (listRes.result?.isError) throw new Error(`list isError: ${text}`);
  if (!/cdn\.dropkit\.app/.test(text) && !/No files/.test(text)) {
    throw new Error(`unexpected list output: ${text}`);
  }
  console.log(`OK dropkit_list:\n${text}\n`);

  child.kill();
  await once(child, 'exit');
  console.log('PASS');
}

main().catch((err) => {
  console.error('FAIL', err);
  child.kill();
  process.exit(1);
});
