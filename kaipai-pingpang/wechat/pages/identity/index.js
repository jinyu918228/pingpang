const api=require('../../api');
const theme=require('../../theme');

function loginProof(){
  return new Promise((resolve,reject)=>wx.login({
    success:res=>res.code?resolve(res.code):reject(new Error('未能核实当前微信，请重试')),
    fail:()=>reject(new Error('微信授权未完成，请重试')),
  }));
}
function confirmLink(email) {
  return new Promise(resolve=>wx.showModal({
    title:'确认关联原账号',
    content:'请确认 '+email+' 是你的原注册邮箱。关联后，当前微信将使用原编号、成绩和权限，原有登录会话将退出。请勿替他人操作。',
    confirmText:'本人关联',
    success:r=>resolve(r.confirm),
    fail:()=>resolve(false),
  }));
}
Page({
  data:{largeFont:false,loading:true,ready:false,busy:false,error:'',linked:false,number:'',eligible:false,showLogin:false},
  onShow(){theme.apply(this);if(!this.data.ready)this.load();},
  onHide(){if(!this.data.busy)this.setData({ready:false,eligible:false});},
  login(){
    if(this.data.loading||!this.data.showLogin)return;
    return this.load(true);
  },
  retry(){if(!this.data.loading)return this.load();},
  async load(login=false){
    this.setData({loading:true,showLogin:false,error:''});
    try{
      let me=await api('me');
      if(!me && api.currentPlayerId())throw Error('请重新加载账号状态');
      if(!me && !login){this.setData({ready:false,eligible:false,showLogin:true});return;}
      if(!me){await api.wechatLogin();me=await api('me');}
      if(!me)throw new Error('请先完成微信登录');
      if(me.privacyReady===false)throw Error('请先在隐私中心完成协议或监护确认');
      this.setData({eligible:me.review_status==='incomplete',number:me.number,ready:true});
    }catch(e){
      this.setData({error:e.message,showLogin:login&&!api.currentPlayerId()});
    }finally{this.setData({loading:false});}
  },
  async submit(e){
    if(this.data.busy||!this.data.eligible||this.data.linked)return;
    const email=(e.detail.value.email||'').trim(),password=e.detail.value.password||'';
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||password.length<8||password.length>128) {
      this.setData({error:'请填写原电脑端注册邮箱和 8 至 128 位密码。'});
      return;
    }
    this.setData({busy:true,error:''});
    try{
      if(!await confirmLink(email))return;
      const code=await loginProof();
      const linked=await api('identity/link',{email,password,code,confirm:true});
      this.setData({linked:true,number:linked.number,eligible:false});
      await this.enter();
    }catch(err){
      this.setData({error:err.message});
    }finally{this.setData({busy:false});}
  },
  async enter(){
    if(this.entering)return;
    this.entering=true;
    try{
      await api.wechatLogin();
      const me=await api('me');
      if(!me||me.number!==this.data.number)throw new Error('请使用刚关联的微信重新登录');
      wx.showToast({title:'已找回原账号',icon:'success'});
      wx.switchTab({url:'/pages/profile/index'});
    }catch(e){
      this.setData({error:'关联已完成，请重新微信登录。'+e.message});
    }finally{this.entering=false;}
  },
  back(){wx.switchTab({url:'/pages/profile/index'});}
});
