import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Execute the actual scripts as namespace-root, with the real host read-only,
// networking isolated, and disposable /etc and /var. Service/certificate tools
// are fakes: these tests must never provision a site or contact Let's Encrypt.
const sandboxAvailable = process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0;
const options = { skip: sandboxAvailable ? false : 'Requires Linux bubblewrap for isolated provisioning tests' };
const tools = path.dirname(new URL(import.meta.url).pathname);
const mocks = `#!/bin/bash
set -eu
command_name=\${0##*/}
printf '%s' "$command_name" >> /tmp/control/calls
printf ' %s' "$@" >> /tmp/control/calls
printf '\\n' >> /tmp/control/calls
case "$command_name" in
  hostname) echo "\${MOCK_HOST:-player}" ;;
  sshd) echo "chrootdirectory \${MOCK_CHROOT:-/var/www}" ;;
  apache2ctl)
    if [[ $1 == configtest && \${MOCK_CONFIG_FAIL:-} == 1 && -e /tmp/control/enabled ]]; then exit 1; fi
    if [[ $1 == -S ]]; then echo "port 443 namevhost \${MOCK_VHOST:-m.4st.uk} (/etc/apache2/sites-enabled/existing.conf:1)"; fi ;;
  systemctl)
    if [[ $1 == show ]]; then
      if [[ $2 == stream-proxy ]]; then echo 222;
      elif [[ \${MOCK_PID_CHANGE:-} == 1 && -e /tmp/control/reloaded ]]; then echo 333;
      else echo 111; fi
    elif [[ $1 == reload && $2 == apache2 ]]; then touch /tmp/control/reloaded;
    else echo 'Unexpected service operation' >&2; exit 1; fi ;;
  certbot) [[ \${MOCK_CERT_FAIL:-} != 1 ]] ;;
  install)
    # Namespace-root cannot chown to unmapped host UIDs. Preserve all other
    # install behaviour while ignoring only ownership in this fixture.
    args=()
    while (( $# )); do
      case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
    done
    /usr/bin/install "\${args[@]}" ;;
  a2ensite) ln -s "../sites-available/$1" "/etc/apache2/sites-enabled/$1"; touch /tmp/control/enabled ;;
  a2dissite) rm "/etc/apache2/sites-enabled/$1" /tmp/control/enabled ;;
  *) exit 1 ;;
esac
`;

async function fixture(t) {
  const scratch = path.resolve(tools, '../.amp/in');
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(path.join(scratch, 'setup-home-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const dir of ['etc/apache2/sites-available', 'etc/apache2/sites-enabled',
    'etc/letsencrypt/secrets', 'etc/letsencrypt/renewal', 'etc/letsencrypt/live',
    'etc/letsencrypt/renewal-hooks/deploy', 'var/www', 'bin', 'control']) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
  }
  await fs.writeFile(path.join(root, 'etc/letsencrypt/secrets/cloudflare.ini'), 'fixture only\n');
  await fs.writeFile(path.join(root, 'etc/apache2/sites-available/existing.conf'), 'existing site, leave untouched\n');
  for (const name of ['hostname', 'sshd', 'apache2ctl', 'systemctl', 'certbot', 'install', 'a2ensite', 'a2dissite']) {
    await fs.writeFile(path.join(root, 'bin', name), mocks, { mode: 0o755 });
  }
  return {
    root,
    async run(args, env = {}, script = 'setup-home-test.sh') {
      const result = spawnSync('bwrap', ['--unshare-all', '--uid', '0', '--gid', '0', '--ro-bind', '/', '/',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--bind', root + '/etc', '/etc', '--bind', root + '/var', '/var',
        '--bind', root + '/control', '/tmp/control', '--ro-bind', root + '/bin', '/usr/sbin',
        '--ro-bind', tools, '/tmp/scripts', '--setenv', 'PATH', '/usr/sbin:/usr/bin:/bin',
        ...Object.entries(env).flatMap(([key, value]) => ['--setenv', key, value]),
        '/bin/bash', script.startsWith('/') ? script : '/tmp/scripts/' + script, ...args], { encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      const calls = await fs.readFile(root + '/control/calls', 'utf8').catch(() => '');
      return { status: result.status, output: result.stdout + result.stderr, calls };
    }
  };
}

test('provisions isolated names and preserves the t entry point, with correctly scoped renewal hooks', options, async t => {
  for (const name of ['a', 'preview-2', 'a'.repeat(63), 't']) await t.test(name, async t => {
    const f = await fixture(t);
    const env = name === 'preview-2' ? { MOCK_VHOST: 'other-preview-2.4st.uk' } : {};
    const result = await f.run(name === 't' ? [] : [name], env, name === 't' ? 'setup-home-test-t.sh' : 'setup-home-test.sh');
    assert.equal(result.status, 0, result.output);
    const site = name + '.4st.uk';
    const conf = await fs.readFile(f.root + '/etc/apache2/sites-available/' + site + '.conf', 'utf8');
    assert.ok(conf.includes('ServerName ' + site));
    assert.ok(conf.includes('DocumentRoot /var/www/test-' + name));
    assert.ok(conf.includes('/etc/letsencrypt/live/' + site + '/fullchain.pem'));
    assert.ok(conf.includes('${APACHE_LOG_DIR}/' + site + '-access.log'));
    assert.equal(await fs.readFile(f.root + '/var/www/test-' + name + '/beacon.log', 'utf8'), '');
    assert.equal(await fs.readFile(f.root + '/etc/apache2/sites-available/existing.conf', 'utf8'), 'existing site, leave untouched\n');
    assert.ok(result.calls.includes('--cert-name ' + site + ' -d ' + site));
    assert.ok(result.calls.includes('systemctl reload apache2\n'));
    assert.doesNotMatch(result.calls, /systemctl (restart|stop|start)/);
    assert.match(result.output, new RegExp('SFTP test-' + name + '/ next'));
    const hook = '/etc/letsencrypt/renewal-hooks/deploy/' + site;
    const text = await fs.readFile(f.root + hook, 'utf8');
    assert.ok(text.includes('${RENEWED_LINEAGE:-}'));
    const syntax = spawnSync('sh', ['-n', f.root + hook]);
    assert.equal(syntax.status, 0);
    // Run the generated hook inside the same isolation, never a host service.
    const ignored = await f.run([], { RENEWED_LINEAGE: '/etc/letsencrypt/live/unrelated.4st.uk' }, hook);
    assert.equal(ignored.status, 0, ignored.output);
    assert.equal(ignored.calls, result.calls);
    const renewed = await f.run([], { RENEWED_LINEAGE: '/etc/letsencrypt/live/' + site }, hook);
    assert.equal(renewed.status, 0, renewed.output);
    assert.equal(renewed.calls.slice(ignored.calls.length), 'apache2ctl configtest\napache2ctl graceful\n');
  });
});

test('rejects unsafe or ambiguous names before any system command', options, async t => {
  for (const args of [[], ['one', 'two'], ['Preview'], ['preview.4st.uk'], ['../m'], ['-bad'], ['bad-'],
    ['bad_name'], ['a'.repeat(64)], ['x\nServerName m.4st.uk'], ['x;touch /tmp/injected']]) {
    const f = await fixture(t);
    const result = await f.run(args);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Usage:|Invalid name:/);
    assert.equal(result.calls, '');
  }
});

test('refuses existing paths, certificates, dangling symlinks and differently named existing vhosts', options, async t => {
  for (const relative of ['var/www/test-preview', 'etc/apache2/sites-available/preview.4st.uk.conf',
    'etc/letsencrypt/renewal-hooks/deploy/preview.4st.uk', 'etc/letsencrypt/live/preview.4st.uk',
    'etc/letsencrypt/renewal/preview.4st.uk.conf']) {
    const f = await fixture(t);
    await fs.symlink('/nonexistent-fixture-target', f.root + '/' + relative);
    const result = await f.run(['preview']);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /already exists/);
    assert.doesNotMatch(result.calls, /certbot|install|a2ensite|systemctl reload/);
    assert.equal(await fs.readlink(f.root + '/' + relative), '/nonexistent-fixture-target');
  }
  const f = await fixture(t);
  const result = await f.run(['m']);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Apache already configures m\.4st\.uk/);
  assert.doesNotMatch(result.calls, /certbot|install|a2ensite|systemctl reload/);
});

test('preflight failures and certificate failure do not enable or reload a site', options, async t => {
  for (const [env, reason] of [
    [{ MOCK_HOST: 'other' }, /Expected player\.opt9/],
    [{ MOCK_CHROOT: '/other' }, /SSH chroot is not/],
    [{ MOCK_CERT_FAIL: '1' }, /failed during certificate/]
  ]) {
    const f = await fixture(t);
    const result = await f.run(['preview'], env);
    assert.notEqual(result.status, 0);
    assert.match(result.output, reason);
    assert.doesNotMatch(result.calls, /install|a2ensite|systemctl reload/);
  }
  const f = await fixture(t);
  await fs.unlink(f.root + '/etc/letsencrypt/secrets/cloudflare.ini');
  const missing = await f.run(['preview']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /credential file is not readable/);
  assert.doesNotMatch(missing.calls, /certbot|install|a2ensite|systemctl reload/);
});

test('failed new config is disabled without reload, and changed service identity cannot report success', options, async t => {
  const f = await fixture(t);
  const invalid = await f.run(['preview'], { MOCK_CONFIG_FAIL: '1' });
  assert.notEqual(invalid.status, 0);
  assert.ok(invalid.calls.includes('a2dissite preview.4st.uk.conf'));
  assert.doesNotMatch(invalid.calls, /systemctl reload/);
  assert.deepEqual(await fs.readdir(f.root + '/etc/apache2/sites-enabled'), []);
  const g = await fixture(t);
  const changed = await g.run(['preview'], { MOCK_PID_CHANGE: '1' });
  assert.notEqual(changed.status, 0);
  assert.match(changed.output, /failed during service-pid-verification/);
  assert.doesNotMatch(changed.output, /configured\. Upload/);
});
