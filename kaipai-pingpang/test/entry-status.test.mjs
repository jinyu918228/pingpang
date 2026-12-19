import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {loadWechatPages,source} from './wechat-pages.mjs';

test('搜索后立即到底应请求新词第一页，清除旧名单',async()=>{
  let ranking;
  const calls=[];
  const api=async q=>{calls.push(q);return {season:{},seasons:[],qr:[],qp:[],totals:{qr:0,qp:0}}};
  runInNewContext(source('pages/rankings/index.js'),{Page:p=>ranking=p,require:k=>k==='../../api'?api:{},clearTimeout,setTimeout});
  ranking.me={id:12};ranking.page=1;
  ranking.setData=update=>Object.assign(ranking.data,update);
  ranking.boards={qr:[{id:1,nickname:'旧名'}],qp:[],totals:{qr:2,qp:0}};
  ranking.render();ranking.setData({loading:false});
  ranking.search({detail:{value:'新名'}});ranking.more();
  await new Promise(r=>setTimeout(r,330));
  assert.equal(calls.length,1);assert.match(calls[0],/page=1/);
  assert.equal(ranking.data.list.length,0);assert.equal(ranking.data.count,0);
});

test('撤回监护授权、组别不符和递补占位时提示与按钮相符',async()=>{
  const me={id:9,privacyReady:false,review_status:'approved',cardSummary:{},managedClubIds:[]};
  const card={id:1,starts_at:new Date(Date.now()+2e6).toISOString(),deadline:new Date(Date.now()+1e6).toISOString(),enrolled:1,capacity:2,format:'singles',active_matches:[],elapsed:false,pairing_count:0,completed_count:0,nonvoid_count:0,offer_minutes:10,eligible:false,tier:'T1',division:'新秀组 U1300'};
  const callContainer=async ({path})=>{
    const body={
      '/api/privacy/version':{policy:'2.0.4'},'/api/me':me,
      '/api/events?view=current':[card,{...card,id:2,enrolled:2},{...card,id:3,eligible:true,waiting:1,held:0}],
      '/api/meta':{season:{name:'测试'}},'/api/matches?view=profile&page=1':{items:[],pending:[]},
      '/api/club-requests?view=profile&page=1':{items:[],pending:[]}
    }[path];
    return {statusCode:200,data:body??[]};
  };
  const storage=new Map();
  const {profile,openEvents,config}=loadWechatPages({getAccountInfoSync:()=>({miniProgram:{appId:config.appId}}),getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),cloud:{callContainer}});
  const key=['clubSession',config.appId,config.cloudEnv,config.cloudService].join(':');
  storage.set(key,'a'.repeat(64));storage.set(key+':owner',9);
  await profile.refresh();
  assert.match(profile.data.me.reviewActionText,/授权/);
  const events=openEvents();events.onLoad();await events.refresh();
  const get=id=>events.data.events.find(e=>e.id===id);
  assert.ok(get(3),events.data.loadError);
  assert.equal(get(3).action,'');
  assert.match(get(3).statusText,/授权/);
  me.privacyReady=true;
  await events.refresh();
  assert.ok(get(1).eligibilityNote && !get(1).action);
  assert.deepEqual([get(1).statusText,get(2).statusText],['不符合组别','不符合组别']);
  assert.equal(get(3).action,'waitlist');
});
