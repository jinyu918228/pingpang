import assert from 'node:assert/strict';
import test from 'node:test';
import {canFieldLineup,validateLineup} from '../cloudrun/features/team.js';

test('限分组三人上场可行性按报名核定分判断，包含边界，允许高分替补',()=>{
  assert.equal(canFieldLineup([1600,1600],4000),false);
  assert.equal(canFieldLineup([1600,1600,null],4000),false);
  assert.equal(canFieldLineup([1600,1600,1600],4000),false);
  assert.equal(canFieldLineup([1600,1600,1600,801],4000),false);
  const ratings=Object.freeze([1600,1600,1600,800,1800]);
  assert.equal(canFieldLineup(ratings,4000),true);
  const pairs=ratings.map((_,i)=>({a:i+1,b:i+6}));
  const left=new Map(pairs.map(({a},i)=>[a,ratings[i]]));
  const right=new Map(pairs.map(({b})=>[b,800]));
  assert.deepEqual(validateLineup(pairs.slice(1,4),left,right,4000),[4000,2400]);
  assert.throws(()=>validateLineup(pairs.slice(0,3),left,right,4000),/团队总分上限/);
  assert.throws(()=>validateLineup(pairs,left,right,4000),/团队总分上限/);
});
