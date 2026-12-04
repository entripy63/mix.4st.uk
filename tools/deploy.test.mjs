import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Exercise the actual deployment script in a disposable project. All build
// and transfer commands are fakes; no server or live worktree is touched.
async function run(t, target, failDirectory = '') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'tools'));
  await fs.mkdir(path.join(root, 'bin'));
  for (const name of ['deploy.sh', 'deploy-config.sh']) {
    await fs.copyFile(new URL(name, import.meta.url), path.join(root, 'tools', name));
  }
  await fs.writeFile(path.join(root, 'player.html'), 'original HTML\n');
  const mock = `#!/bin/bash
name="\${0##*/}"
printf '%s %s\\n' "$name" "$*" >> "$DEPLOY_TEST_LOG"
if [[ "$name" == node ]]; then echo 'cache-busted HTML' > player.html; fi
if [[ "$name" == lftp && -n "$DEPLOY_TEST_FAIL" && "$*" == *"cd $DEPLOY_TEST_FAIL;"* ]]; then exit 7; fi
exit 0
`;
  for (const name of ['npm', 'python3', 'node', 'lftp']) {
    await fs.writeFile(path.join(root, 'bin', name), mock, { mode: 0o755 });
  }
  const result = spawnSync('bash', ['tools/deploy.sh', ...(target ? [target] : [])], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, SKIP_DEPLOY_CHECKS: '0',
      DEPLOY_TEST_LOG: path.join(root, 'calls'), DEPLOY_TEST_FAIL: failDirectory }
  });
  assert.ifError(result.error);
  assert.equal(await fs.readFile(path.join(root, 'player.html'), 'utf8'), 'original HTML\n');
  const calls = (await fs.readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n');
  return { ...result, calls, transfers: calls.filter(line => line.startsWith('lftp ')) };
}

test('all-test deploys m, t, p, f in order with preparation once and no production', async t => {
  const result = await run(t, 'all-test');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.transfers.map(line => line.match(/open ([^;]+); cd ([^;]+);/).slice(1)),
    [['home-test', 'html'], ['home-test', 'test-t'], ['home-test', 'test-p'], ['home-test', 'test-f']]);
  assert.deepEqual(result.calls.filter(line => line.startsWith('npm ')), ['npm run verify:quick']);
  assert.equal(result.calls.filter(line => line.startsWith('python3 ')).length, 2);
  assert.equal(result.calls.filter(line => line.startsWith('node ')).length, 1);
});

test('all-test stops at a failed transfer and reports which site failed', async t => {
  const result = await run(t, 'all-test', 'test-t');
  assert.equal(result.status, 1);
  assert.equal(result.transfers.length, 2);
  assert.match(result.stdout, /Deploy to home-test successful/);
  assert.match(result.stdout, /Deploy to home-test-t FAILED/);
  assert.doesNotMatch(result.stdout, /All deployments complete/);
});

for (const target of [undefined, 'all-prod']) {
  test(`${target ?? 'default'} retains its single destination and checks`, async t => {
    const result = await run(t, target);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.transfers.length, 1);
    assert.match(result.transfers[0], target ? /open axc; mirror / : /open home-test; cd html;/);
    assert.deepEqual(result.calls.filter(line => line.startsWith('npm ')),
      [`npm run verify:${target ? 'full' : 'quick'}`]);
  });
}
