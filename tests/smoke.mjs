#!/usr/bin/env node
/**
 * Smoke test: spawn the built server, send initialize + tools/list,
 * confirm we get back six dropkit_* tools. Does not perform a real upload.
 *
 * Usage: node tests/smoke.mjs
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'dist', 'index.js');

const child = spawn('node', [bin], { stdio: ['pipe', 'pipe', 'pipe'] });

let buffer = '';
const responses = new Map();

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf-8');
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error('non-json line on stdout:', line);
      continue;
    }
    if (msg.id !== undefined) {
      const resolver = responses.get(msg.id);
      if (resolver) {
        responses.delete(msg.id);
        resolver(msg);
      }
    }
  }
});

child.stderr.on('data', (chunk) => {
  process.stderr.write(`[server stderr] ${chunk}`);
});

let nextId = 1;
function call(method, params) {
  const id = nextId++;
  const req = { jsonrpc: '2.0', id, method, params };
  return new Promise((resolve) => {
    responses.set(id, resolve);
    child.stdin.write(`${JSON.stringify(req)}\n`);
  });
}

function notify(method, params) {
  const req = { jsonrpc: '2.0', method, params };
  child.stdin.write(`${JSON.stringify(req)}\n`);
}

async function main() {
  const init = await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke-test', version: '0' },
  });
  if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
  if (!init.result?.serverInfo?.name) throw new Error('no server info');
  console.log(`OK initialize: ${init.result.serverInfo.name}@${init.result.serverInfo.version}`);

  notify('notifications/initialized');

  const list = await call('tools/list', {});
  if (list.error) throw new Error(`tools/list failed: ${JSON.stringify(list.error)}`);
  const names = list.result.tools.map((t) => t.name).sort();
  const expected = [
    'dropkit_delete',
    'dropkit_get',
    'dropkit_list',
    'dropkit_sign',
    'dropkit_upload',
    'dropkit_usage',
  ];
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`unexpected tool list: ${names.join(', ')}`);
  }
  console.log(`OK tools/list: ${names.join(', ')}`);

  // bad-input call: should return a clean isError result, not crash
  const bad = await call('tools/call', {
    name: 'dropkit_upload',
    arguments: { bytes: 'aGVsbG8=' }, // missing name
  });
  if (bad.error) throw new Error(`tools/call returned protocol error: ${JSON.stringify(bad.error)}`);
  if (!bad.result?.isError) throw new Error('expected isError on missing-name upload');
  console.log(`OK tools/call (bad input): ${bad.result.content[0].text}`);

  child.kill();
  await once(child, 'exit');
  console.log('PASS');
}

main().catch((err) => {
  console.error('FAIL', err);
  child.kill();
  process.exit(1);
});
