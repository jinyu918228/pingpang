import assert from 'node:assert/strict'
import {computeClubScores} from '../cloudrun/rules.js'
import {changePolicy} from '../cloudrun/features/event.js'
import {finalTable,ranked} from '../cloudrun/features/draw-engine.js'
import {test} from 'node:test'

test('跨馆正式对局逐场累计，同站重复也计入',()=>{
  for (const n of [8,1]) {
    const {influenceScore,starLevel}=computeClubScores({crossClubMatches:n,calibratedNewPlayers:1})
    assert.deepEqual([influenceScore,starLevel],n===8?[79,2]:[23,1])
  }
})

test('连续改期逐次判断，恰好两小时无需重确认',()=>{
  const time=(hour,min=0)=>new Date(Date.UTC(2026,11,30,hour-8,min))
  const ev=(hour,min)=>({starts_at:time(hour,min),original_start:time(9),deadline:time(8)})
  for(const [x,y,m,major] of [[9,11,0,false],[11,13,0,false],[9,13,0,true],[9,11,1,true]])
    assert.equal(changePolicy(ev(x),ev(y,m),2,time(7)).major,major)
})

test('先在原同分组比较局比和分比，再对仍并列的人重算',()=>{
  const ids=['甲','乙','丙','丁','戊','己'], wins=['乙丙','丙丁','丁己','甲己','甲乙丙丁','戊甲乙']
  const scores=wins.flatMap((w,i)=>Array.from(w,b=>({a:ids[i],b,win:ids[i],games:i?[[11,7],[11,7]]:[[11,7],[7,11],[11,7]]})))
  assert.equal(new Set(scores.map(m=>[m.a,m.b].sort().join())).size,15)
  const rank=ranked(ids,scores)
  assert.equal(rank.buckets.flat().join(''),'戊己乙甲丙丁')
})

test('仅轮空与对手弃权夺冠，保留名次且不发赛季分',()=>{
  const sheet={ids:[1,2,3],groups:[],brackets:[[{a:1},{a:3,b:2}],[{a:1,b:3}]],withdrawn:[]}
  const games=[{a:3,b:2,round:1,stage:'ko',slot:1,win:3,status:'confirmed',games:[[11,7],[11,7]]},{a:1,b:3,round:2,stage:'ko',slot:0,win:1,status:'void',withdrawn_player:3}]
  assert.deepEqual(finalTable(sheet,games,{mode:'knockout'},'T1').map(p=>[p.id,p.rank,p.points]),[[1,1,0],[3,2,28],[2,3,18]])
})
