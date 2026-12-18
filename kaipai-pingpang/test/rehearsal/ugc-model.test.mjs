import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { mobileNumber } from '../../cloudrun/features/public.js';

// Load the same CommonJS file as the mini program, without any device APIs.
const module = { exports: {} };
const source = readFileSync(new URL('./ugc-model.js', import.meta.url), 'utf8');
runInNewContext(source, { module });
const start = () => module.exports(mobileNumber);
const jpg = 'data:image/jpeg;base64,';
const png = 'data:image/png;base64,';
// Synthetic strings exercise the prefix and character limits only.
const image = jpg + 'QUJD';

test('手机号昵称直接拦截，不产生待审记录，正常昵称通过后仍须原样重交', () => {
  const q = start();
  for (const value of ['130 0000 0981', '＋８６　１３0-0000-0981', '球友13\u200b0（0000）0981', '', '  ', '球'.repeat(31)]) {
    assert.equal(q.submit('nickname', value).status, 'blocked');
  }
  assert.equal(q.pending().length, 0);
  const repeated = module.exports(new RegExp(mobileNumber.source, 'g'));
  for (let i = 0; i < 2; i++) assert.equal(repeated.submit('nickname', '130 0000 0981').status, 'blocked');
  const nickname = '周末球友11比9';
  const first = q.submit('nickname', '  ' + nickname + ' ');
  assert.equal(first.status, 'pending');
  assert.equal(q.submit('nickname', nickname).id, first.id);
  assert.deepEqual(Array.from(q.pending(), item => ({ ...item })), [{ id: first.id, kind: 'nickname', value: nickname }]);
  assert.equal(q.review(first.id, 'allow'), true);
  assert.equal(q.saved('nickname'), null);
  assert.equal(q.submit('nickname', nickname + '改').status, 'pending');
  assert.equal(q.submit('nickname', nickname).status, 'saved');
  assert.equal(q.saved('nickname'), nickname);
});

test('头像限 JPG 或 PNG，海报限 JPG，初筛字符数包含数据前缀', () => {
  const q = start();
  for (const [kind, prefix, limit] of [['avatar', jpg, 84000], ['avatar', png, 84000], ['poster', jpg, 30000]]) {
    const atLimit = prefix.padEnd(limit, 'A');
    assert.equal(q.submit(kind, atLimit).status, 'pending');
    assert.equal(q.submit(kind, atLimit + 'A').status, 'blocked');
  }
  for (const value of [null, 15, '', jpg, png, jpg + '??', 'data:image/gif;base64,QUJD']) {
    assert.equal(q.submit('avatar', value).status, 'blocked');
  }
  assert.equal(q.submit('poster', png + 'QUJD').status, 'blocked');
  assert.equal(q.submit('cover', image).status, 'blocked');
  assert.equal(q.pending().length, 3);
});

test('同一张图跨用途或不同场次须另审，拒绝新图不替换已有图片', () => {
  const q = start();
  const avatar = q.submit('avatar', image);
  assert.equal(q.review(avatar.id, 'allow'), true);
  assert.equal(q.saved('avatar'), null);
  assert.equal(q.submit('avatar', image).status, 'saved');
  const poster = q.submit('poster', image);
  assert.equal(poster.status, 'pending');
  assert.notEqual(poster.id, avatar.id);
  assert.equal(q.review(poster.id, 'allow'), true);
  assert.equal(q.saved('poster'), null);
  assert.equal(q.submit('poster', image).status, 'saved');
  const changed = jpg + 'QUJE';
  for (const kind of ['avatar', 'poster']) {
    const next = q.submit(kind, changed);
    assert.equal(next.status, 'pending');
    assert.equal(q.review(next.id, 'deny'), true);
    assert.equal(q.submit(kind, changed).status, 'denied');
    assert.equal(q.saved(kind), image);
  }
  assert.equal(q.pending().length, 0);
  const another = start();
  assert.equal(another.saved('poster'), null);
  assert.equal(another.submit('poster', image).status, 'pending');
  assert.equal(q.pending().length, 0);
});

test('待审快照不能改写原件，错误编号、非法结论和重复审核均不生效', () => {
  const q = start();
  const { id } = q.submit('nickname', '待审核的球友');
  const items = q.pending();
  items[0].value = '新内容';
  items[0].decision = 'allow';
  items.pop();
  assert.equal(q.pending()[0].value, '待审核的球友');
  assert.equal(q.review(id + 1, 'allow'), false);
  assert.equal(q.review(id, 'other'), false);
  assert.equal(q.review(id, 'deny'), true);
  assert.equal(q.review(id, 'allow'), false);
  assert.equal(q.submit('nickname', '待审核的球友').status, 'denied');
  assert.equal(q.saved('nickname'), null);
});

test('待审达到十项时仍可核对旧记录，处理一条后可再次送审', () => {
  const q = start();
  for (let i = 0; i < 10; i++) assert.equal(q.submit('nickname', '球友' + i).status, 'pending');
  assert.equal(q.submit('nickname', '球友10').status, 'blocked');
  const first = q.submit('nickname', '球友0');
  assert.equal(first.status, 'pending');
  assert.equal(q.review(first.id, 'allow'), true);
  assert.equal(q.submit('nickname', '球友10').status, 'pending');
  assert.equal(q.submit('nickname', '球友0').status, 'saved');
  assert.equal(q.pending().length, 10);
});
