const api = require('../../api');
const media = require('../../media');
const theme = require('../../theme');
const { labels, orgTypes, scoreEditor, readScores, reviewLabels, friendlyConf, decorateMatch, field } = require('../../utils');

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
    if (this.data.busy) return;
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
    const text = `【球台战绩】${me.publicName}｜水平分 ${me.rating}分（${me.level}·${friendlyConf(me.confidence)}）｜赛季分 ${me.seasonQp}｜${me.wins}胜${me.losses}负（胜率${me.winRateText}）｜${me.clubDisplay}`;
    wx.setClipboardData({
      data: text,
      success() {
        wx.showToast({ title: '已复制战绩，去微信群粘贴即可', icon: 'none' });
      },
    });
  },

  clearAccount() {
    this.tasks=[];this.filtered=[];this.records=[];
    this.setData({me:null,records:[],hasMoreRecords:false,requests:[],reviews:[],inbox:[],outbox:[],
      editor:null,section:'',managedClubs:[],selectedClub:null,members:[],scoreTasks:[],scoreRows:[],
      taskTotal:0,taskQuery:'',taskFilter:'pending',todoCount:0,taskError:'',error:'',loaded:true});
  },
  async logout() {
    const modal = await wx.showModal({ title: '退出登录', content: '确认退出当前账号吗？' });
    if (!modal.confirm) return;
    try { await api('logout', {}); }
    catch(e) { wx.showToast({title:e.message||'退出失败，请重试',icon:'none'});return; }
    this.clearAccount();
    await this.refresh();
    wx.showToast({ title: '已退出', icon: 'none' });
  },

  myEvents(){wx.setStorageSync('my-events',true);wx.switchTab({url:'/pages/events/index'});},
  privateDetails(){
    const me=this.data.me;
    wx.showModal({title:'我的登记资料',content:[me.real_name,me.phone,me.reviewActionText,'如需修改，请在反馈与申诉中申请更正。'].filter(Boolean).join('\n'),showCancel:false});
  },
  myClubs(){
    wx.setStorageSync('my-clubs',true);
    wx.switchTab({url:'/pages/clubs/index'});
  },

  async avatar(e){
    if(!e.detail.avatarUrl)return;
    try{const url=await media.upload(e.detail.avatarUrl);await api('community/avatar',{url});await this.refresh();}
    catch(err){wx.showToast({title:err.message||'未能上传头像',icon:'none'});}
  },

  async changeRegion(e){
    try{
      const region=e.detail.value;
      if(this.data.me.district && this.data.me.played && !(await wx.showModal({title:'确认修改常住地区',content:region.join(' ')+'，修改后 90 天内不能再次更改。'})).confirm)return;
      await api('community/region',{region});await this.refresh();wx.showToast({title:'地区已保存'});
    }catch(err){wx.showModal({title:'未修改地区',content:err.message,showCancel:false});}
  },

  openProfileEditor(){
    this.openTask({title:'修改公开昵称',path:'profile',summary:['公开名单与排行使用昵称，请勿填写手机号或真实姓名。'],
      fields:[field('nickname','球场昵称','text',this.data.me.nickname)]});
  },
  copyNumber(){wx.setClipboardData({data:this.data.me.number});},
  taskSearch(e){this.setData({taskQuery:e.detail.value},()=>this.filterTasks());},
  taskToggle(e){this.setData({taskFilter:e.currentTarget.dataset.key},()=>this.filterTasks());},
  filterTasks(){
    const {taskFilter,taskQuery}=this.data;
    const q=taskQuery.trim().toLowerCase();
    const matches=(this.tasks||[]).filter(m=>(taskFilter==='done')===(m.status==='confirmed')&&
      [m.a_name,m.b_name,m.event_title,m.clubName,String(m.id)].join(' ').toLowerCase().includes(q));
    this.setData({scoreRows:matches.slice(0,40),taskTotal:matches.length});
    this.filtered=matches;
  },
  moreTasks(){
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

  decideRequest(e) {
    const { id, action } = e.currentTarget.dataset;
    const item = this.data.requests.find(r => r.id === Number(id));
    if (!item) return;
    this.openTask({
      title: { approve: '确认通过', reject: '退回申请', cancel: '撤回申请' }[action],
      path: 'club-requests/' + id + '/' + action,
      summary: [item.title, item.applicant, item.detail].filter(Boolean),
      fields: action === 'reject' ? [field('reason', '退回原因')] : [],
    });
  },

  editScore(e) {
    const m = (this.tasks||[]).find(x => x.id === Number(e.currentTarget.dataset.id));
    if (!m) return;
    this.openTask(scoreEditor(m,e.currentTarget.dataset.action));
  },

  changeScore(e) {
    const { game, side } = e.currentTarget.dataset;
    this.setData({ ['editor.games[' + game + '].scores[' + side + ']']: e.detail.value, error: '' });
  },

  openFlagEditor() {
    this.setData({
      error: '',
      editor: {
        title: '发起复核',
        path: 'reviews/flag',
        summary: ['仅用于异常球友。复核期间暂停新报名和建部，已报名的比赛保留。'],
        fields: [field('nickname', '球场昵称'), field('phone', '登记手机号', 'number')],
      },
    });
  },

  openReviewEditor(e) {
    const { id, action } = e.currentTarget.dataset;
    const app = this.data.reviews.find(r => String(r.id) === String(id));
    if (!app) return;
    const isApprove = action === 'approve';
    this.setData({
      error: '',
      editor: {
        title: isApprove ? '审核通过' : '退回修改',
        path: 'reviews/' + id + '/' + action,
        summary: [app.real_name + ' · ' + app.nickname, '自评起步分 ' + app.initial_rating + ' 分'],
        fields: isApprove
          ? [{ ...field('override_rating', '校准起点分（可选）', 'number', ''), optional: true, placeholder: '留空则按自评分' }]
          : [field('reason', '退回原因')],
      },
    });
  },

  cancelEditor() {
    this.setData({ editor: null, error: '' });
  },

  change(e) {
    this.setData({ ['editor.fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, error: '' });
  },

  async submitEditor() {
    if (this.data.busy || !this.data.editor) return;
    const { path, fields } = this.data.editor;
    const data = {};
    for (const f of fields) {
      const val = String(f.value === undefined || f.value === null ? '' : f.value).trim();
      if (!val && !f.optional) return this.setData({ error: '请填写' + f.label });
      if (val) data[f.key] = val;
    }
    this.setData({ busy: true, error: '' });
    try {
      if (this.data.editor.games) data.games = readScores(this.data.editor.games);
      if(this.data.editor.expected!=null)data.expected=this.data.editor.expected;
      const result=await api(path, data);
      this.setData({ editor: null });
      await this.refresh();
      wx.showToast({ title: result.message||'已保存', icon: 'none' });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  moreRecords(){const n=this.data.records.length+15;this.setData({records:this.records.slice(0,n),hasMoreRecords:n<this.records.length});},
  async refresh() {
    const revision = (this.revision = (this.revision || 0) + 1);
    this.setData({ loading: true, loadError: '' });
    try {
      const meRaw = await api('me');
      if (revision !== this.revision) return;
      if (!meRaw) {
        this.clearAccount();
        return;
      }
      if(this.data.me && this.data.me.id!==meRaw.id)this.clearAccount();

      const [cardRes, matchesRes, reviewsRes, requestsRes, clubsRes] = await Promise.allSettled([
        api('me/card'),
        api('matches'),
        meRaw.isPlatformAdmin ? api('reviews') : Promise.resolve([]),
        api('club-requests'),
        meRaw.isPlatformAdmin || (meRaw.managedClubIds || []).length ? api('clubs') : Promise.resolve([]),
      ]);
      if (revision !== this.revision) return;

      if(cardRes.status==='rejected'||!cardRes.value) throw Error('战绩未加载成功，请刷新后再查看或分享');
      const card=cardRes.value;
      const matches = matchesRes.status === 'fulfilled' && matchesRes.value ? matchesRes.value : [];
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
      const st = statusMap[meRaw.review_status] || statusMap.incomplete;
      const avatarChar = String(meRaw.nickname || '球').trim().slice(0, 1);

      const me = {
        ...meRaw,
        publicName:card.nickname||meRaw.nickname,avatarChar,joinedDate:meRaw.created_at?new Date(new Date(meRaw.created_at).getTime()+28800000).toISOString().slice(0,10):'',
        days:Math.max(1,Math.floor((Date.now()-new Date(meRaw.created_at).getTime())/86400000)+1),
        progress:meRaw.nextLevel?Math.max(0,Math.round(100*(1-meRaw.pointsToNext/(meRaw.rating<1000?600:300)))):100,
        rankHint:card.inactive?'再打一场正式赛恢复上榜':played<5?'再打 '+(5-played)+' 场正式赛上榜':'已满足上榜条件',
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
      me.canScore = Boolean(me.isPlatformAdmin || (me.managedClubIds||[]).length);
      const requests = (requestsRes.value || []).map(r => ({
        ...r,
        title: (r.kind === 'create' ? '建部 · ' : '入会 · ') + r.name,
        applicant: r.nickname + ' · QT-' + String(r.applicant_id).padStart(8,'0') + ' · ' + r.city,
        state: { pending: '待审核', approved: '已通过', rejected: '已退回', cancelled: '已撤回' }[r.status],
        detail: r.details ? [orgTypes[r.details.orgType],r.details.city,r.details.district,r.details.address,r.details.contact,r.details.tableCount + ' 张球台'].filter(Boolean).join(' · ') : '',
      }));
      const inbox = requests.filter(r => r.canReview);
      const outbox = requests.filter(r => r.mine);
      const decorated = matches.map(m => decorateMatch(m, me));
      const scoreTasks = decorated.filter(m => m.actions.length)
         .map(m => ({ ...m,clubName:((clubsRes.value||[]).find(c=>c.id===m.event_club_id)||{}).name||'',
          buttons:m.actions.map(key=>({key,label:labels[key]})) }))
        .sort((a,b) => Number(a.status === 'confirmed') - Number(b.status === 'confirmed'));
      this.tasks=scoreTasks;me.canScore=me.canScore||scoreTasks.length>0;
      const todoCount = scoreTasks.filter(m => m.status !== 'confirmed').length;
      const taskError = [requestsRes,clubsRes,matchesRes,reviewsRes].some(r => r.status === 'rejected') ? '部分数据加载失败，请下拉刷新' : '';
      const records = decorated
        .filter(m => m.mine && m.status === 'confirmed')
        .sort((a,b)=>Number(b.canAppeal)-Number(a.canAppeal));
      this.records=records;

      this.setData({ me, records:records.slice(0,15),hasMoreRecords:records.length>15,reviews,loaded:true,requests,inbox,outbox,managedClubs,
        todoCount,taskError },()=>this.filterTasks());
    } catch (err) {
      if (revision === this.revision) this.setData({ loadError: err.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
});
