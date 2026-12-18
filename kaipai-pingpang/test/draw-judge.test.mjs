import assert from 'node:assert/strict';
import test from 'node:test';
import { loadWechatPages } from './wechat-pages.mjs';

// Exercise the real form and confirmation callback even on machines without MySQL.
function open(stage, side) {
  const modals = [], requests = [];
  const screen = loadWechatPages({ showModal: modal => modals.push(modal) }).openDraw();
  const game = { a: 101, b: 205, an: '甲', bn: '乙', pair: '甲 对 乙', table_no: 2 };
  if (stage !== 'tie') game.match = 971;
  screen.setData({ page: { stage, games: [{}, game] } });
  screen.send = (action, body) => requests.push([action, JSON.parse(JSON.stringify(body))]);
  screen.openJudge({ currentTarget: { dataset: { index: 1, id: game[side] } } });
  const input = (key, value) => screen.judgeInput({ currentTarget: { dataset: { key } }, detail: { value } });
  const confirm = confirm => {
    screen.submitJudge();
    modals.shift().success({ confirm });
  };
  return { input, confirm, requests };
}

test('固定赛程左方伤退，取消不提交，确认后携带对局编号和中断局分', () => {
  const { input, confirm, requests } = open('group', 'a');
  input('reason', '无法继续');
  input('partial', '11:9，3：5');
  confirm(false);
  assert.equal(requests.length, 0);
  confirm(true);
  assert.deepEqual(requests, [['judge', {
    table: 2, playerId: 101, matchId: 971, reason: '无法继续', partial: [[11,9],[3,5]],
  }]]);
});

test('淘汰赛右方未到，提交正确对局编号，未打不上传比分', () => {
  const { input, confirm, requests } = open('ko', 'b');
  input('reason', '未到场');
  confirm(true);
  assert.deepEqual(requests, [['judge', { table: 2, playerId: 205, matchId: 971, reason: '未到场' }]]);
});

test('同分加赛仍单独提交一局比分', () => {
  const { input, confirm, requests } = open('tie');
  input('a','12');
  input('b','10');
  confirm(true);
  assert.deepEqual(requests, [['judge', { table: 2, score: [12,10] }]]);
});
