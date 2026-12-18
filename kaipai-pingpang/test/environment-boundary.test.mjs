import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {checkDatabase, checkServer} from '../cloudrun/guard.js';

const root = new URL('../', import.meta.url);
const production = 'qtwprod-d1gjhryr711fe7524';
const rejected = ['', 'qtwtest-d0g01s0jma94e8225', 'unknown-env-20261217'];

test('正式构建只接受指定的上海正式环境，空值、测试环境和其他合法环境均被拒绝', () => {
  // Run read_target itself. Only substitute the content returned by read_text in
  // this subprocess. No writes to target.json, staging directory or bytecode.
  const result = execFileSync('python3', ['-B', '-X', 'utf8', '-c', `
import json, sys
from unittest.mock import patch
import build

original = build.read_target()
accepted = []
for env in json.load(sys.stdin):
    value = json.dumps(dict(original, cloudEnv=env))
    with patch('pathlib.Path.read_text', return_value=value):
        try:
            build.read_target()
        except SystemExit:
            continue
        accepted.append(env)
print(json.dumps([original['cloudEnv'], accepted]))
`], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: {PATH: process.env.PATH, TMPDIR: process.env.TMPDIR},
    input: JSON.stringify([production, ...rejected])
  });
  assert.deepEqual(JSON.parse(result), [production, [production]]);
});

// Only the argument-checking functions run. No database or HTTP client is used.
const fixture = {
  WECHAT_APPID: 'wxbeb5aa45e6b25ae6', NODE_ENV: 'production', COOKIE_SECURE: 'true',
  WECHAT_TRUST_CLOUD_IDENTITY: 'true', DEV_WECHAT_LOGIN: 'false',
  MYSQL_ADDRESS: 'fixture.invalid:3306', MYSQL_DATABASE: 'kaipai_pingpang',
  MYSQL_USERNAME: 'kaipaipp', MYSQL_PASSWORD: 'synthetic-only'
};

test('运行时校验使用当前源码，正确的云环境和未注入环境变量的本地工具仍可用', () => {
  assert.deepEqual(readFileSync(new URL('src/guard.js', root)),
    readFileSync(new URL('cloudrun/guard.js', root)));
  for (const check of [checkServer, checkDatabase]) {
    check({...fixture, CBR_ENV_ID: production});
    check({...fixture});
  }
});

for (const [label, check] of [['服务启动', checkServer], ['数据库连接前', checkDatabase]]) {
  test(label + '拒绝显式空环境、测试环境和未知环境，即使应用、库名与账号均正确', () => {
    const accepted = rejected.filter(CBR_ENV_ID => {
      try { check({...fixture, CBR_ENV_ID}); return true; }
      catch (error) { assert.ok(error instanceof Error); return false; }
    });
    assert.deepEqual(accepted, []);
  });
}
