const api = require('../../api');
const media = require('../../media');
const theme = require('../../theme');
const { labels, orgTypes, scoreEditor, readScores, readExit, reviewLabels, friendlyConf, decorateMatch, field } = require('../../utils');

function taskRow(match, me) {
  const m=decorateMatch(match,me);
  return {...m,clubName:m.event_club_name||'',buttons:m.actions.map(key=>({key,label:labels[key]}))};
}

function requestRow(r){
  return {
    ...r,
    title: (r.kind === 'create' ? '建部 · ' : '入会 · ') + r.name,
    applicant: r.nickname + ' · QT-' + String(r.applicant_id).padStart(8,'0') + ' · ' + r.city,
    state: { pending: '待审核', approved: '已通过', rejected: '已退回', cancelled: '已撤回' }[r.status],
    detail: r.details ? [orgTypes[r.details.orgType],r.details.city,r.details.district,r.details.address,r.details.contact,r.details.tableCount + ' 张球台'].filter(Boolean).join(' · ') : '',
  };
}

Page({
  data: {
    largeFont: false,
    fontLabel: '标准',
    me: null,
    records: [], taskQuery:'', taskFilter:'pending', scoreRows:[],
    section: '', requests: [], inbox: [], outbox: [], scoreTasks: [],
    managedClubs: [], selectedClub: null, members: [], taskError: '', todoCount: 0,
    reviews: [],
    editor: null,
    busy: false,
    loading: true,
    loaded: false,
    loadError: '',
    error: '',
  },

  onShow() {
    theme.apply(this);
    this.refresh();
  },

  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },

  toggleFont() {
    theme.toggleFont(this);
  },

  goAuth() {
    wx.navigateTo({ url: '/pages/auth/index' });
  },

  async wechatLogin() {
    const { busy, loading, loadError, me } = this.data;
    if (busy || loading || loadError || me) return;
    if (api.currentPlayerId()) return this.refresh();
    this.setData({ busy: true });
    try {
      const res = await api.wechatLogin();
      if (res && res.needsProfile) {
        wx.navigateTo({ url: '/pages/auth/index' });
        return;
      }
      await this.refresh();
      wx.showToast({ title: '微信登录成功', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  handleReviewTap() {
    const { me } = this.data;
    if (!me || this.data.loading || this.data.loadError) return;
    if (me.needProfileAction) this.goAuth(); else this.privateDetails();
  },

  copyBattleCard() {
    const { me } = this.data;
    if (!me || this.data.loading || this.data.loadError) return;
    if(!me.published)return;
    const text = `【球台网战绩】${me.publicName}｜水平分 ${me.rating}分（${me.level}·${friendlyConf(me.confidence)}）｜赛季分 ${me.seasonQp}｜${me.wins}胜${me.losses}负（胜率${me.winRateText}）｜${me.clubDisplay}`;
    wx.setClipboardData({
      data: text,
      success() {
        wx.showToast({ title: '已复制战绩，去微信群粘贴即可', icon: 'none' });
      },
    });
  },

  onUnload(){
    this.disposed=true;
    this.avatarRequest=null;
  },

  clearAccount() {
    this.pageOwner=this.contactLookup=null;
    this.avatarRequest=null;
    this.tasks=[];this.filtered=[];this.corrections=[];
    clearTimeout(this.searchTimer);
    this.setData({me:null,records:[],hasMoreRecords:false,requests:[],reviews:[],inbox:[],outbox:[],
      editor:null,section:'',managedClubs:[],selectedClub:null,members:[],scoreTasks:[],scoreRows:[],
      taskTotal:0,taskQuery:'',taskFilter:'pending',loadingRequests:false,hasMoreRequests:false,todoCount:0,taskError:'',error:'',loaded:true,loading:false,loadingScores:false,loadingRecords:false,scoreError:''});
  },
  async logout() {
    const modal = await wx.showModal({ title: '退出登录', content: '退出将清除未提交的表单和当前页面，确认退出吗？' });
    if (!modal.confirm) return;
    try { await api('logout', {}); }
    catch(e) { wx.showToast({title:e.message||'退出失败，请重试',icon:'none'});return; }
    this.revision=(this.revision||0)+1;
    this.clearAccount();
    for(const key of ['draw-focus-event','publish-club-id','my-clubs','my-events']) wx.removeStorageSync(key);
    // switchTab keeps drafts and other tabs alive; destroy them on an account boundary.
    if(wx.reLaunch)return wx.reLaunch({url:'/pages/profile/index'});
    await this.refresh();
  },

  myEvents(){wx.setStorageSync('my-events',true);wx.switchTab({url:'/pages/events/index'});},
  privateDetails(){
    const me=this.data.me;
    wx.showModal({title:'我的登记资料',content:[me.number,me.real_name,me.masked,me.gender==='F'?'女':'男',me.reviewActionText,
      '如需修改，请在「'+(me.isPlatformAdmin?'平台管理与审核':'反馈与申诉进度')+'」申请更正登记资料。'].filter(Boolean).join('\n'),showCancel:false});
  },
  myClubs(){
    wx.setStorageSync('my-clubs',true);
    wx.switchTab({url:'/pages/clubs/index'});
  },

  beginAvatar(){
    this.avatarChoice=api.accountGuard(this.data.me?.id);
  },
  async avatar(e){
    const id=this.data.me?.id;
    const owner=this.avatarChoice || api.accountGuard(e.currentTarget?.dataset?.owner ?? id);
    this.avatarChoice=null;
    if(this.disposed || !e.detail.avatarUrl || !owner() || api.currentPlayerId()!==id)return;
    const current=this.avatarRequest={};
    const active=()=>current===this.avatarRequest && owner() && this.data.me?.id===id;
    try{
      const url=await media.upload(e.detail.avatarUrl);
      if(!active())return;
      await api('community/avatar',{url});
      if(active())await this.refresh();
    }catch(err){
      if(active())wx.showToast({title:err.message||'未能上传头像',icon:'none'});
    }finally{if(current===this.avatarRequest)this.avatarRequest=null;}
  },

  async changeRegion(e){
    try{
      const region=e.detail.value;
      if(this.data.me.district && this.data.me.played && !(await wx.showModal({title:'确认修改常住地区',content:region.join(' ')+'，修改后 90 天内不能再次更改。'})).confirm)return;
      await api('community/region',{region});await this.refresh();wx.showToast({title:'地区已保存'});
    }catch(err){wx.showModal({title:'未修改地区',content:err.message,showCancel:false});}
  },

  openProfileEditor(){
    this.openTask({title:'修改球场昵称',path:'profile',summary:['公开展示需单独授权，请勿填写手机号或真实姓名。',
        '疑似冒充客服办理退款的昵称需人工审核。请在隐私中心查看结果，通过后回到这里重新提交原昵称。'],
      fields:[field('nickname','球场昵称','text',this.data.me.nickname)]});
  },
  copyNumber(){wx.setClipboardData({data:this.data.me.number});},
  taskSearch(e){
    this.setData({taskQuery:e.detail.value},()=>this.filterTasks(true));
  },
  taskToggle(e){
    this.setData({taskFilter:e.currentTarget.dataset.key},()=>this.filterTasks());
  },
  filterTasks(debounce=false){
    clearTimeout(this.searchTimer);
    this.scoreRevision=(this.scoreRevision||0)+1;
    const {taskFilter,taskQuery}=this.data;
    if(taskFilter==='done'){
      this.corrections=[];
      this.setData({scoreRows:[],taskTotal:0,scoreError:'',loadingScores:true});
      if(debounce)this.searchTimer=setTimeout(()=>this.loadCorrections(1),250);
      else return this.loadCorrections(1);
      return;
    }
    const q=taskQuery.trim().toLowerCase();
    this.filtered=(this.tasks||[]).filter(m=>
      (taskFilter==='pending' || m.status===taskFilter || (taskFilter==='reported' && m.status==='disputed')) &&
      [m.a_name,m.b_name,m.event_title,m.clubName,String(m.id)].join(' ').toLowerCase().includes(q));
    this.setData({scoreRows:this.filtered.slice(0,40),taskTotal:this.filtered.length,loadingScores:false,scoreError:''});
  },
  async loadCorrections(page){
    const {revision,scoreRevision}=this;
    const current=()=>revision===this.revision && scoreRevision===this.scoreRevision;
    this.setData({loadingScores:true,scoreError:''});
    try{
      const {items,more}=await api('matches?view=corrections&page='+page+'&q='+encodeURIComponent(this.data.taskQuery.trim()));
      if(!current())return;
      const rows=items.map(m=>taskRow(m,this.data.me));
      this.corrections=page===1?rows:this.corrections.concat(rows);
      this.scorePage=page;
      this.setData({scoreRows:this.corrections,taskTotal:this.corrections.length+Number(more)});
    }catch(err){
      if(current())this.setData({scoreError:err.message||'未能加载，请重试'});
    }finally{
      if(current())this.setData({loadingScores:false});
    }
  },
  moreTasks(){
    if(this.data.loadingScores)return;
    if(this.data.taskFilter==='done')return this.loadCorrections(this.corrections.length?this.scorePage+1:1);
    const n=this.data.scoreRows.length;
    this.setData({scoreRows:this.filtered.slice(0,n+40)});
  },

  toggleSection(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ section: this.data.section === key ? '' : key });
  },

  openTask(editor) {
    this.setData({ editor, error: '' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  onHide() { this.contactLookup = null; },
  canReviewPlayers(){
    return !this.data.loading && !this.data.loadError && this.data.me?.isPlatformAdmin && this.pageOwner?.();
  },
  async checkContact(e) {
    const {me, section, inbox} = this.data;
    if (!this.canReviewPlayers() || section !== 'review' || this.contactLookup) return;
    const item = inbox.find(r => r.id === Number(e.currentTarget.dataset.id));
    if (!item?.canReview || item.kind !== 'create' || item.status !== 'pending' || item.canContact !== true) return;
    const lookup = this.contactLookup = {};
    const revision = this.revision;
    const active = () => this.canReviewPlayers() && this.contactLookup === lookup && revision === this.revision && this.data.section === 'review' && this.data.me?.id === me.id;
    try {
      const {real_name, phone} = await api('club-requests/'+item.id+'/contact', {});
      if (active()) wx.showModal({title:'核实申请人',content:item.title+'\n'+real_name+' · '+phone+'\n仅供本次入驻审核，请勿转发。',showCancel:false});
    } catch (err) {
      if (active()) wx.showModal({title:'无法核实申请人',content:err.message,showCancel:false});
    } finally {
      if (this.contactLookup === lookup) this.contactLookup = null;
    }
  },

  decideRequest(e) {
    const { id, action } = e.currentTarget.dataset;
    const item = this.data.requests.find(r => r.id === Number(id));
    if (!item || (action==='cancel' ? !item.mine : !item.canReview)) return;
    if (action!=='cancel' && item.kind==='create' && !this.canReviewPlayers()) return;
    this.openTask({
      title: { approve: '确认通过', reject: '退回申请', cancel: '撤回申请' }[action],
      path: 'club-requests/' + id + '/' + action,
      summary: [item.title, item.applicant, item.detail].filter(Boolean),
      fields: action === 'reject' ? [field('reason', '退回原因')] : [],
    });
  },

  editScore(e) {
    const m = (this.data.taskFilter==='done'?this.corrections:this.tasks||[]).find(x => x.id === Number(e.currentTarget.dataset.id));
    if (!m) return;
    this.openTask(scoreEditor(m,e.currentTarget.dataset.action));
  },

  changeScore(e) {
    const { game, side } = e.currentTarget.dataset;
    this.setData({ ['editor.games[' + game + '].scores[' + side + ']']: e.detail.value, error: '' });
  },

  openFlagEditor() {
    if(!this.canReviewPlayers())return;
    this.openTask({
      title:'查询球员',path:'reviews/search',candidates:[],
      summary:['仅显示已登记、可发起复核的球员。遇到同名请核对完整 QT 编号。'],
      fields:[field('query','完整 QT 编号或昵称')],
    });
  },

  chooseReviewPlayer(e) {
    if(this.data.busy || !this.canReviewPlayers() || !this.data.editor?.candidates)return;
    const player=this.data.editor.candidates[e.currentTarget.dataset.index];
    this.openTask({
      title:'确认发起复核',path:'reviews/flag',number:player.number,
      summary:[player.nickname+' · '+player.number,player.city+' · '+player.duties,
        player.has_played?'已有正式计分，起点分不能更改。':'尚无正式计分。',
        '复核期间暂停新报名、建部和管理权限，保留原报名。原因将通知本人。'],
      fields:[field('reason','复核原因')],
    });
  },

  openReviewEditor(e) {
    if(!this.canReviewPlayers())return;
    const { id, action } = e.currentTarget.dataset;
    const app = this.data.reviews.find(r => String(r.id) === String(id));
    if (!app) return;
    const isApprove = action === 'approve';
    this.setData({
      error: '',
      editor: {
        title: isApprove ? '审核通过' : '退回修改',
        path: 'reviews/' + id + '/' + action,
        summary: [app.real_name+' · '+app.nickname+' · '+app.number,app.duties,app.review_reason,
          app.has_played?'已有正式计分，起点分不能更改。':'自评起步分 '+app.initial_rating+' 分'].filter(Boolean),
        fields: isApprove
          ? (app.has_played?[]:[{ ...field('override_rating', '校准起点分（可选）', 'number', ''), optional: true, placeholder: '留空则按自评分' }])
          : [field('reason', '退回原因')],
      },
    });
  },

  cancelEditor() {
    this.setData({ editor: null, error: '' });
  },

  change(e) {
    if(this.data.editor.path==='reviews/search')this.setData({'editor.candidates':[]});
    this.setData({ ['editor.fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, error: '' });
  },

  pickExit(e) {
    const index=e.currentTarget.dataset.index;
    const option=this.data.editor.fields[index].options[e.detail.value];
    this.setData({['editor.fields['+index+'].value']:option.id,['editor.fields['+index+'].display']:option.nickname,
      ['editor.fields['+index+'].optionIndex']:Number(e.detail.value),error:''});
  },

  async submitEditor() {
    if (this.data.busy || this.data.loading || this.data.loadError || !this.data.editor) return;
    if(this.pageOwner && !this.pageOwner())return this.clearAccount();
    const { path, fields } = this.data.editor;
    if(path.startsWith('reviews/')&&!this.canReviewPlayers())return;
    const data = {};
    for (const f of fields) {
      const val = String(f.value === undefined || f.value === null ? '' : f.value).trim();
      if (!val && !f.optional) return this.setData({ error: '请填写' + f.label });
      if (val) data[f.key] = val;
    }
    this.setData({ busy: true, error: '' });
    try {
      if (this.data.editor.games) data.games = readScores(this.data.editor.games);
      if (this.data.editor.action==='manual-exit') readExit(data);
      if(this.data.editor.expected!=null)data.expected=this.data.editor.expected;
      if(path==='reviews/flag')data.number=this.data.editor.number;
      const result=await api(path, data);
      if(path==='reviews/search') {
        if(this.data.editor?.path!==path || this.data.editor.fields[0].value.trim()!==data.query)return;
        this.setData({'editor.candidates':result,error:result.length?'':'无匹配的可复核球员，请核对编号和登记状态'});
        return;
      }
      this.setData({ editor: null });
      await this.refresh();
      wx.showToast({ title: result.message||'已保存', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async moreRequests(){
    if(this.data.loadingRequests||this.data.loading||!this.data.hasMoreRequests)return;
    const revision=this.revision,page=this.requestPage+1;
    this.setData({loadingRequests:true});
    try{
      const {items,more}=await api('club-requests?view=history&page='+page);
      if(revision!==this.revision)return;
      const next=items.map(requestRow);
      this.requestPage=page;
      this.setData({outbox:this.data.outbox.concat(next),hasMoreRequests:more});
    }catch(err){
      if(revision===this.revision)wx.showToast({title:err.message||'申请未加载，请重试',icon:'none'});
    }finally{
      if(revision===this.revision)this.setData({loadingRequests:false});
    }
  },
  async moreRecords(){
    if(this.data.loadingRecords||this.data.loading||!this.data.hasMoreRecords)return;
    const revision=this.revision,page=this.recordPage+1;
    this.setData({loadingRecords:true});
    try{
      const {items,more}=await api('matches?view=records&page='+page);
      if(revision!==this.revision)return;
      const records=this.data.records.concat(items.map(m=>decorateMatch(m,this.data.me)));
      this.recordPage=page;
      this.setData({records,hasMoreRecords:more});
    }catch(err){
      if(revision===this.revision)wx.showToast({title:err.message||'战绩未加载，请重试',icon:'none'});
    }finally{
      if(revision===this.revision)this.setData({loadingRecords:false});
    }
  },
  async refresh() {
    clearTimeout(this.searchTimer);
    const revision = (this.revision = (this.revision || 0) + 1);
    if(this.pageOwner && !this.pageOwner())this.clearAccount();
    this.setData({ loading: true, loadError: '' });
    try {
      const meRaw = await api('me');
      if (revision !== this.revision) return;
      if (!meRaw) {
        this.clearAccount();
        return;
      }
      if(this.data.me && (this.data.me.id!==meRaw.id || (this.data.me.isPlatformAdmin && !meRaw.isPlatformAdmin))){
        this.clearAccount();
        this.setData({loading:true});
      }
      const owner=api.accountGuard(meRaw.id);

      const [cardRes, matchesRes, reviewsRes, requestsRes, clubsRes] = await Promise.allSettled([
        meRaw.cardSummary || api('me/card'),
        api('matches?view=profile&page=1'),
        meRaw.isPlatformAdmin ? api('reviews') : Promise.resolve([]),
        api('club-requests?view=profile&page=1'),
        meRaw.isPlatformAdmin || (meRaw.managedClubIds || []).length ? api('clubs?view=management') : Promise.resolve([]),
      ]);
      if (revision !== this.revision) return;
      if(!owner())return this.clearAccount();
      this.pageOwner=owner;

      if(cardRes.status==='rejected'||!cardRes.value) throw Error('战绩未加载成功，请刷新后再查看或分享');
      const card=cardRes.value;
      const feed=matchesRes.value;
      const hasFeed=Array.isArray(feed?.pending)&&Array.isArray(feed?.items);
      const reviews = reviewsRes.status === 'fulfilled' && reviewsRes.value ? reviewsRes.value : [];

      const played = card.played || 0;
      const wins = card.wins || 0;
      const losses = Math.max(0, played - wins);
      const winRateText = played ? (card.winRate || 0) + '%' : '—';

      const statusMap = {
        approved: { short: '已登记', cls: 'green', actionText: '已登记，可报名', needAction: false },
        pending: { short: '复核中', cls: 'blue', actionText: reviewLabels.pending, needAction: false },
        rejected: { short: '需修改', cls: 'red', actionText: '资料被退回 · 去修改 ›', needAction: true },
        incomplete: { short: '待完善', cls: 'amber', actionText: '去补填实名与手机号 ›', needAction: true },
      };
      const st = meRaw.privacyReady===false && meRaw.review_status==='approved'
        ? { short:'待授权', cls:'amber', actionText:'已登记，需先完成隐私或监护人授权', needAction:false }
        : statusMap[meRaw.review_status] || statusMap.incomplete;
      const avatarChar = String(meRaw.nickname || '球').trim().slice(0, 1);

      const me = {
        ...meRaw,
        publicName:card.nickname||'球友',avatarChar,joinedDate:meRaw.created_at?new Date(new Date(meRaw.created_at).getTime()+28800000).toISOString().slice(0,10):'',
        days:Math.max(1,Math.floor((Date.now()-new Date(meRaw.created_at).getTime())/86400000)+1),
        progress:meRaw.nextLevel?Math.max(0,Math.round(100*(1-meRaw.pointsToNext/(meRaw.rating<1000?600:300)))):100,
        rankHint:!meRaw.published?'个人排名未公开':card.inactive?'再打一场正式赛恢复上榜':played<5?'再打 '+(5-played)+' 场正式赛上榜':'已满足上榜条件',
        region:meRaw.district?[meRaw.province,meRaw.city,meRaw.district]:[],
        masked:meRaw.phone?meRaw.phone.slice(0,3)+'****'+meRaw.phone.slice(-4):'',
        clubDisplay: meRaw.club_name || '暂未绑定主战俱乐部',
        wins,
        losses,
        winRateText,
        reviewShort: st.short,
        reviewTagClass: st.cls,
        reviewActionText: st.actionText,
        needProfileAction: st.needAction,
      };

      const managedClubs = (clubsRes.value || []).filter(c => me.isPlatformAdmin || (me.clubAdminIds || []).includes(c.id)).map(c=>({id:c.id,name:c.name}));
      me.canScore = Boolean(me.isPlatformAdmin || me.hasCityGrant || (me.managedClubIds||[]).length);
      const pending=requestsRes.value?.pending||[];
      const history=requestsRes.value?.items||[];
      const requests=pending.concat(history).map(requestRow);
      this.requestPage=1;
      const inbox = requests.filter(r => r.canReview);
      const outbox = requests.filter(r => r.mine);
      this.tasks=hasFeed?feed.pending.map(m=>taskRow(m,me)):[];
      me.canScore=me.canScore||this.tasks.length>0;
      const taskError = !hasFeed || [requestsRes,clubsRes,reviewsRes].some(r => r.status === 'rejected') ? '部分数据加载失败，请下拉刷新' : '';
      const records=hasFeed?feed.items.map(m=>decorateMatch(m,me)):[];
      this.recordPage=1;
      this.setData({me,records,hasMoreRecords:hasFeed&&feed.more,loadingRecords:false,reviews,loaded:true,requests,inbox,outbox,managedClubs,
        hasMoreRequests:Boolean(requestsRes.value?.more),loadingRequests:false,
        todoCount:this.tasks.length,taskError,recordsFailed:!hasFeed},()=>this.filterTasks());
    } catch (err) {
      if (revision === this.revision) {
        if(this.data.me?.isPlatformAdmin)this.clearAccount();
        this.setData({ loadError: err.message });
      }
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
});
