// Two simulated devices share poster data. Only the reader runs the page code.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {loadWechatPages} from './wechat-pages.mjs';

function fixture() {
  const images = new Map([[1,'old'],[2,'previous'],[3,'older']]);
  const reads = [];
  let gate;
  const event = id => ({
    id, title:'模拟赛'+id, city:'模拟城市', venue:'一号台', club_name:'模拟馆', scope:'public',
    starts_at:'2099-01-01T12:00:00Z', deadline:'2099-01-01T11:00:00Z', elapsed:id!==1,
    opened_at:id===1?'2020-01-01T00:00:00Z':null, has_poster:images.has(id),
    fee_yuan:0, enrolled:0, capacity:8, format:'singles', division:'公开组', tier:'T1',
    pairing_count:0, completed_count:0, nonvoid_count:0, active_matches:[],
  });
  const pages = loadWechatPages({
    getAccountInfoSync:()=>({miniProgram:{appId:pages.config.appId}}),
    getStorageSync:()=>'', stopPullDownRefresh(){},
    cloud:{async callContainer({path,method}) {
      assert.equal(method,'GET');
      const ok = data => ({statusCode:200,data});
      if (path==='/api/privacy/version') return ok({policy:'2.0.4'});
      if (path==='/api/me') return ok(null);
      if (path==='/api/meta') return ok({});
      if (path.startsWith('/api/events?view=current')) return ok([event(1)]);
      if (path.startsWith('/api/events?view=history')) {
        const first = path.includes('page=1');
        return ok({items:[event(first?2:3)],more:first});
      }
      const match = path.match(/^\/api\/event\/(\d+)\/poster$/);
      if (!match) throw Error(path);
      const id = Number(match[1]), poster = images.get(id);
      reads.push(id);
      if (id===1 && gate) {
        const wait = gate;
        gate = null;
        await wait;
      }
      return ok({poster});
    }},
  });
  const page = pages.openEvents(), set = page.setData;
  page.setData = (patch,cb) => { set(patch); if (cb) queueMicrotask(cb); };
  page.onLoad({});
  page.setData({showHistory:true});
  async function show() {
    page.onShow();
    await page.visibleRefresh;
    await tick();
    assert.ok(!page.data.loadError,page.data.loadError);
  }
  function delay() {
    let release;
    gate = new Promise(resolve=>{release=resolve;});
    return release;
  }
  return {page, images, reads, show, delay};
}

test('另一端替换当前海报、撤下往期海报后，下拉刷新同步两张卡片',async()=>{
  const {page,images,show} = fixture();
  await show();
  assert.equal(page.data.posters[1],'old');
  assert.equal(page.data.posters[2],'previous');
  images.set(1,'new');
  images.delete(2);
  await page.onPullDownRefresh();
  await tick();
  assert.equal(page.data.posters[1],'new');
  assert.ok(!page.data.posters[2]);
});

test('回到前台同步另一端撤下的当前海报和替换的往期海报',async()=>{
  const {page,images,show} = fixture();
  await show();
  page.onHide();
  images.delete(1);
  images.set(2,'new');
  await show();
  assert.ok(!page.data.posters[1]);
  assert.equal(page.data.posters[2],'new');
});

test('旧海报请求晚于手动刷新返回，不能覆盖新图',async()=>{
  const {page,images,show,delay,reads} = fixture();
  const release = delay();
  await show();
  assert.ok(reads.includes(1));
  images.set(1,'new');
  await page.onPullDownRefresh();
  await tick();
  release();
  await tick();
  assert.equal(page.data.posters[1],'new');
});

test('比赛轮询和历史翻页复用已加载图片，撤图后仅清理受影响的卡片',async()=>{
  const {page,images,show,reads} = fixture();
  await show();
  await page.moreHistory();
  await tick();
  await page.pollCurrent();
  await tick();
  assert.deepEqual([...reads].sort(),[1,2,3]);
  images.delete(1);
  await page.pollCurrent();
  await tick();
  assert.equal(page.data.events[0].has_poster,false);
  assert.ok(!page.data.posters[1]);
  assert.equal(page.data.posters[2],'previous');
  assert.equal(page.data.posters[3],'older');
  assert.equal(reads.length,3);
});

test('轮询发现撤图后，迟到的旧响应不能让海报重新出现',async()=>{
  const {page,images,show,delay,reads} = fixture();
  const release = delay();
  await show();
  assert.ok(reads.includes(1));
  images.delete(1);
  await page.pollCurrent();
  release();
  await tick();
  assert.ok(!page.data.posters[1]);
  assert.equal(page.data.posters[2],'previous');
});

test('撤图后重新上图，旧请求先结束也不能干扰新请求或造成重复下载',async()=>{
  const {page,images,show,delay,reads} = fixture();
  const releaseOld = delay();
  await show();
  images.delete(1);
  await page.pollCurrent();
  images.set(1,'new');
  const releaseNew = delay();
  await page.pollCurrent();
  await tick();
  releaseOld();
  await tick();
  assert.ok(!page.data.posters[1]);
  await page.pollCurrent();
  await tick();
  assert.equal(reads.filter(id=>id===1).length,2);
  releaseNew();
  await tick();
  assert.equal(page.data.posters[1],'new');
});

test('单独刷新往期比赛同步海报，不重读当前比赛图片',async()=>{
  const {page,images,show,reads} = fixture();
  await show();
  images.set(2,'updated');
  await page.searchEvents({detail:{value:'模拟赛'}});
  await tick();
  assert.equal(page.data.posters[2],'updated');
  assert.equal(reads.filter(id=>id===1).length,1);
});

test('页面隐藏后忽略旧响应，再回前台读取新海报',async()=>{
  const {page,images,show,delay} = fixture();
  const release = delay();
  await show();
  page.onHide();
  release();
  await tick();
  assert.ok(!page.data.posters[1]);
  images.set(1,'new');
  await show();
  assert.equal(page.data.posters[1],'new');
});
