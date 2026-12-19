import assert from 'node:assert/strict';
import test from 'node:test';
import { loadWechatPages } from './wechat-pages.mjs';
import { withRatingDeltas } from '../cloudrun/features/draw-engine.js';

// Exercise the real form and confirmation callback even on machines without MySQL.
function open(stage, side, { reported, meId=300, rev }={}) {
  const modals = [], requests = [];
  const screen = loadWechatPages({ showModal: modal => modals.push(modal) }).openDraw();
  const game = { a: 101, b: 205, an: '甲', bn: '乙', pair: '甲 对 乙', table_no: 2 };
  if (stage !== 'tie') game.match = 971;
  if (reported) game.reported=reported;
  screen.setData({ page: { stage, games: [{}, game], meId, rev, doubleCheck:!!reported } });
  screen.send = (action, body) => requests.push([action, JSON.parse(JSON.stringify(body))]);
  screen.openJudge({ currentTarget: { dataset: { index: 1, id: game[side] } } });
  const input = (key, value) => screen.judgeInput({ currentTarget: { dataset: { key } }, detail: { value } });
  const confirm = confirm => {
    screen.submitJudge();
    modals.shift().success({ confirm });
  };
  return { input, confirm, requests, screen, modals };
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

test('复核加赛可退回重录，取消不提交，确认使用打开表单时的版本', () => {
  const { screen, modals, requests } = open('tie', null, { reported:{by:400,score:[11,9]}, rev:'first' });
  assert.equal(screen.data.judge.pending, true);
  assert.deepEqual([screen.data.judge.a,screen.data.judge.b], [11,9]);
  screen.returnJudge();
  modals.shift().success({confirm:false});
  assert.equal(requests.length, 0);
  screen.returnJudge();
  screen.data.page.rev='second';
  modals.shift().success({confirm:true});
  assert.deepEqual(requests, [['judge', {rev:'first',table:2,returnReport:true}]]);
});

test('加赛录入人和旧记录中的参赛录入人不能触发复核通过', () => {
  for (const by of [300,101]) {
    const { screen, modals, requests } = open('tie', null, { reported:{by,score:[9,11]}, rev:'r' });
    screen.submitJudge();
    assert.equal(modals.length, 0);
    screen.returnJudge();
    modals.shift().success({confirm:true});
    assert.deepEqual(requests, [['judge', {rev:'r',table:2,returnReport:true}]]);
  }
  const { confirm, requests } = open('tie', null, { reported:{by:400,score:[9,11]}, rev:'new' });
  confirm(true);
  assert.deepEqual(requests, [['judge', {rev:'new',table:2,score:[9,11]}]]);
});

test('另一位管理员复核伤退时，使用原弃权方、原因和中断局分', () => {
  const reported={by:400,playerId:205,reason:'受伤无法继续',partial:[[11,8],[4,6]]};
  const { screen, confirm, requests } = open('ko', null, {reported,rev:'r'});
  assert.match(screen.data.judge.title,/乙.*弃权/);
  assert.equal(screen.data.judge.partial,'11:8 4:6');
  confirm(true);
  assert.deepEqual(requests, [['judge', {
    rev:'r',table:2,matchId:971,playerId:205,reason:reported.reason,partial:reported.partial,
  }]]);
});

test('已结赛成绩按最新流水汇总两侧水平分，保留核定名次和赛季分，忽略作废场次', () => {
  const stored=[
    {id:101,rank:1,points:40,delta:49},
    {id:205,rank:2,points:28,delta:-49},
    {id:302,rank:3,points:0,delta:0},
  ];
  const updated=withRatingDeltas(stored,[
    {a:101,b:205,status:'confirmed',a_delta:60,b_delta:-58},
    {a:205,b:101,status:'confirmed',a_delta:-15,b_delta:15},
    {a:302,b:205,status:'void',a_delta:77,b_delta:-77},
  ]);
  assert.deepEqual(updated,[{...stored[0],delta:75},{...stored[1],delta:-73},stored[2]]);
  assert.equal(stored[0].delta,49);
});

test('单局加赛右方伤退录入及复核均只提交中断局分',()=>{
  const form=open('tie','b');
  form.input('reason','伤退');
  form.input('partial','4:6');
  form.confirm(true);
  const report={table:2,playerId:205,reason:'伤退',partial:[[4,6]]};
  assert.deepEqual(form.requests,[['judge',report]]);
  const review=open('tie',null,{reported:{...report,by:299}});
  review.confirm(true);
  assert.deepEqual(review.requests,form.requests);
});
