import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fail} from '../cloudrun/features/errors.js';
import {checkPlacementLimits,correctedPlacements} from '../cloudrun/features/awards.js';

test('名次按整张成绩单累计，前四、前八、前十六均不能再加一人，完赛参与不限人数',()=>{
  const places=['champion','runner_up','semifinal','semifinal',
    ...Array(4).fill('quarterfinal'),...Array(8).fill('top16'),...Array(12).fill('participant')];
  const standings=new Map(places.map((place,i)=>[i,place]));
  checkPlacementLimits(standings,fail);
  for(const [place,label] of [['semifinal','四强'],['quarterfinal','八强'],['top16','十六强']]){
    standings.set(16,place);
    assert.throws(()=>checkPlacementLimits(standings,fail),error=>error.status===409&&error.message.includes(label));
    standings.set(16,'participant');
  }
  // The replacement and departure appear in the same submitted sheet.
  standings.set(16,'semifinal');
  standings.delete(2);
  checkPlacementLimits(standings,fail);
});

test('两人一场仅在冠亚军完整时按胜负核正，不凭空补发或影响其他人',()=>{
  const match={a:3,b:5},champion={player_id:3,placement:'champion'},runner={player_id:5,placement:'runner_up'};
  assert.deepEqual(correctedPlacements([runner,champion],match,5,true),[
    {player_id:5,before:'runner_up',placement:'champion'},
    {player_id:3,before:'champion',placement:'runner_up'},
  ]);
  assert.deepEqual(correctedPlacements([champion,runner],match,3,true),[]);
  assert.deepEqual(correctedPlacements([champion],match,5,true),[
    {player_id:3,before:'champion',placement:'withdraw'},
  ]);
  assert.deepEqual(correctedPlacements([{player_id:7,placement:'semifinal'},runner],match,5,false),[
    {player_id:5,before:'runner_up',placement:'withdraw'},
  ]);
});
