import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('Muse hook stays silent when idle and wakes once per version', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kody-muse-hook-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runtime = join(temp, 'runtime.sh');
  writeFileSync(runtime, [
    'silent() { printf "silent\\n"; }',
    'wake() { printf "wake %s\\n" "$2"; }'
  ].join('\n'));
  writeFileSync(join(temp, 'curl'), [
    '#!/bin/bash',
    'set -euo pipefail',
    'conf=$(cat)',
    '[[ "$conf" == \'header = "Authorization: Bearer local-test-wake"\' ]]',
    '[[ "$*" == *\'--max-time 22\'* ]]',
    '[[ "${!#}" == \'https://test.invalid/wake/muse?wait=15\' ]]',
    'while [[ "$1" != --output ]]; do shift; done',
    'printf "%s" "$MOCK_RESPONSE" > "$2"',
    'printf "%s" "$MOCK_STATUS"'
  ].join('\n'), { mode: 0o700 });

  const hook = fileURLToPath(new URL('../scripts/muse-relay-hook.sh', import.meta.url));
  const poll = (status, body, dryRun) => {
    const result = spawnSync('bash', [hook], {
      encoding: 'utf8',
      env: {
        ...process.env, PATH: temp + ':' + process.env.PATH, HATCH_HOOK_RUNTIME: runtime,
        KODY_WAKE_ROUTER_ORIGIN: 'https://test.invalid', KODY_MUSE_STATE_DIR: join(temp, 'state'),
        MUSE_WAKE_TOKEN: 'local-test-wake', MOCK_STATUS: status, MOCK_RESPONSE: JSON.stringify(body),
        HATCH_HOOK_DRY_RUN: dryRun ? '1' : '0'
      }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const first = { pending: true, recipient: 'muse', version: '101', correlationId: 'initial' };
  assert.equal(poll('204', null), 'silent');
  assert.equal(poll('200', { ...first, recipient: 'grokbot' }), 'silent');
  const expected = 'wake {"recipient":"muse","version":"101","correlationId":"initial"}';
  assert.equal(poll('200', first, true), expected);
  assert.equal(poll('200', first), expected);
  assert.equal(poll('200', { ...first, correlationId: 'changed' }), 'silent');
  assert.equal(poll('200', { ...first, version: '102' }), expected.replace('101', '102'));
  assert.equal(poll('200', first), 'silent');
});
