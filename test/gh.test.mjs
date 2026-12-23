import test from 'node:test';
import assert from 'node:assert/strict';
import { assertReadOnly, parseResponse, ghApi } from '../src/gh.mjs';

test('guard refuses every method except GET', () => {
  for (const m of ['POST', 'PATCH', 'PUT', 'DELETE', 'post', 'delete', 'HEAD']) {
    assert.throws(() => assertReadOnly({ method: m, path: 'repos/o/r' }), /only GET/, m);
  }
  assert.doesNotThrow(() => assertReadOnly({ path: 'repos/o/r' }));
  assert.doesNotThrow(() => assertReadOnly({ method: 'get', path: 'repos/o/r' }));
});

test('guard refuses graphql, extra args and bad paths', () => {
  assert.throws(() => assertReadOnly({ path: 'graphql' }), /graphql/);
  assert.throws(() => assertReadOnly({ path: '/graphql' }), /graphql/);
  assert.throws(() => assertReadOnly({ path: 'repos/o/r', extraArgs: ['-f', 'a=b'] }), /extra/);
  assert.throws(() => assertReadOnly({ path: '' }), /bad path/);
  assert.throws(() => assertReadOnly({ path: 'repos/o/r --method POST' }), /bad path/);
});

test('guard refuses flags, urls, absolute paths and odd names', () => {
  for (const p of ['--input=x', '-X', 'https://api.github.com/repos/o/r', '/repos/o/r', 'repos/../r/x', 'repos/o/../x', 'repos/o', 'repos//r', 'repos/o/r/../../user', 'user', 'orgs/o/repos', 'repos/o r/x', 'repos/o;ls/x', 'repos/./r/x', 'repos/o/%2e%2e/x', 'repos/o/r/%2E%2E/user']) {
    assert.throws(() => assertReadOnly({ path: p }), /refused/, p);
  }
  for (const p of ['repos/example-owner/example-app', 'repos/o/r.js/branches?per_page=100&page=2', 'repos/o/r/compare/main...feat%2Fx?per_page=1']) {
    assert.doesNotThrow(() => assertReadOnly({ path: p }), p);
  }
});

test('ghApi rejects a non-GET before starting any process', async () => {
  await assert.rejects(ghApi('repos/o/r', { method: 'POST' }), /only GET/);
});

test('parseResponse: status, headers, JSON body', () => {
  const r = parseResponse('HTTP/2.0 404 Not Found\r\nX-RateLimit-Remaining: 42\r\n\r\n{"message":"Branch not protected"}');
  assert.equal(r.status, 404);
  assert.equal(r.headers['x-ratelimit-remaining'], '42');
  assert.equal(r.body.message, 'Branch not protected');
  assert.equal(parseResponse('HTTP/2.0 200 OK\r\n\r\n').body, null);
  assert.equal(parseResponse('').status, 0);
});

test('baseline script fails clearly when the config file is missing', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['scripts/baseline.mjs', '--config', '/nonexistent/repos.json'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Config not found/);
  assert.match(r.stderr, /repos\.example\.json/);
});

test('baseline script refuses an --out folder inside the repo but outside private/', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const out of ['reports', 'src', '.']) {
    const r = spawnSync(process.execPath, ['scripts/baseline.mjs', '--config', 'config/repos.example.json', '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 1, out);
    assert.match(r.stderr, /outside private/, out);
  }
});
