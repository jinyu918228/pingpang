import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreRights} from '../../cloudrun/features/official.js';
import {source} from '../wechat-pages.mjs';

const rights=(id,status,mode,double_check=false,a_ok=false)=>scoreRights(
  {a:1,b:2,id:41,status,reporter:status==='reported'?2:null,a_ok},
  {me:{id},manager:id!==4,managers:[2],staff:[],mode,double_check}
);
test('两个管理者都参赛时，管理员模式不能自审，双方模式不能代确认或重复确认',()=>{
  for(const id of [1,2]){
    assert.ok(!rights(id,'reported','admin').includes('confirm'));
    assert.ok(rights(id,'reported','players').includes('confirm'));
  }
  assert.ok(rights(2,'scheduled','players').includes('report'));
  assert.ok(!rights(1,'reported','players',false,true).includes('confirm'));
  assert.ok(!rights(3,'reported','players').includes('confirm'));
  assert.ok(!rights(4,'scheduled','players').includes('report'));
});

test('参赛双方确认开启强制双人复核时，须由有权限的第三人录分',()=>{
  for(const id of [1,2])assert.deepEqual(rights(id,'scheduled','players',true),[]);
  assert.ok(rights(3,'scheduled','players',true).includes('report'));
  assert.ok(!rights(4,'scheduled','players',true).includes('report'));
  const help=source('pages/official/index.wxml');
  assert.match(help,/mode===2 && double_check}}"[^>]*>须由有记分权限的第三人录入/);
  assert.match(help,/mode===2}}"[^>]*>有记分权限的参赛者可录入自己的比赛/);
});
