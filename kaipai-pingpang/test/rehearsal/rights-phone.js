const makeClient=require('../../client');
const policy='2.0.4',prior='2.0.3';
const session='clubSession:demo:memory:offline';
const blocked='请先退出未结束赛事或移交职责，历史赛事未结请联系隐私邮箱';
const missing='该微信没有已登记账号';
function check(test,hint){
  if(!test)throw Error(hint);
}
const steps=[
  ['青少年确认新版','同意继续','原监护授权未沿用，须重新确认','参赛前需监护人重新确认'],
  ['模拟监护人授权','确认','独立成年账号确认，恢复参赛资格','我声明是该球员的法定监护人'],
  ['撤回协议同意','确认','模拟账号退出，监护失效，报名保留','停止账号服务并退出所有设备'],
  ['取消注销','取消','未发送注销请求，原账号保留','注销后无法恢复原账号'],
  ['赛事未结束','确认','注销已拦截，仍可管理原资料','注销后无法恢复原账号'],
  ['模拟赛事已结束','确认','注销后已退出，原账号无法再核验','注销后无法恢复原账号']
];

// A local fixture with two independent clients. No native login, storage or
// navigation. The actual server rules are checked separately in isolated MySQL.
function createRun(){
  const adult={id:91000002,age:'adult',version:policy,published:true,activeEvent:true,linked:true};
  const teen={id:91000001,age:'teen',version:prior,guardian:adult.id};
  const number=p=>'QT-'+p.id;
  const ok=data=>({statusCode:200,data});
  const deny=(statusCode,error)=>({statusCode,data:{error}});
  const calls=[];
  let index=0,promptCount=0,choice=null;
  function connect(player){
    const isAdult=player===adult;
    let token='demo-'+player.id;
    const storage=new Map([[session,token],[session+':owner',player.id]]);
    const redirects=[];
    function reply({path,method,header,data}){
      const signed=token && header.Authorization==='Bearer '+token;
      if(method==='GET'&&path==='/api/privacy/version'&&!header.Authorization)return ok({policy});
      if(method==='POST'&&path==='/api/auth/wechat'&&!header.Authorization&&isAdult&&
          data.rightsOnly===true&&Object.keys(data).length===1){
        calls.push('rights');
        if(!adult.linked)return deny(404,missing);
        token='e'.repeat(64);
        return ok({sessionToken:token,playerId:adult.id,isNew:false});
      }
      if(!signed)return deny(403,'模拟账号不一致');
      const accepted=player.version===policy;
      if(method==='GET'&&path==='/api/privacy/status')return ok({policy,playerId:player.id,
        previousPolicy:player.version,age:player.age,needsConfirmation:!!player.version&&!accepted});
      if(method==='GET'&&path==='/api/privacy')return ok({number:number(player),age:player.age,
        acceptedVersion:player.version,accepted,ready:accepted&&(isAdult||!!player.guardian),
        published:accepted&&!!player.published,children:player.id===teen.guardian?[number(teen)]:[],checks:[],queue:[]});
      if(method!=='POST')return deny(403,'未预期的查询');
      calls.push(path.slice('/api/privacy/'.length));
      if(path==='/api/privacy/decision'&&!isAdult&&data.previousPolicy===prior&&data.policy===policy&&
        data.playerId===teen.id&&data.agree===choice&&player.version===prior){
        if(data.agree){teen.version=policy;teen.guardian=null;}
        return ok({ok:true});
      }
      if(path==='/api/privacy/code'&&!isAdult&&accepted&&!teen.guardian){
        teen.code='demo-child-only';
        return ok({code:teen.code});
      }
      if(!isAdult||choice!==true||data.confirm!==true)return deny(403,'操作未确认');
      if(path==='/api/privacy/guardian'&&accepted&&teen.version===policy&&!teen.guardian&&
          data.number===number(teen)&&teen.code&&data.code===teen.code){
        teen.guardian=adult.id;
        teen.code=null;
        return ok({ok:true});
      }
      if(path==='/api/privacy/withdraw'&&accepted){
        adult.version=null;
        adult.published=false;
        teen.guardian=null;
        token=null;
        return ok({ok:true});
      }
      if(path==='/api/privacy/close'&&adult.linked){
        if(adult.activeEvent)return deny(409,blocked);
        adult.linked=false;
        token=null;
        return ok({ok:true});
      }
      return deny(403,'非演练请求');
    }
    const {api,form}=makeClient({
      getStorageSync:key=>storage.get(key),setStorageSync:(key,value)=>storage.set(key,value),
      removeStorageSync:key=>storage.delete(key),reLaunch:opts=>redirects.push(opts.url),
      cloud:{callContainer:reply},
      async showModal(opts){
        const [label,,,snippet]=steps[index];
        check(++promptCount===1&&opts.content.includes(snippet),'确认内容或弹窗次数异常');
        check(index===0?(!isAdult&&opts.title==='隐私政策更新 · '+policy&&opts.confirmText==='同意继续'):
          (isAdult&&opts.title==='请确认'&&opts.confirmText==='确认'&&opts.cancelText==='取消'),'账号或确认选项异常');
        if(index===1)check(opts.content.endsWith(number(teen)),'监护对象不一致');
        // Only the heading is tagged as a drill. Never supply a default answer.
        const res=await wx.showModal({...opts,title:'演练 · '+label});
        check(res&&((res.confirm===true)!==(res.cancel===true)),'尚未选择');
        choice=res.confirm===true;
        return res;
      }
    });
    form.setData=patch=>Object.assign(form.data,patch);
    return {
      api,form,storage,redirects,
      act:action=>form.act({currentTarget:{dataset:{action}}}),
      fill:(key,value)=>form.field({currentTarget:{dataset:{key}},detail:{value}}),
      async refresh(){
        await form.refresh();
        check(!form.data.error&&form.data.state&&form.data.state.number===number(player),'账号状态读取失败');
        return form.data.state;
      },
      exited(times){
        return !api.currentPlayerId()&&!storage.has(session)&&!storage.has(session+':owner')&&!storage.has(session+':rights')&&
          redirects.length===times&&redirects.every(url=>url==='/pages/profile/index')&&!form.data.state&&form.data.showLogin;
      }
    };
  }

  const child=connect(teen),parent=connect(adult);
  async function advance(){
    promptCount=0;
    choice=null;
    calls.length=0;
    let expected;
    if(index===0){
      check(await child.api.checkUpdates(),'未确认新版');
      const state=await child.refresh();
      check(state.accepted&&state.age==='teen'&&!state.ready&&!state.published,'旧监护关系被沿用');
      await child.act('code');
      check(!child.form.data.error&&child.form.data.code,'未生成模拟确认码');
      expected='decision,code';
    }else if(index===1){
      const state=await parent.refresh();
      check(state.ready&&state.age==='adult'&&state.published&&!state.children.length,'监护人初始状态异常');
      parent.fill('number',child.form.data.state.number);
      parent.fill('challenge',child.form.data.code);
      await parent.act('guardian');
      const children=parent.form.data.state.children,now=await child.refresh();
      check(!parent.form.data.error&&children.length===1&&children[0]===now.number&&now.ready&&!now.published&&
        !parent.form.data.challenge&&!child.form.data.code,'未完成独立监护确认');
      expected='guardian';
    }else if(index===2){
      await parent.act('withdraw');
      check(parent.exited(1)&&adult.activeEvent&&!(await child.refresh()).ready,'撤回后仍有授权或报名丢失');
      await parent.act('rights');
      const state=parent.form.data.state;
      check(state&&!state.accepted&&!state.ready&&!state.published&&!state.children.length&&state.age==='adult'&&
        parent.api.currentPlayerId()===adult.id&&parent.storage.get(session+':rights'),'原资料管理状态异常');
      expected='withdraw,rights';
    }else{
      if(index===5)adult.activeEvent=false; // advance the fixture, never change a real event
      await parent.act('close');
      if(index===5){
        check(parent.exited(2),'注销后未清除模拟登录状态');
        await parent.act('rights');
        check(parent.form.data.error===missing&&parent.exited(2),'仍可核验原模拟账号');
        expected='close,rights';
      }else{
        check(parent.form.data.error===(index===3?'':blocked)&&parent.api.currentPlayerId()===adult.id&&
          parent.redirects.length===1&&!parent.form.data.busy&&parent.form.data.state&&adult.linked,'未正确取消或拦截注销');
        await parent.refresh();
        expected=index===3?'':'close';
      }
    }
    check(promptCount===1&&choice===(index!==3)&&calls.join(',')===expected,'请按指定选项重新演练');
    const [label,button,result]=steps[index++];
    return {label,button,result};
  }
  return advance;
}

Page({
  data:{rows:[],next:'青少年确认新版',button:'同意继续',done:false,error:'',waiting:true},
  onLoad(){wx.hideShareMenu();},
  // Optional direct entry only starts the first original modal. Neither
  // option answers it. A later onShow never acts on behalf of the tester.
  onReady(){if(typeof startOnReady!=='undefined'&&startOnReady)return this.run();},
  onShow(){this.visible=true;},
  onHide(){this.visible=false;clearTimeout(this.timer);},
  onUnload(){this.onHide();this.advance=null;},
  async run(){
    if(this.busy||!this.visible||this.data.done)return;
    this.busy=true;
    clearTimeout(this.timer);
    if(!this.advance)this.advance=createRun();
    this.setData({waiting:false,error:''});
    try{
      const row=await this.advance();
      if(!this.advance)return;
      const rows=this.data.rows.concat(row),done=rows.length===steps.length;
      const [next,button]=done?['','']:steps[rows.length];
      this.setData({rows,next,button,done,waiting:!done});
      if(!done&&this.visible)this.timer=setTimeout(()=>this.run(),1800);
    }catch(error){
      if(!this.advance)return;
      this.advance=null;
      this.setData({rows:[],next:steps[0][0],button:steps[0][1],error:error.message||'演练中断',waiting:true});
    }finally{this.busy=false;}
  }
});
