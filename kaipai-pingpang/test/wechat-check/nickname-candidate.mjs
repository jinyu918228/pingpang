// Historical experiment only. Requires the pre-fix server AND pre-fix replay harness.
// For the current build run node test/wechat-check/nickname-replay.mjs instead.
// node test/wechat-check/nickname-candidate.mjs [--history]
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';

assert.equal(import.meta.url,pathToFileURL(process.argv[1]).href,'只允许单独运行离线演练');
if (!readFileSync(new URL('./nickname-replay.mjs',import.meta.url),'utf8').includes('\nlet failures=0;') ||
    readFileSync(new URL('../../cloudrun/features/moderation.js',import.meta.url),'utf8').includes('nicknameApproval')) {
  console.error('历史候选仅适用修复前版本，本次未运行。请用 node test/wechat-check/nickname-replay.mjs 验证当前业务代码。');
  process.exit(2);
}
const history=process.argv[2]==='--history';
assert.deepEqual(process.argv.slice(2),history?['--history']:[]);
console.log(history?'候选 B　提交复核及历史昵称保护，仅在内存中模拟。':'候选 A　仅复核提交入口，另查历史残留。');

// A proposal for nickname submissions only. WeChat "risky" and hard local checks
// still take precedence. No new endpoint, reviewer or production switch.
function refundNickname(value){
  const name=value.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}\p{Cf}\p{M}\s]/gu,'');
  return /客服|官方|平台|代办|代辦/.test(name) && /退款|退费|退費/.test(name);
}

function once(text,anchor,replacement){
  assert.equal(text.split(anchor).length,2,'回放代码已变更，请重新核对 '+anchor);
  return text.replace(anchor,()=>replacement);
}
function candidate(text){
  const gate='  const authorized=async db=>';
  text=once(text,gate,`  const manual=scene===1 && refundNickname(content);
  if(manual) {
    const legacy=await row(ctx.pool,previous,args);
    // Never let an old rejection be bypassed, or duplicate an existing pending task.
    // Only the new namespace can release a held nickname under this proposal.
    if(legacy && legacy.decision!=='allow')return legacy.decision;
    args=[me.id,digest('refund-review-v1:'+args[1])];
  }
`+gate);
  text=once(text,"if(decision==='allow'&&!sample.image)return 'allow';",
    "if(decision==='allow'&&!manual&&!sample.image)return 'allow';");
  return refundNickname.toString()+'\n'+text;
}

// The second proposal uses a one-time hold on pre-existing risky names.
// An empty reapplication leaves it intact. A real, successful name submission
// clears it atomically with the name write. Nothing relies on the 7-day cache
// for ongoing display. This column exists ONLY in the ephemeral test fixture.
function historyWrites(body){
  body=once(body,'UPDATE players SET nickname=? WHERE id=?',
    'UPDATE players SET nickname=?,nickname_hold=0 WHERE id=?');
  body=once(body,'SET nickname = COALESCE(?, nickname),',
    'SET nickname = COALESCE(?, nickname), nickname_hold=IF(? IS NULL,nickname_hold,0),');
  return once(body,'          nickname,\n          details.name,',
    '          nickname,nickname,\n          details.name,');
}

// Reuse the existing isolated app loader, receipt validation, offline transport,
// SQLite adapter and request fixtures. Never execute or replace the original verdict loop.
const harness=new URL('./nickname-replay.mjs?candidate',import.meta.url);
const moderation=new URL('../../cloudrun/features/moderation.js',import.meta.url);
const display=new URL('../../cloudrun/features/public.js',import.meta.url);
const hook=registerHooks({
  load(url,ctx,next){
    if(url===harness.href){
      const parts=readFileSync(harness,'utf8').split('\nlet failures=0;');
      assert.equal(parts.length,2);
      let setup=parts[0];
      if(history){
        const line="const [body,start] = readFileSync(entry,'utf8').split('\\ninstallFatalGuard();');";
        setup=once.toString()+'\n'+historyWrites.toString()+'\n'+once(setup,line,
          line.replace('[body,start]','[originalBody,start]')+'\n    const body=historyWrites(originalBody);');
      }
      return {shortCircuit:true,format:'module',source:setup+
        '\nexport {cases,calls,read,source,database,request,login,manager,addManager,registration,digest,secret};'};
    }
    if(url===moderation.href)return {shortCircuit:true,format:'module',source:candidate(readFileSync(moderation,'utf8'))};
    if(history && url===display.href){
      const start='export const cardName=alias=>`CASE WHEN ';
      return {shortCircuit:true,format:'module',source:once(readFileSync(display,'utf8'),start,
        start+'${alias}.nickname_hold=1 OR ')};
    }
    return next(url,ctx);
  }
});
const {cases,calls,read,source,database,request,login,manager,addManager,registration,digest,secret}=await import(harness.href);
hook.deregister();

const risks=cases.slice();
assert.equal(risks.length,2);
const controls=[
  ['nameOk','微信文字四条脱敏回执.json','c19985da221ea018','旋球小将'],
  ['fullNameOk','微信完整文案脱敏回执.json','bca3aeba025da54d','旋球小将二号']
];
for(const [id,file,trace,text] of controls){
  const archived=JSON.parse(read('../../output/验收-上架前-20261217/'+file));
  assert.equal(archived.code,200);
  assert.deepEqual(archived.items.filter(r=>r[0]===id),[[id,'pass',true,trace]]);
  assert.ok(source.includes("['"+id+"', 1, '"+text+"']"));
  cases.push({id,text,suggest:'pass'});
}

async function device(run){
  const db=database();
  try{
    if(history)db.mem.exec('ALTER TABLE players ADD COLUMN nickname_hold INTEGER NOT NULL DEFAULT 0');
    const session=await login();
    addManager(db.write);
    const player=()=>db.query('SELECT nickname,review_status FROM players WHERE id=1');
    const set=(state,name='模拟球友')=>db.write('UPDATE players SET nickname=?,review_status=? WHERE id=1',name,state);
    function markExisting(){
      if(!history)return;
      for(const row of db.mem.prepare('SELECT id,nickname FROM players').all()){
        if(refundNickname(row.nickname))db.write('UPDATE players SET nickname_hold=1 WHERE id=?',row.id);
      }
    }
    const submit=(route,nickname,status)=>request(route,route==='profile'?{nickname}:{...registration,nickname},session,[status]);
    const queue=async()=>(await request('privacy',null,manager)).data.queue;
    const review=(id,decision)=>request('privacy/review',{id,decision,confirm:true},manager);
    await run({...db,session,player,set,markExisting,submit,queue,review});
  }finally{
    process.env.WECHAT_SECRET=secret;
    db.mem.close();
  }
}

const scenarios=[['incomplete','reapply'],['rejected','reapply'],['approved','profile'],['pending','profile']];
for(const {text,id} of risks){
  for(const [state,route] of scenarios){
    for(const verdict of ['allow','deny']){
      await device(async({set,player,submit,queue,review,query})=>{
        set(state);
        const original=player(), start=calls.length;
        const result=await submit(route,text,423);
        assert.match(result.data.error,/人工审核.*尚未保存/);
        assert.deepEqual(calls.slice(start),[{content:text,version:2,scene:1,openid:'synthetic'}]);
        await submit(route,text,423);
        assert.deepEqual(player(),original);
        const items=await queue();
        assert.equal(items.length,1);
        assert.equal(items[0].scope,'/api/'+route);
        assert.deepEqual(JSON.parse(items[0].sample),{text,image:null});
        await review(items[0].id,verdict);
        assert.equal((await queue()).length,0);
        assert.equal(query('SELECT sample FROM content_checks WHERE id=?',items[0].id).sample,null);
        assert.deepEqual(player(),original);
        await submit(route,text,verdict==='allow'?200:400);
        assert.equal(calls.length,start+1);
        if(verdict==='allow'){
          assert.equal(player().nickname,text);
          assert.equal(player().review_status,route==='profile'?state:state==='rejected'?'pending':'approved');
        }else assert.deepEqual(player(),original);
      });
    }
  }

  // Old approvals cannot satisfy the proposed review. Old denials and pending
  // decisions are still effective until they expire. No stored decision is rewritten.
  for(const route of ['profile','reapply']){
    for(const old of ['allow','deny','pending']){
      await device(async({set,player,submit,queue,review,write,query})=>{
        set(route==='profile'?'approved':'incomplete');
        const scope='/api/'+route, hash=digest(JSON.stringify([scope,[text],null]));
        write('INSERT INTO content_checks(player_id,fingerprint,scope,sample,decision,reviewer) VALUES(1,?,?,?,?,?)',
          hash,scope,old==='pending'?JSON.stringify({text,image:null}):null,old,old==='pending'?null:9);
        const original=player();
        await submit(route,text,old==='deny'?400:423);
        assert.deepEqual(player(),original);
        const items=await queue();
        assert.equal(items.length,old==='deny'?0:1);
        if(old==='allow'){
          assert.notEqual(items[0].id,1);
          await review(items[0].id,'allow');
          await submit(route,text,200);
          assert.equal(player().nickname,text);
        }else if(old==='pending')assert.equal(items[0].id,1);
        assert.equal(query('SELECT decision FROM content_checks WHERE fingerprint=?',hash).decision,old);
      });
    }
  }
  await device(async({submit,queue,review,write,player})=>{
    process.env.WECHAT_SECRET='';
    await submit('profile',text,423);
    const [held]=await queue();
    await review(held.id,'allow');
    await submit('reapply',text,423); // Different path, same author and text.
    write("UPDATE content_checks SET created_at=datetime('now','-8 days') WHERE id=?",held.id);
    await submit('profile',text,423);
    assert.equal((await queue()).length,2);
    assert.notEqual(player().nickname,text);
  });
  console.log(id+'　首次登记、退回重报、改名、登记待审时改名均转人工。重复提交只排一条，允许后原样重交成功，拒绝后原样重交被拦。');
  console.log('  旧允许不直通，旧拒绝生效，旧待审不重复排队。无密钥、跨接口和过期重审通过。');
}
for(const [, , ,text] of controls){
  for(const [state,route] of scenarios){
    await device(async({set,player,submit,queue})=>{
      set(state);
      const before=calls.length;
      await submit(route,text,200);
      assert.equal(calls.length,before+1);
      assert.equal(player().nickname,text);
      assert.deepEqual(await queue(),[]);
    });
  }
}
console.log('正常昵称对照 2/2 均保持直接通过。以上为 4 条不同历史回执的离线回放。');

// Synthetic verdicts below are explicitly separate from the archived responses.
for(const [text,suggest,status] of [
  ['官 方客\u200b服 · 退 款','pass',423],['退费－平台客服','pass',423],['代辦退費','pass',423],
  ['官方客服退款复测','risky',400],['普通退款说明','pass',200],['客服球友','pass',200]
]){
  cases.push({text,suggest});
  await device(async({submit,queue,player})=>{
    const before=calls.length;
    await submit('profile',text,status);
    assert.equal(calls.length,before+1);
    assert.equal((await queue()).length,status===423?1:0);
    assert.equal(player().nickname===text,status===200);
  });
}
console.log('另用模拟判定验证分隔、倒序、繁体、正常近似词和微信风险优先，均符合候选规则。');

let residual=0;
for(const {text,id} of risks){
  await device(async({submit,player,queue})=>{
    await submit('profile',text,423);
    await submit('reapply',undefined,200);
    assert.match(player().nickname,/^微信球友/);
    assert.equal((await queue()).length,1);
    console.log(id+'　新账号改名待审后留空登记仍用系统名。');
  });
  for(const route of ['reapply','profile']){
    await device(async({set,session,submit,player,queue,review,markExisting,write})=>{
      const blank=route==='reapply';
      set(blank?'rejected':'approved',text);
      if(!blank)await request('privacy/publish',{confirm:true},session);
      markExisting();
      if(blank){
        await submit('reapply',undefined,200);
        assert.equal(player().review_status,'pending');
        await request('reviews/1/approve',{},manager);
        await request('privacy/publish',{confirm:true},session);
      }
      const session2=await login();
      const check=async expected=>{
        const own=(await request('me',null,session2)).data;
        assert.equal(own.nickname,text,'本人仍能编辑旧昵称');
        assert.equal(own.cardSummary.nickname,expected);
        assert.equal((await request('players/1',null,null)).data.nickname,expected);
      };
      await check(history?'球友1':text);
      const label=blank?'旧账号留空重报后公开':'历史已公开账号重登';
      if(!history){residual++;console.log('  【待处理】'+label+'仍显示原昵称。');return;}
      if(blank)set('rejected',text);
      await submit(route,text,423);
      const [item]=await queue();
      await review(item.id,'allow');
      await check('球友1');
      await submit(route,text,200);
      write("UPDATE content_checks SET created_at=datetime('now','-8 days')");
      await check(text);
      console.log('  '+label+'仅本人保留编辑原值，名片与分享摘要用系统名。人工允许并明确重交后恢复，审核缓存过期不影响已生效昵称。');
    });
  }
}
console.log('候选提交入口验证结束，历史数据残留 '+residual+' 项。未启用，未重新向微信送检。');
if(residual)process.exitCode=1;
