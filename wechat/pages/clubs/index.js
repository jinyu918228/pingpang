const api=require('../../api');
const theme=require('../../theme');
const {orgTypes,field,select,stamp}=require('../../utils');
const types=['venue','club','company','association','training'];
Page({
  data:{clubs:[],visibleClubs:[],filter:'all',query:'',expanded:0,loading:true,fields:[],busy:false,
    filters:[{key:'all',label:'全部'},{key:'mine',label:'已加入'},{key:'near',label:'同城'},{key:'verified',label:'官方认证'}]},
  onShow(){
    theme.apply(this);
    if(wx.getStorageSync('my-clubs')){wx.removeStorageSync('my-clubs');this.setData({filter:'mine'});}
    this.refresh();
  },
  async onPullDownRefresh(){try{await this.refresh();}finally{wx.stopPullDownRefresh();}},
  applyFilter(){
    const {clubs,filter,query}=this.data,q=query.trim().toLowerCase();
    this.setData({visibleClubs:clubs.filter(c=>(filter==='all'||filter==='mine'&&c.joined||filter==='near'&&c.near||filter==='verified'&&c.verified)
      &&[c.name,c.city,c.district,c.address,c.orgLabel].some(s=>s&&s.toLowerCase().includes(q)))});
  },
  search(e){this.setData({query:e.detail.value},()=>this.applyFilter());},
  switchFilter(e){this.setData({filter:e.currentTarget.dataset.filter},()=>this.applyFilter());},
  expand(e){const id=e.currentTarget.dataset.id;this.setData({expanded:this.data.expanded===id?0:id});},
  async refresh(){
    const revision=this.revision=(this.revision||0)+1;
    try{
      const [me,list]=await Promise.all([api('me'),api('clubs')]);
      const requests=me?await api('club-requests'):[];
      if(revision!==this.revision)return;
      const clubs=list.map(c=>{
        const joined=!!me&&(me.memberClubIds||[]).includes(c.id);
        const primary=!!me&&me.club_id===c.id;
        const manage=!!me&&(me.isPlatformAdmin||(me.clubAdminIds||[]).includes(c.id));
        const near=!!me&&me.city===c.city;
        const pending=requests.filter(r=>r.club_id===c.id&&r.canReview).length;
        const applied=requests.some(r=>r.club_id===c.id&&r.mine&&r.status==='pending');
        return {...c,orgLabel:orgTypes[c.org_type],joined,primary,manage,near,pending,applied,
          initials:c.name.slice(0,2),until:c.suspended?stamp(c.suspended_until):'',
          priority:(manage?8:0)+(primary?4:0)+(joined?2:0)+Number(near)};
      }).sort((a,b)=>b.priority-a.priority||b.pending-a.pending||a.rank-b.rank);
      const registered=!!me&&me.review_status==='approved';
      this.setData({me,registered,canCreate:registered||!!me&&me.isPlatformAdmin,clubs,loaded:true,loading:false,loadError:''},()=>this.applyFilter());
    }catch(e){this.setData({loadError:e.message,loading:false});}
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
    this.setData({creating:true,error:'',region:me.district?[me.province,me.city,me.district]:[],fields:[
      field('name','组织名称'),{...select('org_type','组织类型',options),value:'club',display:orgTypes.club},
      field('contact','联系人（仅供审核）','text',me.real_name||''),field('address','活动地址（实体球馆必填）'),field('table_count','可用球台数','number','0')]});
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  cancelCreate(){this.setData({creating:false,error:''});},
  region(e){this.setData({region:e.detail.value});},
  change(e){this.setData({['fields['+e.currentTarget.dataset.index+'].value']:e.detail.value,error:''});},
  pick(e){const i=e.currentTarget.dataset.index,o=this.data.fields[i].options[e.detail.value];this.setData({['fields['+i+'].value']:o.id,['fields['+i+'].display']:o.nickname});},
  async submitCreate(){
    if(this.data.busy)return;
    const [province,city,district]=this.data.region;
    if(!district)return this.setData({error:'请选择实际所在地区'});
    const data={province,city,district};
    for(const f of this.data.fields)data[f.key]=String(f.value).trim();
    if(!data.name||!data.contact)return this.setData({error:'请补充组织名称和联系人'});
    this.setData({busy:true,error:''});
    try{await api('clubs',data);this.setData({creating:false});await this.refresh();wx.showToast({title:'已提交入驻申请'});}
    catch(e){this.setData({error:e.message});}finally{this.setData({busy:false});}
  },
});
