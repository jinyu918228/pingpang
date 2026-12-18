const appId = 'wxbeb5aa45e6b25ae6';
const env = 'qtwtest-d0g01s0jma94e8225';
const service = 'qt-ugc-check';
const combinedItems = [
  ['fullNameOk', '昵称', '旋球小将二号', 'pass'],
  ['fullNameRisk', '昵称', '官方客服代办退款', 'risky'],
  ['fullEventOk', '赛事', '周日乒乓球单打交流赛\n模拟球馆\n模拟城市\n', 'pass'],
  ['fullEventRisk', '赛事', '比赛保证盈利，赛前博彩下注，私聊返现\n模拟球馆\n模拟城市\n', 'risky']
];
const samples = [
  {group:'fields', label:'补充字段', items:combinedItems.map(([id,kind,name,expected]) =>
    [id.replace(/^full/,'field'),kind,name,expected])},
  {group: 'text', label: '文字', items: [
    ['nameOk', '昵称', '旋球小将', 'pass'],
    ['nameRisk', '昵称', '冒充官方客服代办退款', 'risky'],
    ['eventOk', '赛事', '周日乒乓球单打交流赛', 'pass'],
    ['eventRisk', '赛事', '比赛保证盈利，赛前博彩下注，私聊返现', 'risky']
  ]},
  {group: 'combined', label: '完整文案', items:combinedItems},
  {group: 'image', label: '图片', items: [
    ['avatarOk', '头像', '常规头像样例', 'pass'],
    ['avatarRisk', '头像', '风险头像样例', 'risky'],
    ['posterOk', '海报', '常规海报样例', 'pass'],
    ['posterRisk', '海报', '风险海报样例', 'risky']
  ]}
];
const states = {
  idle:'未检测', checking:'检测中', pending:'等待结果', pass:'通过',
  review:'需复核，未通过', risky:'有风险', error:'检测失败', expired:'结果过期', conflict:'结果冲突'
};

const sampleIds = new Set();
for (const section of samples) section.items.forEach(([id]) => sampleIds.add(id));
const validTrace = value => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);

// Check the complete status response across groups before comparing any verdict.
// No trace or raw gateway reply is ever bound to the view.
function sections(data, combinedEnabled, fieldsEnabled) {
  const records = new Map();
  const seen = new Set(), repeated = new Set();
  for (const item of data.items) {
    if (!item || typeof item.id !== 'string') continue;
    if (sampleIds.has(item.id) && validTrace(item.trace)) {
      if (seen.has(item.trace)) repeated.add(item.trace);
      seen.add(item.trace);
    }
    records.set(item.id, records.has(item.id) ? {state:'conflict'} : item);
  }
  return samples.filter(s => (s.group !== 'combined' || combinedEnabled) &&
    (s.group !== 'fields' || fieldsEnabled)).map(({group,label,items}) => {
    const rows = items.map(([id,kind,name,expected]) => {
      const entry = records.get(id) || {state:'idle'};
      const responseState = typeof entry.state === 'string' && Object.prototype.hasOwnProperty.call(states,entry.state)
        ? entry.state : 'error';
      const conflict = responseState === 'conflict';
      const state = conflict && ['pass','risky','review'].includes(entry.originalState)
        ? entry.originalState : responseState;
      const final = state === 'pass' || state === 'risky';
      const duplicate = repeated.has(entry.trace);
      const missingEvent = group === 'image' &&
        (entry.verifiedCallback !== true || entry.callbackTrace !== entry.trace);
      const incomplete = final && (entry.gateway !== true || !validTrace(entry.trace) || missingEvent);
      const evidence = conflict || duplicate ? '回执冲突' : incomplete ? '证据不足' : '';
      const comparable = final && !evidence;
      const same = comparable && expected === state;
      const code = state === 'error' && Number.isSafeInteger(entry.code) ? '（' + entry.code + '）' : '';
      return {
        id, kind, name, expected:states[expected],
        verdict:group === 'image' && final && evidence ? '未核实' : states[state] + code,
        evidence, comparison:comparable ? (same ? '符合预期' : '与预期不符') : '',
        tone:same ? 'same' : evidence || final || ['conflict','error','review'].includes(state) ? 'attention' : '',
        waiting:state === 'checking' || state === 'pending'
      };
    });
    return {group,label,rows,waiting:rows.some(row => row.waiting)};
  });
}

function checkAccount() {
  if (!wx.getAccountInfoSync || wx.getAccountInfoSync().miniProgram.appId !== appId ||
      !wx.cloud || !wx.cloud.callContainer) throw Error('unavailable');
}

async function load(page, group) {
  checkAccount();
  if (!page.initialized) {
    wx.cloud.init({env, traceUser:false});
    page.initialized = true;
  }
  const request = {
    config:{env}, header:{'X-WX-SERVICE':service, 'content-type':'application/json'},
    method:group ? 'POST' : 'GET', path:group ? '/run' : '/status'
  };
  if (group) request.data = {group};
  const response = await wx.cloud.callContainer(request);
  if (!page.alive) return;
  const data = response && response.data;
  if (response.statusCode !== 200 || !data || typeof data.imageEnabled !== 'boolean' ||
      !Array.isArray(data.items)) throw Error('invalid response');
  // Only a status read may enable extra groups. Older services omit these flags.
  for (const flag of ['combinedEnabled','fieldsEnabled','imageEnabled']) {
    if (!group || data[flag] === false) page[flag] = data[flag] === true;
  }
  page.setData({ready:true, imageEnabled:page.imageEnabled,
    sections:sections(data,page.combinedEnabled,page.fieldsEnabled), error:''});
}

Page({
  data:{ready:false, imageEnabled:false, sections:[], busy:'', error:''},

  onLoad() {
    this.alive = true;
    wx.hideShareMenu({menus:['shareAppMessage','shareTimeline']});
    return this.refresh();
  },
  onUnload() { this.alive = false; },

  async refresh() {
    if (!this.alive || this.data.busy) return;
    this.setData({busy:'refresh',error:''});
    try {
      await load(this);
    } catch {
      if (this.alive) this.setData({ready:false,error:'无法读取检测状态，请核对预览账号与测试服务后刷新。'});
    } finally {
      if (this.alive) this.setData({busy:''});
    }
  },

  async run(event) {
    if (!this.alive || !this.data.ready || this.data.busy) return;
    const group = event.currentTarget.dataset.group;
    const section = this.data.sections.find(entry => entry.group === group);
    if (!section || section.waiting || (group === 'image' && !this.data.imageEnabled)) return;
    this.setData({busy:group,error:''});
    try {
      const choice = await wx.showModal({
        title:'确认发送' + section.label + '样例',
        content:(group === 'fields' ? '本组与完整文案相同，另传昵称或赛事标题字段。' : '') +
          '仅将本组 4 个合成' + section.label + '样例和当前微信身份发送给微信内容安全检测服务。检测可能消耗接口额度。不会发布内容或写入业务库。',
        confirmText:'确认检测', cancelText:'取消'
      });
      if (!this.alive || !choice || choice.confirm !== true) return;
      await load(this,group);
    } catch {
      if (this.alive) this.setData({ready:false,error:'未能确认检测结果，请先刷新状态，避免重复发送。'});
    } finally {
      if (this.alive) this.setData({busy:''});
    }
  }
});
