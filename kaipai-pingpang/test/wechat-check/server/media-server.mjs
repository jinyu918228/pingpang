// Temporary image-only entry point. Do not enable public ingress or log request bodies.
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {imageBatch} from '../image-results.mjs';

const env='qtwtest-d0g01s0jma94e8225', app='wxbeb5aa45e6b25ae6';
const ids=['avatarOk','avatarRisk','posterOk','posterRisk'];
const sha=value=>createHash('sha256').update(value).digest('hex');
const digest=value=>sha(value).slice(0,16);
const deadline=30*60*1000;

async function json(req,limit) {
  let bytes=0;
  const parts=[];
  for await(const part of req) {
    bytes+=part.length;
    if(bytes>limit) return null;
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { return null; }
}

export function mediaHandler({store,config,envId=process.env.CBR_ENV_ID,now=Date.now,fetchImpl=fetch}) {
  if(!/^\/media-[0-9a-f]{24}$/.test(config.path) || !/^[a-f0-9]{64}$/.test(config.proof) ||
      !Number.isSafeInteger(config.until))throw Error('invalid trial');
  const batch=imageBatch(now);
  const accepted=new Map(), events=new Map(), early=[];
  // Diagnostics never feed imageBatch, approval, or the mini program result.
  const observations=new Map(), correlated=new Map();
  const rejection={noSource:0,sameSource:0,sameUser:0,trialHeader:0,foreign:0,missingEnvelope:0,
    senderMatches:0,unrecognised:0};
  // Only the trial holder can read these counts. Never record request data.
  const delivery={received:0,blocked:0,invalid:0,other:0,unmatched:0,matched:0,downloadFailed:0,
    sameApp:0,caller:0,wrongRoute:0,withQuery:0,badJson:0};
  let owner,clientSource,startedAt,phase='idle',failure='',cleanup,stop,checking=0;
  const rows=()=>ids.map(id=>{
    const item={id,state:batch.status(id).state};
    const trace=accepted.get(id);
    if(!trace) return {...item,state:phase==='checking'&&item.state==='idle'?'checking':item.state};
    return {...item,gateway:true,trace:digest(trace),...events.get(id)};
  });
  function dispose() {
    if(cleanup)return cleanup;
    phase='cleaning';
    clearTimeout(stop);
    cleanup=Promise.resolve().then(()=>store.cleanup()).catch(()=>false).then(ok=>{
      phase=ok===true?'clean':'cleanupFailed';
      if(phase==='cleanupFailed')cleanup=null;
    });
    return cleanup;
  }
  function finish() {
    if(phase==='waiting' && rows().every(i=>i.state!=='pending'))void dispose();
  }
  function route(event) {
    if(event.binding){
      // A shared gateway source is not an identity. Require a complete set of
      // four private, single-use OpenAPI IDs from the same sender/recipient.
      // Only digests go to the preview. Unmatched input never claims a slot.
      if(![...accepted.values()].includes(event.trace_id) ||
         !['checking','waiting'].includes(phase)){rejection.unrecognised++;return}
      const prior=correlated.get(event.trace_id);
      if(prior && (prior.binding!==event.binding || prior.errcode!==event.errcode ||
          prior.result.suggest!==event.result.suggest)) {
        prior.conflict=true;
      }else if(!prior)correlated.set(event.trace_id,event);
      if(correlated.size!==ids.length || accepted.size!==ids.length ||
         ![...correlated.values()].every(e=>!e.conflict&&e.binding===event.binding) ||
         !rows().every(i=>i.state==='pending'))return;
      for(const verified of correlated.values())applyEvent(verified);
      return;
    }
    if(event.untrusted){
      if(!['checking','waiting'].includes(phase))return;
      for(const [id,trace] of accepted)if(event.trace_id===trace && batch.status(id).state==='pending'){
        const suggestion=event.errcode===0 && event.result.suggest || 'error';
        const previous=observations.get(id);
        observations.set(id,{id,trace:digest(trace),seen:previous&&previous.seen!==suggestion?'conflict':suggestion});
        return;
      }
      rejection.unrecognised++;
      return;
    }
    applyEvent(event);
  }
  function applyEvent(event) {
    if(!batch.acceptEvent(event)){
      delivery.unmatched++;
      return;
    }
    delivery.matched++;
    if(event.errcode===-1008)delivery.downloadFailed++;
    for(const [id,trace] of accepted)if(event.trace_id===trace)
      events.set(id,{callbackTrace:digest(event.trace_id),verifiedCallback:true,
        ...(event.binding?{cohort:true}:{})});
    finish();
  }
  async function push(req,res) {
    const reply=()=>res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store'}).end('success');
    // Private CloudRun push path. Discard all ordinary mini-program calls and other events.
    delivery.received++;
    const h=req.headers;
    if(req.url.includes('?'))delivery.withQuery++;
    if(h['x-wx-from-appid']===app)delivery.sameApp++;
    // CloudRun can inject a platform sender OpenID into an event. The presence
    // of that header alone cannot distinguish it from the caller of /run.
    const sender=h['x-wx-openid']||h['x-wx-from-openid'];
    if(sender)delivery.caller++;
    const source=h['x-wx-source'];
    const foreign=(h['x-wx-from-appid'] && h['x-wx-from-appid']!==app) ||
       (h['x-wx-appid'] && h['x-wx-appid']!==app);
    if(foreign)rejection.foreign++;
    if(h['x-qt-trial'])rejection.trialHeader++;
    if(sender && !source)rejection.noSource++;
    if(sender && source && source===clientSource)rejection.sameSource++;
    const sameUser=[h['x-wx-openid'],h['x-wx-from-openid']].some(s=>s&&sha(s)===owner);
    if(sameUser)rejection.sameUser++;
    const blocked=Boolean(h['x-qt-trial'] || foreign ||
      (sender && (!source || source===clientSource || sameUser)));
    if(foreign || h['x-qt-trial']){delivery.blocked++;return reply();}
    const e=await json(req,65536);
    if(!e)delivery.badJson++;
    if(e && e.Event!=='wxa_media_check'){
      delivery.other++;
      return reply();
    }
    if(sender && e?.FromUserName===sender)rejection.senderMatches++;
    const missing=Boolean(sender && (typeof e?.FromUserName!=='string' || !e.FromUserName ||
          typeof e.ToUserName!=='string' || !e.ToUserName || !Number.isSafeInteger(e.CreateTime)));
    if(missing)rejection.missingEnvelope++;
    if(now()>=config.until || !e || e.MsgType!=='event' || e.appid!==app ||
       e.version!==2 || typeof e.trace_id!=='string' || !e.trace_id || e.trace_id.length>256){
      delivery.invalid++;
      return reply();
    }
    // Only private qtwtest. The preview has never been given a full trace or
    // a signing link. Never treat an ordinary caller, a copied body alone,
    // a guessed ID or a partial cohort as an approval.
    const binding=sender && !sameUser && source && source===clientSource && !missing &&
      sender===e.FromUserName && owner && (!h['x-wx-from-openid'] || h['x-wx-from-openid']===sender) &&
      e.CreateTime*1000>=startedAt-120000 && e.CreateTime*1000<=now()+120000 ?
      sha(JSON.stringify([sender,e.ToUserName])):null;
    if(blocked && !binding)delivery.blocked++;
    const event={MsgType:e.MsgType,Event:e.Event,appid:app,version:2,trace_id:e.trace_id,
      binding,untrusted:!binding && (blocked || missing),
      errcode:e.errcode===0?0:e.errcode===-1008?-1008:-1,
      result:{suggest:['pass','risky','review'].includes(e.result?.suggest)?e.result.suggest:null}};
    if(checking && ![...accepted.values()].includes(event.trace_id)) {
      if(early.length<16)early.push(event);
      else delivery.unmatched++;
    } else route(event);
    return reply();
  }
  async function sendOne(openid,id,link) {
    let ack;
    try {
      const response=await fetchImpl('http://api.weixin.qq.com/wxa/media_check_async',{
        method:'POST',redirect:'error',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(8500),
        body:JSON.stringify({openid,version:2,media_type:2,scene:id.startsWith('avatar')?1:3,media_url:link})
      });
      if(response.ok && response.headers.get('x-openapi-seqid'))ack=await response.json();
    }catch{}
    if(batch.begin(id,ack))accepted.set(id,ack.trace_id);
    checking--;
  }
  async function run(openid) {
    try {
      const links=await store.stage();
      for(const id of ids) {
        const u=new URL(links[id]);
        if(u.origin!=='https://7174-qtwtest-d0g01s0jma94e8225-1562389489.cos.ap-shanghai.myqcloud.com' ||
            u.username || u.password || u.hash || u.pathname!=='/qt-check-20261217-6cdd2f34/'+id+'.jpg' ||
            !u.search)throw Error('link');
      }
      phase='checking';
      checking=ids.length;
      await Promise.all(ids.map(id=>sendOne(openid,id,links[id])));
      for(const event of early.splice(0))route(event);
      phase='waiting';
      stop=setTimeout(()=>{rows();void dispose()},deadline+1000);
      stop.unref();
      finish();
    }catch(e) {
      failure=['auth','upload','acl','sign','verify','link','cleanup'].includes(e?.message)?e.message:'stage';
      await dispose();
    }
  }
  return async function handler(req,res) {
    const send=(code,data={})=>res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(data));
    if(req.method==='GET' && ['/','/health'].includes(req.url))return send(200,{ok:true});
    if(envId!==env)return send(403);
    if(req.method==='POST' && req.url.split('?',1)[0]===config.path)return push(req,res);
    if(req.method==='POST' && !['/run','/cleanup','/precheck'].includes(req.url))delivery.wrongRoute++;
    const h=req.headers,user=h['x-wx-openid'];
    if(h['x-wx-appid']!==app || (h['x-wx-from-appid']&&h['x-wx-from-appid']!==app) ||
       !/^[a-zA-Z0-9_-]{16,64}$/.test(user||'') || sha(h['x-qt-trial']||'')!==config.proof ||
       (owner && owner!==sha(user)))return send(403);
    const status=()=>send(200,{imageEnabled:phase==='idle' && now()+deadline<config.until,
      phase,failure,items:rows(),delivery,rejection,unverified:[...observations.values()],
      linked:correlated.size,confirmed:rows().filter(i=>i.cohort).length});
    if(req.method==='GET' && req.url==='/status')return status();
    if(req.method!=='POST'||!['/run','/cleanup','/precheck'].includes(req.url))return send(404);
    const payload=await json(req,96);
    if(payload?.group!=='image'||Object.keys(payload).length!==1)return send(400);
    if(req.url==='/precheck'){
      if(phase!=='idle'||now()+deadline>=config.until)return send(409);
      try{return send(200,{ready:await store.precheck()===true})}
      catch(e){return send(200,{ready:false,failure:e?.code==='upload'?'upload':'auth'})}
    }
    if(req.url==='/cleanup'){
      if(['preparing','checking'].includes(phase))return send(409);
      await dispose();
      return status();
    }
    if(phase!=='idle')return status();
    if(now()+deadline>=config.until)return send(403);
    owner=sha(user);
    clientSource=h['x-wx-source'];
    startedAt=now();
    phase='preparing';
    // Status is read separately. Duplicate clicks never stage a second set.
    void run(user);
    return status();
  };
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const {privateImages}=await import('./private-images.mjs');
  const {default:config}=await import('./trial.json',{with:{type:'json'}});
  const handler=mediaHandler({config,store:privateImages()});
  createServer((req,res)=>handler(req,res).catch(()=>res.destroy())).listen(3000,'0.0.0.0');
}
