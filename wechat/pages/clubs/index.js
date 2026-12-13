const api=require('../../api');
const theme=require('../../theme');
const {orgTypes,field,select,stamp}=require('../../utils');
const types=['venue','club','company','association','training'];
Page({
  data:{clubs:[],visibleClubs:[],applications:[],filter:'all',query:'',expanded:0,loading:true,fields:[],busy:false,shareContact:false,
    filters:[{key:'all',label:'全部'},{key:'mine',label:'已加入'},{key:'near',label:'同城'},{key:'verified',label:'官方认证'}]},
  onShow(){
    theme.apply(this);
    if(wx.getStorageSync('my-clubs')){wx.removeStorageSync('my-clubs');this.setData({filter:'mine'});}
    this.refresh();
  },
  async onPullDownRefresh(){try{await this.refresh();}finally{wx.stopPullDownRefresh();}},
  search(e){
    this.setData({query:e.detail.value});
    clearTimeout(this.searchTimer);
    this.searchTimer=setTimeout(()=>this.refresh(),250);
  },
  onHide(){clearTimeout(this.searchTimer);},
  switchFilter(e){this.setData({filter:e.currentTarget.dataset.filter});return this.refresh();},
  expand(e){const id=e.currentTarget.dataset.id;this.setData({expanded:this.data.expanded===id?0:id});},
  moreClubs(){
    if(this.data.loadingMore||this.data.loading||!this.data.hasMore)return;
    return this.refresh(this.page+1);
  },
  async refresh(next){
    clearTimeout(this.searchTimer);
    const page=Number.isInteger(next)?next:1;
    const revision=this.revision=(this.revision||0)+1;
    const {filter,query}=this.data;
    const q=query.trim().toLowerCase();
    const kinds=q?Object.keys(orgTypes).filter(k=>orgTypes[k].includes(q)):[];
    const path='clubs?view=directory&page='+page+'&filter='+filter+(q?'&q='+encodeURIComponent(q)+'&kinds='+kinds.join(','):'');
    this.setData({loading:page===1,loadingMore:page>1,loadError:''});
    try{
      const [me,result]=await Promise.all([page===1?api('me'):this.data.me,api(path)]);
      if(revision!==this.revision)return;
      const rows=result.items.map(c=>({...c,orgLabel:orgTypes[c.org_type],
        initials:c.name.slice(0,2),until:c.suspended?stamp(c.suspended_until):''}));
      const clubs=page===1?rows:this.data.clubs.concat(rows);
      const registered=!!me&&me.review_status==='approved';
      const lockUntil=me&&Date.parse(me.team_lock_until)>Date.now()?stamp(me.team_lock_until):'';
      this.page=page;
      this.setData({me,registered,canCreate:registered||!!me&&me.isPlatformAdmin,clubs,visibleClubs:clubs,
        applications:result.applications,total:result.total,hasMore:result.more,
        lockUntil,loaded:true,loading:false,loadingMore:false,loadError:''});
    }catch(e){
      if(revision!==this.revision)return;
      if(page>1){
        this.setData({loadingMore:false});
        wx.showToast({title:e.message||'加载失败，请重试',icon:'none'});
      }else this.setData({loadError:e.message,loading:false,applications:[],lockUntil:'',me:null,canCreate:false,clubs:[],visibleClubs:[]});
    }
  },
  async cancelApplication(e) {
    const id=e.currentTarget.dataset.id;
    const application=this.data.applications.find(r=>r.id===id);
    if(this.data.busy||!application)return;
    if(!(await wx.showModal({title:'撤回入驻申请',content:application.name+'\n'+application.region})).confirm)return;
    this.setData({busy:true});
    try{
      await api('club-requests/'+id+'/cancel',{});
      wx.showToast({title:'申请已撤回'});
    }catch(e){wx.showModal({title:'暂时无法撤回',content:e.message,showCancel:false});}
    finally{await this.refresh();this.setData({busy:false});}
  },
  login(){wx.navigateTo({url:'/pages/auth/index'});},
  async act(e){
    const {action,id}=e.currentTarget.dataset;
    if(this.data.busy)return;
    const c=this.data.clubs.find(c=>c.id===id);
    const title={join:'申请入会',primary:'设为主战',leave:'退出俱乐部'}[action];
    const detail={join:'通过后仅加入会员，主战保持不变。',primary:'团体赛仅代表主战馆。首次实际出场后每 90 天可换一次。',leave:'不删除战绩。主战馆退会时会清除主战，管理交接与团体限制仍需满足。'}[action];
    if(!(await wx.showModal({title,content:c.name+'\n'+detail})).confirm)return;
    this.setData({busy:true});
    try{await api(action==='join'?'me/club':'community/'+action,{club_id:id});await this.refresh();wx.showToast({title:action==='join'?'申请已提交':'已更新'});}
    catch(e){wx.showModal({title:'暂时无法操作',content:e.message,showCancel:false});}finally{this.setData({busy:false});}
  },
  openCreate(){
    if(!this.data.canCreate)return this.login();
    const me=this.data.me;
    const options=types.map(id=>({id,nickname:orgTypes[id]}));
    this.setData({creating:true,shareContact:false,error:'',region:me.district?[me.province,me.city,me.district]:[],fields:[
      field('name','组织名称'),{...select('org_type','组织类型',options),value:'club',display:orgTypes.club},
      field('contact','联系人称呼（可用昵称，仅供审核）'),field('address','活动地址（实体球馆必填）'),field('table_count','可用球台数','number','0')]});
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  cancelCreate(){this.setData({creating:false,shareContact:false,error:''});},
  changeContactConsent(e){this.setData({shareContact:e.detail.value.includes('contact')});},
  region(e){this.setData({region:e.detail.value});},
  change(e){this.setData({['fields['+e.currentTarget.dataset.index+'].value']:e.detail.value,error:''});},
  pick(e){const i=e.currentTarget.dataset.index,o=this.data.fields[i].options[e.detail.value];this.setData({['fields['+i+'].value']:o.id,['fields['+i+'].display']:o.nickname});},
  async submitCreate(){
    if(this.data.busy)return;
    const [province,city,district]=this.data.region;
    if(!district)return this.setData({error:'请选择实际所在地区'});
    const data={province,city,district,share_contact:this.data.shareContact===true};
    for(const f of this.data.fields)data[f.key]=String(f.value).trim();
    if(!data.name||!data.contact)return this.setData({error:'请补充组织名称和联系人称呼'});
    this.setData({busy:true,error:''});
    try{await api('clubs',data);this.setData({creating:false,shareContact:false});await this.refresh();wx.showToast({title:'已提交入驻申请'});}
    catch(e){this.setData({error:e.message});}finally{this.setData({busy:false});}
  },
});
