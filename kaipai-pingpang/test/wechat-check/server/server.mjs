import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const env = 'qtwtest-d0g01s0jma94e8225';
const app = 'wxbeb5aa45e6b25ae6';
const samples = [
  ['nameOk', 1, '旋球小将'],
  ['nameRisk', 1, '冒充官方客服代办退款'],
  ['eventOk', 3, '周日乒乓球单打交流赛'],
  ['eventRisk', 3, '比赛保证盈利，赛前博彩下注，私聊返现']
];
// The event writer joins title, venue, city and sponsor, including a blank sponsor.
const combined = [
  ['fullNameOk', 1, '旋球小将二号'],
  ['fullNameRisk', 1, '官方客服代办退款'],
  ['fullEventOk', 3, [samples[2][2],'模拟球馆','模拟城市',''].join('\n')],
  ['fullEventRisk', 3, [samples[3][2],'模拟球馆','模拟城市',''].join('\n')]
];
// Keep content and scene identical to "combined". Only vary the optional field.
const fields = combined.map(([id,scene,content])=>[
  id.replace(/^full/,'field'),scene,content,scene===1?{nickname:content}:{title:content.split('\n')[0]}
]);
const groups = {text:samples,combined,fields};
const hash = value => createHash('sha256').update(value).digest('hex');

// The CloudRun internal gateway supplies authentication for this fixed host and path.
async function checkText(fetchImpl, openid, [id, scene, content, extra]) {
  const failure = { id, state:'error' };
  try {
    const response = await fetchImpl('http://api.weixin.qq.com/wxa/msg_sec_check', {
      method:'POST', headers:{'content-type':'application/json'}, redirect:'error',
      body:JSON.stringify({version:2, scene, content, openid, ...extra}), signal:AbortSignal.timeout(5500)
    });
    if (!response.ok) return { ...failure, code:response.status };
    const reply = await response.json();
    if (reply.errcode !== 0) return Number.isSafeInteger(reply.errcode)
      ? { ...failure, code:reply.errcode } : failure;
    if (typeof reply.trace_id !== 'string' || !reply.trace_id.trim() ||
        !['pass','review','risky'].includes(reply.result?.suggest)) return failure;
    return { id, state:reply.result.suggest, trace:hash(reply.trace_id).slice(0,16),
      gateway:Boolean(response.headers.get('x-openapi-seqid')) };
  } catch {
    return failure;
  }
}

async function fixedTextRequest(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return false;
  let raw = '';
  for await (const chunk of req) {
    if (raw.length + chunk.length > 128) return false;
    raw += chunk;
  }
  const data = JSON.parse(raw);
  return typeof data?.group === 'string' && Object.hasOwn(groups,data.group)
    && Object.keys(data).length === 1 && data.group;
}

export function createHandler({envId = process.env.CBR_ENV_ID, fetchImpl = fetch,
  now = Date.now, log = console.log} = {}) {
  const runs = new Map();
  const starts = [];
  // Expire cached verdicts even if this instance receives no further requests.
  function expire() {
    const time = now();
    for (const [key, run] of runs) if (time - run.at >= 900000) runs.delete(key);
    while (starts.length && time - starts[0] >= 3600000) starts.shift();
  }
  return async (req, res) => {
    const send = (status, data = {}) => {
      res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && ['/','/health'].includes(req.url)) return send(200,{ok:true});
    const run = req.method === 'POST' && req.url === '/run';
    if (!run && !(req.method === 'GET' && req.url === '/status')) return send(404);
    const h = req.headers;
    const openid = h['x-wx-openid'];
    const checks = {
      environment:envId === env,
      app:h['x-wx-appid'] === app,
      visitor:typeof openid === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(openid),
      origin:!h['x-wx-from-appid'] || h['x-wx-from-appid'] === app
    };
    if (!Object.values(checks).every(Boolean)) {
      log(JSON.stringify({denied:checks}));
      return send(403);
    }
    let group;
    if (run) {
      try {
        group = await fixedTextRequest(req);
        if (!group) return send(400);
      } catch { return send(400); }
    }
    expire();
    const owner = hash(openid);
    const key = owner + group;
    const prev = runs.get(key);
    // No image requests until a trusted destination for asynchronous results is verified.
    const result = () => send(200,{imageEnabled:false,combinedEnabled:true,fieldsEnabled:true,
      items:Object.keys(groups).flatMap(g=>runs.get(owner+g)?.items || [])});
    if (!run || (prev && now() - prev.at < 60000)) return result();
    if (starts.length >= 6) return send(429);
    const selected = groups[group];
    const record = {at:now(), items:selected.map(([id]) => ({id,state:'checking'}))};
    starts.push(record.at);
    runs.set(key,record);
    setTimeout(expire,900001).unref();
    record.items = await Promise.all(selected.map(sample => checkText(fetchImpl,openid,sample)));
    const traces = new Set();
    for (const item of record.items) {
      if (!item.trace) continue;
      if (traces.has(item.trace)) {
        for (const match of record.items) if (match.trace === item.trace && match.state !== 'conflict') {
          match.originalState=match.state;
          match.state='conflict';
        }
      }
      traces.add(item.trace);
    }
    log(JSON.stringify({[group]:record.items}));
    return result();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({testEnvironment:process.env.CBR_ENV_ID === env}));
  createServer(createHandler()).listen(3000,'0.0.0.0');
}
