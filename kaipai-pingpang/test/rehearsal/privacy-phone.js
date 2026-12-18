const makeClient=require('../../client');
const policy='2.0.4';
function check(condition,message){
  if(!condition)throw Error(message);
}

// Approval is always the native modal's return value, never the expected step.
async function round(index){
  const id=90000001+index;
  const session='clubSession:demo:memory:offline';
  const memory=new Map([[session,'demo-'+id],[session+':owner',id]]);
  const previousPolicy='2.0.3';
  let accepted=false,choice=null,decision=null,opens=0,decisions=0,redirect='',queries=0;
  const ok=data=>({statusCode:200,data});
  const client=makeClient({
    getStorageSync:key=>memory.get(key),setStorageSync:(k,v)=>memory.set(k,v),removeStorageSync:k=>memory.delete(k),
    reLaunch:opts=>{redirect=opts.url;},
    async showModal(opts){
      check(++opens===1,'同一轮重复弹窗');
      check(opts.title==='隐私政策更新 · '+policy && opts.content.includes('30天') &&
        opts.confirmText==='同意继续' && opts.cancelText==='暂不同意','弹窗文案不一致');
      const result=await wx.showModal(opts);
      check(result && (result.confirm===true)!==(result.cancel===true),'尚未选择，请重试');
      choice=result.confirm===true;
      return result;
    },
    cloud:{async callContainer({path,method,header,data}){
      const signed=header.Authorization==='Bearer demo-'+id;
      if(path==='/api/privacy/version' && method==='GET' && !header.Authorization)return ok({policy});
      if(path==='/api/privacy/status' && method==='GET' && signed){
        queries++;
        return ok({policy,playerId:id,age:'adult',previousPolicy:accepted?policy:previousPolicy,needsConfirmation:!accepted});
      }
      if(path==='/api/privacy/decision' && method==='POST' && signed && data.playerId===id &&
         data.policy===policy && data.previousPolicy===previousPolicy && data.agree===choice && choice!==null){
        decisions++;
        decision=data.agree;
        accepted=decision;
        return ok({ok:true});
      }
      if(path==='/api/me' && method==='GET' && signed && accepted)return ok({id});
      if(path==='/api/events?view=current' && method==='GET' && !header.Authorization)return ok([{title:'模拟公开赛'}]);
      return {statusCode:403,data:{error:'不在本机演练范围内'}};
    }}
  });
  let message='';
  try{await client.checkUpdates();}catch(e){message=e.message||'弹窗未完成';}
  check(opens===1&&decisions===1&&decision===choice&&choice!==null,message||'未收到唯一选择');
  if(choice){
    check(!message&&client.currentPlayerId()===id&&!redirect,'没有保留原账号');
    check((await client('me')).id===id,'球员编号发生变化');
  }else{
    check(message==='暂不同意，已切换为游客'&&redirect==='/pages/profile/index'&&
      !client.currentPlayerId()&&!memory.has(session)&&!memory.has(session+':owner'),'未能退出模拟账号');
    const list=await client('events?view=current');
    check(list[0].title==='模拟公开赛','游客浏览失败');
  }
  // Re-enter the same simulated foreground flow without presenting a second prompt.
  await client.checkUpdates();
  check(opens===1 && decisions===1 && queries===(choice?2:1),'复查异常');
  return {agree:choice,number:'QT-'+id,label:choice?'同意继续':'暂不同意',
    result:choice?'原编号保留，再次检查未重复弹窗':'已退出，游客可浏览公开赛事',opens,decisions};
}

Page({
  data:{rows:[],step:1,done:false,waiting:false,error:'',next:'同意继续'},
  onLoad(){wx.hideShareMenu();},
  onReady(){this.visible=true;return this.run();},
  onShow(){this.visible=true;},
  onHide(){this.visible=false;clearTimeout(this.timer);},
  onUnload(){this.visible=false;clearTimeout(this.timer);},
  async run(){
    if(this.busy||this.data.done||!this.visible)return;
    clearTimeout(this.timer);
    this.busy=true;
    this.setData({error:'',waiting:false});
    try{
      const row=await round(this.data.rows.length);
      const rows=this.data.rows;
      if(rows.some(r=>r.agree===row.agree))throw Error('已验证过这个选择，请重试另一项。');
      const updated=rows.concat(row),done=updated.length===2;
      this.setData({rows:updated,step:2,done,waiting:!done,next:row.agree?'暂不同意':'同意继续'});
      if(!done&&this.visible)this.timer=setTimeout(()=>this.run(),2300);
    }catch(err){this.setData({error:err.message||'演练中断，请重试',waiting:true});}
    finally{this.busy=false;}
  }
});
