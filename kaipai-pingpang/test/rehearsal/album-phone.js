const client=require('../../client');
const createQueue=require('../../model');
const names={avatar:'头像',poster:'海报'};
const scopes={avatar:'/api/community/avatar',poster:'/api/event/27/poster'};
function initial(){
  return ['avatar','poster'].map(kind=>({kind,name:names[kind],status:'待选择',count:0,size:'',result:''}));
}
function reason(error){
  const msg=String(error&&error.errMsg||'');
  if(/privacy|隐私指引|隐私协议|隐私保护/i.test(msg))return '微信隐私要求未满足';
  if(/cancel|取消/i.test(msg))return '已取消选择';
  if(/permission|auth deny|auth denied|权限|拒绝授权/i.test(msg))return '选图权限未获准';
  return '选图未完成';
}
Page({
  data:{rows:initial(),pickKey:0,state:null,busy:false,error:'',hint:'请先选择蓝色头像，再选择绿色海报。'},
  onLoad(){wx.hideShareMenu();this.reset();},
  reset(){
    clearTimeout(this.timer);
    this.seq=(this.seq||0)+1;
    this.pending=null;
    this.queue=createQueue(client.mobileNumber);
    this.setData({rows:initial(),pickKey:this.seq,state:null,error:'',busy:false,hint:'请先选择蓝色头像，再选择绿色海报。'});
  },
  onUnload(){
    clearTimeout(this.timer);
    this.seq++;
    this.pending=null;
    this.queue=null;
    this.data.state=null;
  },
  update(kind,patch){
    const rows=this.data.rows.map(row=>row.kind===kind?Object.assign({},row,patch):row);
    this.setData({rows});
  },
  finish(op,status){
    if(this.pending!==op)return;
    clearTimeout(this.timer);
    this.pending=null;
    this.update(op.kind,{status});
    this.setData({pickKey:op.serial,state:null,busy:false,hint:status+'。可再次选择或清空本次结果。'});
  },
  begin(kind){
    if(this.pending||!this.queue)return;
    const op=this.pending={kind,serial:++this.seq,phase:'pick'};
    this.update(kind,{status:'等待选图回调'});
    this.setData({state:null,hint:'等待'+names[kind]+'选择结果',error:''});
    // Native pickers can hide the page. Keep this attempt alive across onShow.
    this.timer=setTimeout(()=>this.finish(op,'未收到选图回调'),90000);
    return op;
  },
  currentButton(e){return String(e?.currentTarget?.dataset?.pickKey)===String(this.data.pickKey);},
  beginAvatar(e){if(this.currentButton(e)&&!this.pending)this.begin('avatar');},
  avatar(e){
    const op=this.pending;
    if(!this.currentButton(e)||!op||op.kind!=='avatar'||op.phase!=='pick')return;
    const path=e.detail&&e.detail.avatarUrl;
    if(!path)return this.finish(op,reason(e.detail));
    return this.compress(op,path);
  },
  avatarError(e){
    const op=this.pending;
    if(this.currentButton(e)&&op&&op.kind==='avatar'&&op.phase==='pick')this.finish(op,reason(e.detail));
  },
  poster(){
    const op=this.begin('poster');
    if(!op)return;
    try{
      wx.chooseMedia({count:1,mediaType:['image'],sizeType:['compressed'],sourceType:['album'],
        success:res=>{
          if(this.pending!==op||op.phase!=='pick')return;
          const file=res?.tempFiles?.[0];
          if(!file||!file.tempFilePath)return this.finish(op,'未取得所选海报');
          return this.compress(op,file.tempFilePath);
        },
        fail:err=>{if(op.phase==='pick')this.finish(op,reason(err));}
      });
    }catch(err){this.finish(op,reason(err));}
  },
  async compress(op,path){
    const kind=op.kind;
    op.phase='compress';
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.finish(op,'读取或压缩超时'),18000);
    this.update(kind,{status:'已选图，正在压缩'});
    try{
      const value=await (kind==='avatar'?client.upload(path):client.poster(path));
      if(this.pending!==op)return;
      if(!value)throw Error();
      op.value=value;
      op.phase='image';
      const id=op.serial;
      const sample=JSON.stringify({text:'',image:value});
      const api=async()=>({admin:true,queue:[{scope:scopes[kind],id,sample}],checks:[]});
      api.currentPlayerId=()=>92;
      const form=op.form=client.makeForm(api,{});
      form.serial=id*10;
      Object.defineProperty(form,'data',{get:()=>this.data});
      form.setData=values=>{if(this.pending===op)this.setData(values);};
      clearTimeout(this.timer);
      this.timer=setTimeout(()=>this.finish(op,'图片显示超时'),10000);
      await form.refresh();
    }catch{this.finish(op,'已选图，读取或压缩失败');}
  },
  reviewImage(e){
    const op=this.pending;
    if(!op||op.phase!=='image')return;
    const item=op.form.reviewItem(e.currentTarget.dataset);
    if(!item||item.imageState!=='loading')return;
    op.form.reviewImage(e);
    if(e.type!=='load'||!(e.detail?.width>0&&e.detail?.height>0))return this.finish(op,'图片未正常显示');
    try{op.form.checkReview({id:item.id,reviewKey:item.reviewKey,decision:'allow'});}
    catch{return this.finish(op,'图片不可通过');}
    const {kind,value}=op;
    const q=this.queue;
    const old=q.saved(kind);
    const ticket=q.submit(kind,value);
    if(!['saved','pending'].includes(ticket.status))return this.finish(op,'模拟审核状态异常');
    if(ticket.status==='pending'){
      if(!q.review(ticket.id,'allow')||q.saved(kind)!==old||q.submit(kind,value).status!=='saved')
        return this.finish(op,'模拟重交失败');
    }
    if(q.saved(kind)!==value)return this.finish(op,'结果未核对');
    const count=this.data.rows.find(row=>row.kind===kind).count+1;
    this.update(kind,{count,size:e.detail.width+'×'+e.detail.height,
      result:!old?'模拟通过并重交':old===value?'压缩一致，沿用审核':ticket.status==='saved'?'已审原图，沿用审核':'压缩不同，已重新审核'});
    this.finish(op,'已选取并加载');
    this.setData({hint:this.data.rows.every(r=>r.count>=2)?'两类图片均已完成两次选取':'请再次选取同一张测试图，核对是否沿用审核。'});
  }
});
