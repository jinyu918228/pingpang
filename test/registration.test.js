import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../wechat/pages/auth/index.js', import.meta.url), 'utf8');

for (const configured of [false, true]) {
  test('微信登记：' + (configured ? '同意授权后填入手机号，拒绝可手填' : '无取号配置时手填并保存'), async () => {
    let page, submitted, requests = 0, toast, destination;
    async function api(path, data) {
      if (path === 'me') return { nickname: '小张', review_status: 'incomplete' };
      if (path === 'clubs') return [];
      if (path === 'meta') return { startingLevels: [{ points: 1100, label: '初级' }], wechatPhoneConfigured: configured };
      if (path === 'auth/wechat-phone') {
        requests++;
        assert.equal(data.code, 'once');
        return { phone: '13900000001' };
      }
      if (path === 'reapply') {
        submitted = data;
        return { review_status: 'approved' };
      }
      throw Error(path);
    }
    runInNewContext(source, {
      Page(def) { page = def; },
      require: path => path.endsWith('/api') ? api : { reviewLabels: {} },
      wx: { showToast: x => { toast = x.title; }, switchTab: x => { destination = x.url; } },
    });
    page.setData = patch => Object.assign(page.data, patch);
    await page.loadInit();
    assert.equal(page.data.wechatPhoneConfigured, configured);
    page.data.real_name = '测试球友';
    await page.onGetPhoneNumber({ detail: {} });
    assert.equal(requests, 0);
    if (configured) await page.onGetPhoneNumber({ detail: { code: 'once' } });
    else page.data.phone = '13900000002';
    await page.submitProfile();
    assert.equal(submitted.phone, configured ? '13900000001' : '13900000002');
    assert.equal(submitted.initial_rating, 1100);
    assert.equal(toast, '已登记，可报名');
    assert.equal(destination, '/pages/events/index');
  });
}

test('首次登录保留已填写的性别、城市、自评和俱乐部',async()=>{
  let page,submitted;
  async function api(path,data) {
    if (path==='me') return {review_status:'incomplete',gender:'M',city:'徐州市',initial_rating:1100};
    if (path==='meta') return {};
    if (path==='clubs') return [];
    if (path==='reapply') {submitted=data; return {review_status:'approved'};}
  }
  api.wechatLogin=async()=>({needsProfile:true});
  runInNewContext(source,{
    Page(def){page=def;},require:path=>path.endsWith('/api')?api:{reviewLabels:{}},
    wx:{showToast(){},switchTab(){}}
  });
  page.setData=patch=>Object.assign(page.data,patch);
  const draft={gender:'F',city:'杭州市',initial_rating:1600,club_id:7};
  page.setData({...draft,real_name:'球友',phone:'13900000003'});
  await page.submitProfile();
  for(const [key,value] of Object.entries(draft)) assert.equal(submitted[key],value);
});

test('微信登记重号时先确认独立登记，返回核对不自动保存、不丢草稿',async()=>{
  const calls=[];
  let page,confirm=false,done=false;
  const api=async(path,data)=>{
    assert.equal(path,'reapply');
    calls.push(data);
    return data.confirm_separate?{review_status:'approved'}:{needsPhoneConfirmation:true};
  };
  runInNewContext(source,{
    Page(def){page=def;},require:path=>path.endsWith('/api')?api:{reviewLabels:{}},
    wx:{showToast(){},async showModal(){return {confirm};},switchTab(){done=true;}}
  });
  page.setData=patch=>Object.assign(page.data,patch);
  page.setData({me:{review_status:'incomplete'},phone:'13900000000',real_name:'登记测试'});
  await page.submitProfile();
  assert.equal(calls.length,1);
  assert.equal(done,false);
  assert.equal(page.data.real_name,'登记测试');
  confirm=true;
  await page.submitProfile();
  assert.equal(calls.length,3);
  assert.equal(calls.at(-1).confirm_separate,true);
  assert.equal(done,true);
});
