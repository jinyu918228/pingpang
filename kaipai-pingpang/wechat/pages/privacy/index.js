const theme=require('../../theme');
const api=require('../../api');
const prompts={
  publish:'单独同意向所有访客公开昵称、头像、QT 编号、主战馆、个人正式战绩及积分排名？当前和往期赛事将显示公开身份。地区榜可能显示你所在的地区。可随时撤回。',
  hide:'确认撤回公开授权？个人卡片及排名将停止公开。重新查看当前和往期赛事时，每场赛事使用独立的匿名编号，正式赛比分保留。',
  withdraw:'停止账号服务并退出所有设备，同时撤销公开和监护授权。已报名赛事不会自动退赛。仍可通过隐私中心管理原资料。',
  delete:'不可恢复地清除登记资料、头像、地区、原电脑登录资料及会员关系，退出所有设备。保留微信关联、年龄组、编号、竞赛及必要核验记录。',
  close:'注销后无法恢复原账号，清除个人资料及登录关联，撤销对其他账号的监护授权。编号、赛果和必要核验记录仍保留。确定注销？',
  guardian:'我声明是该球员的法定监护人，已核对编号、阅读政策和协议，同意其登记、参加比赛及相应信息处理。正式赛将按赛事分配匿名编号并展示比分。',
  release:'撤回后该球员不能继续报名或操作，已有报名不会自动取消。请先安排退赛或联系平台。',
  review:'确认本次审核结果？'
};
const labels={pending:'待审核',allow:'已通过，请回原页重新提交相同内容',deny:'未通过，请修改'};
function title(scope){
  if(scope.includes('avatar'))return '头像';
  if(scope.includes('community')||scope.endsWith('/clubs'))return '俱乐部资料';
  if(scope.includes('event'))return '赛事信息';
  if(scope.includes('team'))return '队伍名称';
  return '球场昵称';
}
// The same nickname needs separate approval for registration and profile edits.
function myCheck({id,scope,decision}){
  const registration=scope==='/api/reapply', profile=scope==='/api/profile';
  const label=registration?'参赛登记昵称':profile?'「我的」修改昵称':title(scope);
  let status=labels[decision];
  if(decision==='allow'){
    if(registration)status='已通过。若登记表仍可编辑，请回参赛登记页重新提交相同昵称';
    if(profile)status='已通过。请在「我的」点击昵称，重新提交相同昵称';
  }
  return {id,label,status};
}
Page({
  data:{largeFont:false,canOpenGuide:typeof wx.openPrivacyContract==='function',state:null,error:'',busy:false,
    code:'',number:'',challenge:'',tab:'policy',showLogin:false},
  onShow(){theme.apply(this);return this.refresh();},
  onHide(){this.serial=(this.serial||0)+1;this.setData({state:null,showLogin:false,code:'',challenge:'',number:'',busy:false,error:''});},
  onUnload(){this.serial=(this.serial||0)+1;},
  select(e){this.setData({tab:e.currentTarget.dataset.tab});},
  field(e){this.setData({[e.currentTarget.dataset.key]:e.detail.value.trim()});},
  async refresh(){
    if(this.data.busy)return;
    const rev=this.serial=(this.serial||0)+1;
    const owner=api?.currentPlayerId?.();
    const reset=!this.session?.();
    this.session=owner && (api.accountGuard?.(owner)||(()=>api.currentPlayerId()===owner));
    this.setData({state:null,showLogin:!owner,error:'',code:'',...(reset?{number:'',challenge:''}:{})});
    if(!owner)return;
    try{
      const state=await api('privacy');
      if(rev!==this.serial||!this.currentSession())return;
      state.registrationHint=state.checks.some(x=>x.scope==='/api/reapply' && ['pending','allow'].includes(x.decision));
      state.checks=state.checks.map(myCheck);
      // Refreshing must create a new image node, even for the same submission.
      state.queue=state.queue.map(x=>{
        const {text,image}=JSON.parse(x.sample);
        return {id:x.id,label:title(x.scope),text,image,reviewKey:rev+'-'+x.id,imageState:image?'loading':''};
      });
      this.setData({state});
    }catch(e){if(rev===this.serial && this.currentSession())this.setData({error:e.message});}
  },
  currentSession(){
    if(this.session?.())return true;
    this.session=null;
    this.serial=(this.serial||0)+1;
    this.setData({state:null,showLogin:!api.currentPlayerId(),code:'',number:'',challenge:'',busy:false,error:'账号已变化，请刷新状态'});
    return false;
  },
  reviewItem({id,reviewKey}){
    const state=this.data.state;
    if(!state?.admin||!this.currentSession())return;
    const item=state.queue.find(x=>String(x.id)===String(id));
    if(!item||item.reviewKey!==this.serial+'-'+id)return;
    if((item.image||reviewKey!==undefined)&&reviewKey!==item.reviewKey)return;
    return item;
  },
  reviewImage(e){
    const item=this.reviewItem(e.currentTarget.dataset);
    if(!item?.image||item.imageState==='failed')return;
    const loaded=e.type==='load'&&e.detail?.width>0&&e.detail?.height>0;
    const index=this.data.state.queue.indexOf(item);
    this.setData({['state.queue['+index+'].imageState']:loaded?'ready':'failed'});
  },
  checkReview(dataset){
    const item=this.reviewItem(dataset);
    if(!item||!['allow','deny'].includes(dataset.decision))throw Error('审核内容已变化，请刷新状态');
    if(dataset.decision==='allow'&&item.image&&item.imageState!=='ready')
      throw Error('图片尚未正常显示，无法通过。请刷新状态后重试。');
  },
  async act(e){
    if(this.data.busy)return;
    const {action,id,decision,child,reviewKey}=e.currentTarget.dataset;
    if(action==='login'||action==='rights'){
      if(!this.data.showLogin||api.currentPlayerId())return this.refresh();
    }else if(!this.data.state || !this.currentSession() || (action==='accept' && this.data.state.accepted))return;
    const rev=this.serial;
    this.setData({busy:true,error:''});
    let code='';
    try{
      if(action==='rights'||action==='login'){
        await api.wechatLogin({rightsOnly:action==='rights'});
      }else{
        const number=child||this.data.number;
        let data={};
        if(action==='logout'){
          await api('logout',{});
          wx.reLaunch({url:'/pages/profile/index'});
          return;
        }
        if(action==='accept')data=await api.agreement(this.data.state.age);
        else if(action!=='code'){
          const content=prompts[action];
          if(!content)return;
          if(action==='review')this.checkReview({id,decision,reviewKey});
          const response=await wx.showModal({title:decision?(decision==='allow'?'通过内容':'拒绝内容'):'请确认',
            content:content+(['guardian','release'].includes(action)?' '+number:''),confirmText:'确认',cancelText:'取消'});
          if(rev!==this.serial || !this.currentSession() || !response.confirm)return;
          data={confirm:true};
          if(action==='guardian')Object.assign(data,{number,code:this.data.challenge});
          if(action==='release')data.number=number;
          if(action==='review'){
            this.checkReview({id,decision,reviewKey});
            Object.assign(data,{id,decision});
          }
        }
        if(rev!==this.serial||!this.currentSession())return;
        const result=await api('privacy/'+action,data);
        code=result.code||'';
      }
    }catch(err){
      if(rev!==this.serial || (this.session && !this.currentSession()))return;
      if(action==='review' && err.statusCode===403)this.setData({state:{...this.data.state,admin:false,queue:[]}});
      this.setData({error:err.message||'操作未完成'});
      return;
    }
    finally{if(rev===this.serial)this.setData({busy:false});}
    if(rev!==this.serial)return;
    this.setData({number:'',challenge:''});
    const next=rev+1;
    await this.refresh();
    if(this.serial===next&&this.data.state)this.setData({code});
  },
  openGuide(){
    if(!this.data.canOpenGuide)return;
    wx.openPrivacyContract({fail:()=>wx.showToast({title:'暂时无法打开，请稍后再试',icon:'none'})});
  }
});
