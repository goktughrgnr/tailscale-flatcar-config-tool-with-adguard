const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');

const fields = {};
const get = id => fields[id] ??= { value: '', checked: false, addEventListener() {} };
const app = vm.createContext({
    document: { getElementById: get, addEventListener() {} },
    template: {
        ignition: { version: '3.3.0' },
        systemd: { units: [{ name: 'tailscale.service' }] },
        storage: { files: [] }
    }
});
vm.runInContext(readFileSync(require.resolve('../script.js'), 'utf8') +
    '\nignitionTemplate = template;', app);

async function preview(enabled) {
    get('enableAdGuardDNS').checked = enabled;
    get('adguardDnsIp').value = '100.80.2.3';
    await app.updatePreview();
    return JSON.parse(get('configPreview').textContent);
}

test('only valid tailnet addresses other than Quad100 pass', () => {
    for (const ip of ['100.64.0.1', '100.127.255.254', ' 100.80.2.3 '])
        assert.equal(app.isAdGuardIp(ip), true);
    for (const ip of ['', '100.100.100.100', '100.999.999.999', '100.63.2.1',
        '100.128.0.1', '100.64.0.256', '100.64.01.2', '100.64.1'])
        assert.equal(app.isAdGuardIp(ip), false);
});

test('DNS settings are opt-in and never hardcode a bootstrap resolver', async () => {
    const config = await preview(true);
    assert.deepEqual(config.storage.files, []);
    assert.equal(config.storage.links[0].target, '/run/systemd/resolve/stub-resolv.conf');
    const unit = config.systemd.units.find(u => u.name === 'adguard-dns.service');
    assert.ok(unit.enabled);
    assert.match(unit.contents, /default-route tailscale0 no\nExecStartPre=.*dns tailscale0 100\.80\.2\.3/);
    assert.match(unit.contents, /ExecStopPost=-\/usr\/bin\/resolvectl revert tailscale0/);
    assert.match(unit.contents, /Restart=always/);
    const off = await preview(false);
    assert.deepEqual(off.storage, { files: [] });
    assert.equal(off.systemd.units.length, 1);
});

test('failed first probe prevents routing and a later outage exits for cleanup', async () => {
    const unit = (await preview(true)).systemd.units[1];
    const command = unit.contents.match(/^ExecStart=\/usr\/bin\/bash -ec '(.+)'$/m)[1];
    for (const first of [0, 1]) {
        const result = spawnSync('bash', ['-ec', `
            count=0
            timeout() { count=$((count+1)); [ "$count" -le ${first} ]; }
            resolvectl() { echo "$@"; }
            sleep() { [ "$count" -lt 3 ]; }
            ${command}
        `], { encoding: 'utf8', timeout: 2000 });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout.trim(), first ? 'domain tailscale0 ~.' : '');
    }
});
