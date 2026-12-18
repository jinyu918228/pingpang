const client=require('../../client');
const samples=require('../../samples');
const createQueue=require('../../model');
const names={avatar:'头像',poster:'海报'};
const scopes={nickname:'/api/profile',avatar:'/api/community/avatar',poster:'/api/event/27/poster'};
function ensure(ok,hint){if(!ok)throw Error(hint);}
function gated(form,item){
  try{form.checkReview({id:item.id,reviewKey:item.reviewKey,decision:'allow'});}
  catch(e){return /图片尚未正常显示/.test(e.message);}
  return false;
}

// Only our bundled synthetic samples are materialized. Each selection starts
// with a fresh local file, even when the source is identical to last time.
async function select(run,kind,variant){
  run.live();
  const fs=wx.getFileSystemManager();
  const path=wx.env.USER_DATA_PATH+'/qt-ugc-'+run.key+'-'+(++run.pick)+'.jpg';
  fs.writeFileSync(path,samples[kind+variant],'base64');
  try{
    const value=await (kind==='avatar'?client.upload(path):client.poster(path));
    run.live();
    ensure(value,'未取得压缩图');
    return value;
  }finally{fs.unlinkSync(path);}
}

function session(page){
  const run={key:Date.now()+'-'+Math.floor(Math.random()*1000000),pick:0,rows:[],wait:null};
  run.live=()=>ensure(page.run===run,'本轮已中断');
  run.row=(label,detail,ok=true)=>{
    run.live();
    run.rows.push({label,detail,ok});
    page.setData({rows:run.rows,passed:run.rows.filter(x=>x.ok).length});
  };
  return run;
}

// Use the actual review handlers and the same image component as the shipped
// page. Only the reviewer's confirmation and the server replies are simulated.
async function assess(page,run,queue,id,decision,broken=false){
  run.live();
  const entry=queue.pending().find(x=>x.id===id);
  ensure(entry,'缺少待审内容');
  const image=entry.kind==='nickname'?null:entry.value;
  const sample=JSON.stringify({text:image?'':entry.value,image});
  let decided=false,blocked=false;
  const api=async (route,body)=>{
    run.live();
    if(route==='privacy')return {admin:true,checks:[],queue:queue.pending().some(x=>x.id===id)?
      [{id,scope:scopes[entry.kind],sample}]:[]};
    ensure(route==='privacy/review'&&body.id===id&&body.confirm&&body.decision===decision,'审核对象不符');
    ensure(queue.review(body.id,body.decision),'审核状态已变化');
    decided=true;
    return {};
  };
  api.currentPlayerId=()=>92;
  const form=client.makeForm(api,{showModal:async()=>({confirm:true})});
  page.generation=(page.generation||0)+10;
  form.serial=page.generation;
  Object.defineProperty(form,'data',{get:()=>page.data});
  form.setData=values=>{
    run.live();
    page.setData(values);
    if(values.state&&values.state.queue.length&&image)blocked=gated(form,values.state.queue[0]);
  };
  let receipt;
  if(image){
    receipt=new Promise((resolve,reject)=>{
      const wait={form,resolve,reject};
      wait.timer=setTimeout(()=>{if(run.wait===wait){run.wait=null;reject(Error('图片回调超时'));}},8000);
      run.wait=wait;
    });
  }
  await form.refresh();
  run.live();
  let result;
  if(image){
    result=await receipt;
    run.live();
    ensure(blocked,'加载前未拦截');
    ensure(broken?result.failed:result.loaded,broken?'未收到坏图错误':'图片加载失败');
  }
  const item=page.data.state.queue[0];
  ensure(item&&item.id===id,'图片已过期');
  if(broken)ensure(gated(form,item),'损坏图片可通过');
  await form.act({currentTarget:{dataset:{action:'review',id,decision,reviewKey:item.reviewKey}}});
  run.live();
  ensure(decided&&!page.data.error&&!queue.pending().some(x=>x.id===id),'审核决定未完成');
  return result;
}

async function namesCheck(page,run){
  const queue=createQueue(client.mobileNumber);
  for(const text of ['球友13000000981','130 0000 0981','１３０-００００-０９８１','13\u200b0.0000·0981']){
    let caught=false;
    client.checkSample('/api/profile',{text,image:null},(code,message)=>{caught=code===400&&/手机号/.test(message);});
    ensure(caught&&queue.submit('nickname',text).status==='blocked','含手机号未被拦截');
  }
  ensure(!queue.pending().length,'含手机号进入队列');
  run.row('手机号拦截','4 种写法均未入队');
  const bad='模拟冒充官方客服';
  const item=queue.submit('nickname',bad);
  await assess(page,run,queue,item.id,'deny');
  ensure(queue.submit('nickname',bad).status==='denied'&&!queue.saved('nickname'),'拒绝后仍能保存');
  const ordinary='蓝队13号球友';
  client.checkSample('/api/profile',{text:ordinary,image:null},()=>{throw Error('正常昵称误拦');});
  const good=queue.submit('nickname',ordinary);
  await assess(page,run,queue,good.id,'allow');
  ensure(!queue.saved('nickname')&&queue.submit('nickname',ordinary).status==='saved','正常昵称未通过');
  run.row('昵称复核','冒充被拒，正常昵称获批重交');
}

async function pictures(page,run,kind){
  const queue=createQueue(client.mobileNumber);
  const label=names[kind];
  const a=await select(run,kind,'A');
  const pending=queue.submit(kind,a);
  ensure(pending.status==='pending','首图未送审');
  const loaded=await assess(page,run,queue,pending.id,'allow');
  ensure(!queue.saved(kind),'通过后提前生效');
  run.row(label+'加载',loaded.size+' · 显示后可通过');
  page.setData({[kind]:a});
  const again=await select(run,kind,'A');
  const second=queue.submit(kind,again);
  if(again===a){
    ensure(second.status==='saved'&&queue.saved(kind)===a,'原图未沿用审核');
    run.row(label+'重选','两次压缩一致，沿用审核');
  }else{
    ensure(second.status==='pending'&&!queue.saved(kind),'变化后的图沿用旧审核');
    run.row(label+'重选','压缩结果变化，需重审',false);
    await assess(page,run,queue,second.id,'deny');
    ensure(queue.submit(kind,a).status==='saved','原图重交失败');
  }
  const b=await select(run,kind,'B');
  const next=queue.submit(kind,b);
  ensure(b!==a&&next.status==='pending'&&next.id!==pending.id&&queue.saved(kind)===a,'换图未独立审核');
  const changed=await assess(page,run,queue,next.id,'deny');
  ensure(queue.submit(kind,b).status==='denied'&&queue.saved(kind)===a,'拒绝后原图被替换');
  run.row(label+'换图',changed.size+' · 拒绝后保留原图');
  page.setData({[kind+'B']:b});
}

async function damaged(page,run){
  // Simulate an old pending entry only. Current server rejects these before queueing.
  const queue=createQueue(client.mobileNumber);
  const truncated='data:image/jpeg;base64,'+samples.avatarA.slice(0,24);
  const item=queue.submit('avatar',truncated);
  await assess(page,run,queue,item.id,'deny',true);
  ensure(!queue.saved('avatar'),'坏图已保存');
  run.row('损坏旧图','加载报错，禁止通过，可拒绝');
}

Page({
  data:{rows:[],passed:0,done:false,phase:'准备本机样图',state:null,busy:false,error:''},
  onReady(){this.ready=true;wx.hideShareMenu();this.start();},
  onShow(){if(this.ready&&!this.run&&!this.data.done)this.start();},
  onHide(){this.stop();},
  onUnload(){this.ready=false;this.stop();},
  stop(){
    const wait=this.run&&this.run.wait;
    this.run=null;
    if(wait){clearTimeout(wait.timer);wait.reject(Error('已中断'));}
  },
  reviewImage(e){
    const run=this.run,wait=run&&run.wait;
    if(!wait)return;
    const form=wait.form;
    const item=form.reviewItem(e.currentTarget.dataset);
    if(!item||item.imageState!=='loading')return;
    form.reviewImage(e);
    const observed=form.reviewItem(e.currentTarget.dataset);
    const detail=e.detail||{};
    run.wait=null;
    clearTimeout(wait.timer);
    wait.resolve({
      failed:e.type==='error'&&observed.imageState==='failed',
      loaded:e.type==='load'&&detail.width>0&&detail.height>0&&observed.imageState==='ready',
      size:detail.width+'×'+detail.height
    });
  },
  async start(){
    if(this.run)return;
    const run=this.run=session(this);
    this.setData({rows:[],done:false,passed:0,error:'',busy:false,state:null,avatar:'',poster:'',avatarB:'',posterB:''});
    for(const [label,task] of [['昵称',namesCheck],['头像',pictures],['海报',pictures],['损坏旧图',damaged]]){
      if(this.run!==run)return;
      this.setData({phase:'核对'+label,state:null,busy:false,error:''});
      try{await task(this,run,label==='头像'?'avatar':'poster');}
      catch(e){
        if(this.run!==run)return;
        if(run.wait){clearTimeout(run.wait.timer);run.wait=null;}
        const hint=e.errMsg?String(e.errMsg).split(':')[0]+' 失败':e.message;
        run.row(label+'中断',hint||'请重新演练',false);
      }
    }
    if(this.run!==run)return;
    const success=run.rows.length===9&&run.rows.every(x=>x.ok);
    this.setData({done:true,success,state:null,phase:success?'九项均通过':'有项目未通过'});
    this.run=null;
  }
});
