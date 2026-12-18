const api=require('../../api');
const theme=require('../../theme');
const media=require('../../media');
const {stamp,orgTypes}=require('../../utils');
const names={move:'更名或迁址',close:'停业申请',reopen:'恢复营业',handover:'负责人交接',nominate:'管理员提名',feedback:'反馈',identity:'身份资料更正',appeal:'成绩申诉',correction:'赛后改判',certify:'官方认证'};
const states={pending:'待处理',answered:'主办方已答复',closed:'平台已复核',escalated:'待平台复核',approved:'已通过',rejected:'已退回'};
const proofNames={venue:'营业执照、场馆照片、负责人证明',club:'组织介绍、历史活动记录、负责人证明',company:'单位证明、负责人授权书',association:'登记证明、负责人授权书',training:'营业执照、教学场地照片、负责人证明'};
const num='number',note='detail',why='reason';
const actions={
  'add-admin':['增设平台管理员',[num,why],'将获得全平台资料审核、人员授权、赛事及处罚权限。请核对本人和编号。'],
  'remove-admin':['撤销平台权限',[why],'撤销后不再能操作平台管理，保留球员战绩。'],
  authorize:['授权城市协办',[num,'province','city','days'],'仅可协办所选城市的赛事。授权到期自动失效，最长 365 天。'],
  'revoke-city':['收回城市权限',[],'本次授权将立即失效。'],
  feedback:['提交反馈',[note]],identity:['申请更正登记资料',[note],'请说明需要修改的内容及联系方式，平台核实归属后处理。请勿上传身份证件。'],
  approve:['确认通过',['reply']],reject:['退回申请',['reply']],answer:['答复申诉',['reply'],'若比分有误，请另外在记分页更正。'],
  escalate:['申请平台复核',[],'原有说明和证明将一起转给平台。'],
  appeal:['成绩申诉',[note],'结赛后 72 小时内可提交。主办方答复后或超时 48 小时可申请平台复核。证明供本人及有权限的主办方和平台人员查看，请遮挡无关信息。'],
  edit:['编辑俱乐部资料',['intro','table_count'],'简介和封面会公开展示，请勿附上私人信息。'],
  move:['更名或迁址',['name','province','city','district','address',note],'平台核准后更新。原赛事保留原主办馆信息，官方认证需重新申请。'],
  close:['申请停业',[note],'请先处理未结束的赛事。停业后不再接受新会员或发布赛事。'],
  reopen:['申请恢复营业',[note]],
  certify:['申请官方认证',[note]],uncertify:['撤销官方认证',[why],'撤销后该馆无法申请 T3 及以上比赛。'],
  handover:['移交负责人',[num,note],'接任会员确认后生效。原负责人保留会员身份，失去原管理权限。'],
  takeover:['核实后交接',[num,why],'限负责人失联等情况。核实后立即交给指定会员，记录原负责人及原因。'],
  nominate:['提名管理员',[num,note],'由负责人或平台核实，获准后可以处理会员和本馆赛事。'],
  resign:['辞去本馆管理员',[],'退出管理后保留会员身份。'],
  remove:['清退会员',[num,why],'将解除该会员与本馆的关系，保留历史战绩。'],
  grant:['授权管理员',[],'请与本人核对球员编号。仅限本馆，可审批入会、维护馆资料、提名管理员、发布和管理赛事、录分、更正成绩及发放赛季分。任免管理员须负责人或平台办理。'],
  revoke:['撤销管理员',[],'立即撤销本馆管理权限，保留会员身份。'],
  penalize:['登记处罚',[why,'penalty_points','star_deduction','suspend_days'],'扣减活跃分或星级，停赛期间暂停发赛和新增授权。'],
  undo:['撤销本次处罚',[why],'撤销后按剩余有效处罚重新计算。'],
};
const titles={name:'新名称',district:'区县',number:'完整球员编号 QT-00000001',province:'省份',city:'城市',days:'授权天数',real_name:'核实后的姓名',phone:'核实后的手机号',detail:'申请说明',reason:'操作原因',reply:'处理说明',intro:'俱乐部简介',address:'场馆地址',table_count:'可用球台数',penalty_points:'扣减活跃分',star_deduction:'扣减星级',suspend_days:'停赛天数'};
const numeric=['days','phone','table_count','penalty_points','star_deduction','suspend_days'];
const qt=id=>'QT-'+String(id).padStart(8,'0');
function describe(w){
  const payload=w.payload||{};
  return {...w,when:stamp(w.created_at),label:w.kind==='award'?'赛季名次复核':names[w.kind],state:states[w.status],
    subject:w.kind==='award'?w.title+' · '+w.changes:w.title?w.title+' · '+w.an+' 对 '+w.bn:[w.name,w.nickname,w.number,payload.name,payload.province,payload.city,payload.district,payload.address,payload.target?('接任 '+qt(payload.target)):''].filter(Boolean).join(' · '),
    comparison:w.kind==='correction'?payload.old.map(x=>x.join(':')).join('  ')+' → '+payload.games.map(x=>x.join(':')).join('  '):''};
}
Page({
  data:{busy:false,form:null,club:null,me:null,tab:'cases',items:[],notices:[],error:'',status:'加载中…'},
  onLoad(o){this.clubId=Number(o.club);this.appeal=Number(o.match);this.setData({tab:o.tab||'cases'});},
  onShow(){theme.apply(this);if(!this.data.form)this.refresh();},
  async onPullDownRefresh(){try{if(!this.data.form) await this.refresh();}finally{wx.stopPullDownRefresh();}},
  async refresh(){
    try{
      const me=await api('me');if(!me)throw Error('请先登录');
      this.setData({me,error:'',status:''});
      if(this.appeal){this.show('appeal',{id:this.appeal},'对局 #'+this.appeal,'official/'+this.appeal+'/appeal');this.appeal=null;return;}
      if(this.clubId){
        const club=(await api('clubs?clubId='+this.clubId)).find(c=>c.id===this.clubId);
        if(!club)throw Error('找不到此俱乐部');
        const [requests,roster,penalties]=await Promise.all([api('club-requests?status=pending&clubId='+club.id),api('clubs/'+club.id+'/members'),api('clubs/'+club.id+'/penalties')]);
        const owner=club.owner_id===me.id;
        const buttons=['edit',...(!club.verified?['certify']:[]),...(owner?['handover',...(club.closed_at?['reopen']:['move','close'])]:[]),...(roster.canRevoke?['remove']:['nominate','resign']),
          ...(me.isPlatformAdmin?['takeover','penalize',...(club.verified?['uncertify']:[])]:[])];
        this.setData({club:{...club,type:orgTypes[club.org_type]},buttons:buttons.map(key=>({key,label:actions[key][0]})),...roster,
          requests:requests.filter(r=>r.canReview&&r.club_id===club.id).map(r=>({...r,number:qt(r.applicant_id)})),
          penalties:penalties.map(p=>({...p,when:stamp(p.created_at),until:p.effective_until?stamp(p.effective_until):''}))});
        return;
      }
      if(this.data.tab==='notices'){
        const rows=await api('community/notices');
        this.setData({notices:rows.map(r=>({...r,when:stamp(r.created_at)}))});
        if(rows.length)await api('community/seen',{id:rows[0].id});
        return;
      }
      const [general,official]=await Promise.all([api('community/inbox'),api('official/cases')]);
      const items=general.cases.concat(official).map(describe).sort((a,b)=>Number(b.canAct)-Number(a.canAct)||b.id-a.id);
      this.setData({items,grants:general.grants.map(g=>({...g,until:stamp(g.expires_at)})),admins:general.admins});
    }catch(e){this.setData({error:e.message,status:'',club:null,members:[],items:[],admins:[],grants:[],images:null,me:null,requests:[],notices:[],penalties:[],buttons:[]});}
  },
  open(e) {
    const {action,id,area,index}=e.currentTarget.dataset;
    const {club,items,members,grants,admins}=this.data;
    const info={};let subject=club?club.name:'',url='community/'+action;
    if(club)info.club_id=club.id;
    if(area==='case'){
      const w=items[index];info.id=w.id;subject=w.label+' · '+w.subject;
      if(['appeal','correction'].includes(w.kind))url='official/'+w.id+'/'+action;
      if(w.kind==='award')url='awards/'+w.id+'/'+action;
      if(w.kind==='correction'&&action==='approve'&&w.payload.drawDecision){
        info.drawDecision=w.payload.drawDecision;
        subject+=' · '+w.comparison+'。'+w.payload.drawImpact;
      }
      if(w.kind==='identity'&&action==='approve')info.identity=true;
    }
    if(area==='grant'){
      const g=grants[index];info.number=g.number;info.province=g.province;info.city=g.city;subject=g.nickname+' · '+g.city;
    }
    if(area==='member'){
      const p=members[index];subject+=' · '+p.nickname+' '+p.number;
      url='clubs/'+club.id+'/admins/'+p.id+'/'+action;
    }
    if(area==='request'){
      const r=this.data.requests[index];subject+=' · '+r.nickname+' '+r.number;
      url='club-requests/'+id+'/'+action;
    }
    if(action==='remove-admin'){info.number=admins[index].number;subject=admins[index].nickname+' '+info.number;}
    if(action==='penalize'){url='clubs/'+club.id+'/penalize';info.request_id='penalty-'+Date.now()+'-'+this.data.me.id;}
    if(action==='undo'){url='clubs/'+club.id+'/penalties/'+id+'/revoke';subject+=' · 处罚 #'+id;}
    this.show(action,info,subject,url);
  },
  show(action,info,subject,url){
    const club=this.data.club||{};
    const [title,keys,hint]=actions[action];
    const fields=keys.concat(info.identity?['real_name','phone']:[]).map(key=>({key,label:titles[key],kind:numeric.includes(key)?'number':'text',
      value:['move','edit'].includes(action)?String(club[key]==null?'':club[key]):action==='penalize'&&numeric.includes(key)?'0':''}));
    const proof=action==='certify'?proofNames[club.org_type]:'';
    this.setData({error:'',form:{action,info,subject,url,title,fields,hint:proof?'仅本人和平台管理员可查，请遮挡无关信息，按顺序选择图片。'+proof:hint||'',proofCount:proof?proof.split('、').length:1,files:[]}});
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  input(e){this.setData({['form.fields['+e.currentTarget.dataset.index+'].value']:e.detail.value});},
  gender(e){this.setData({'form.genderIndex':Number(e.detail.value)});},
  region(e){if(this.data.form.action==='move')this.setData({'form.fields[3].value':e.detail.value[2]});this.setData({'form.fields[1].value':e.detail.value[0],'form.fields[2].value':e.detail.value[1]});},
  async pictures(){
    try{
      const f=this.data.form;
      if(f.action==='edit')this.setData({'form.cover':await media.upload()});
      else this.setData({'form.files':await media.proof(f.proofCount)});
    }catch(e){this.setData({error:e.message||'未选择图片'});}
  },
  async evidence(e){
    const w=this.data.items[e.currentTarget.dataset.index];
    try{
      const images=(await api(w.kind==='certify'?'community/evidence?id='+w.id:'official/'+w.id+'/evidence')).files;
      this.setData({images});
    }catch(e){this.setData({error:e.message});}
  },
  closeImages(){this.setData({images:null});},
  cancel(){this.setData({form:null,error:''});this.refresh();},
  async submit(){
    if(this.data.busy)return;
    const f=this.data.form;
    const payload={...f.info};
    if(f.info.identity&&f.genderIndex)payload.gender=f.genderIndex===1?'M':'F';
    for(const k of f.fields){
      if(!k.value.trim())return this.setData({error:'请填写'+k.label});
      payload[k.key]=k.key!=='phone'&&numeric.includes(k.key)?Number(k.value):k.value.trim();
    }
    if(f.action==='certify')payload.files=f.files;
    if(f.action==='appeal')payload.proof=f.files[0]||'';
    if(f.cover)payload.cover=f.cover;
    if(f.action==='reject')payload.reason=payload.reply;
    if(payload.drawDecision && !(await wx.showModal({title:payload.drawDecision==='redraw'?'确认重排后续对阵':'确认保留原有晋级',content:f.subject,confirmText:'确认裁定'})).confirm)return;
    this.setData({busy:true,error:''});
    try{
      await api(f.url,payload);
      this.setData({form:null,images:null});wx.showToast({title:'操作成功'});
      if(f.action==='resign')wx.navigateBack();else await this.refresh();
    }catch(e){this.setData({error:e.message});}finally{this.setData({busy:false});}
  },
  visit(e){
    if(e.currentTarget.dataset.id)wx.setStorageSync('draw-focus-event',Number(e.currentTarget.dataset.id));
    if(this.clubId)wx.setStorageSync('publish-club-id',this.clubId);
    wx.switchTab({url:'/pages/events/index'});
  },
});
