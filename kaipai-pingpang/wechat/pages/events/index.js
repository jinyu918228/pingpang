const api = require('../../api');
const theme = require('../../theme');
const media = require('../../media');
const { eventPromotion } = require('../../config');
const {
  scoreEditor, readScores, readExit, labels,
  friendlyTierMap,
  friendlyDivShort,
  decorateMatch,
  field,
  select,
  schedule,
  instant,
  stamp,
} = require('../../utils');

const choice = (key,label,items,selected) => {
  const options = items.map(([id,nickname])=>({id,nickname}));
  const opt = options.find(x=>x.id===selected) || options[0];
  return {...select(key,label,options),value:opt.id,display:opt.nickname};
};
const duration = (key,label,hours,selected) => choice(key,label,hours.map(n=>[n,n+' 小时']),selected);
const feeField = value => field('fee_yuan', '赛务费（0 至 2000 元，免费填 0）', 'number', value);
const playerOption = p => p.alias ? p : {...p,nickname:p.nickname+' · QT-'+String(p.id).padStart(8,'0')};
const bib = (eventId,id)=>eventId+'-'+String(id).padStart(3,'0');
const withBib = (m, me) => decorateMatch({...m,aBib:m.a_alias?'':bib(m.event_id,m.a),bBib:m.b_alias?'':bib(m.event_id,m.b)},me);
const matchPage = 30;
const paymentText = {paid:'已收款',refunded:'已退费',unpaid:'待收款'};
const roles=[['publisher','发布人'],['lead','当班负责人'],['backup','替班人'],['desk','前台核对']];
const wxCall = (fn,args) => new Promise((resolve,reject)=>fn({...args,success:resolve,fail:reject}));
function publishWarning(fields, changed, value) {
  const selected = key => {
    const field = fields.find(f => f.key === key);
    return field.options.find(o => o.id === (changed === key ? value : field.value));
  };
  const host = selected('club_id'), tier = selected('tier');
  if (!host || !tier) return '';
  if (host.starLevel < tier.minStar) return '当前主办馆为 ' + host.starLevel + ' 星，请选择符合星级的比赛规格。';
  if (tier.minStar >= 3 && !host.verified) return '本规格须由已通过官方认证的主办馆发布。';
  return '';
}

const edits = {
  close:['close','提前截止报名'], 'start-now':['start-now','确认提前开赛'], absent:['absent','确认缺席并移出名单'],
  change:['change','变更赛事安排'], reopen:['reopen','重开报名'], 'cancel-event':['cancel','取消赛事'],
  finish:['finish','结束赛事'], reconfirm:['confirm','确认继续参赛'], decline:['leave','无责退出'],
};
const teamOptions = [
  field('team_min','每队最低人数（3 至 100）','number','3'),
  field('team_limit','每馆队数上限','number','2'),
  duration('team_fill_hours','正式队伍缺人后保留名额',[2,6,12,24],6),
  choice('team_offer_minutes','领队候补确认期限',[[30,'30 分钟'],[60,'1 小时'],[120,'2 小时'],[360,'6 小时']],120),
  {...field('team_rating_cap','团队总分上限（选填）','number'),optional:true},
];

Page({
  data: {
    eventPromotion,
    largeFont: false,
    seasonName: '',
    me: null,
    filters: [
      { key: 'all', label: '全部' },
      { key: 'joined', label: '已报名' },
      { key: 'weekly', label: '交流 / 周赛' },
      { key: 'monthly', label: '月赛 / 市赛' },
      { key: 'regional', label: '省赛 / 总决赛' },
      { key: 'team', label: '团体赛' },
    ],
    filter: 'all',
    search: '',
    events: [],
    visibleEvents: [],
    history: [],
    historyLoaded: false,
    historyMore: false,
    historyError: '',
    matchRows: [],
    matchLoading: false,
    matchError: '',
    matchMore: false,
    labels,
    expandedEvent: null,
    detailId: null,
    managerCount: 0,
    posters: {},
    showHistory: false,
    editor: null,
    busy: false,
    loading: true,
    loaded: false,
    loadError: '',
    error: '',
    fieldError: null,
    waiverAgreed: false,
  },

  onShareAppMessage({ target } = {}) {
    const id = target?.dataset?.id;
    const imageUrl = '/assets/share.png';
    const event = [...this.data.events,...this.data.history].find(ev => ev.id === Number(id));
    return event ? { imageUrl, title: event.title + ' · ' + (event.live ? '随到随打' : event.city || '球台网'), path: '/pages/events/index?event=' + event.id }
      : { imageUrl, title: '球台网 · 赛事', path: '/pages/events/index' };
  },

  onLoad(options = {}) {
    const id=Number(options.event);
    if (Number.isSafeInteger(id) && id>0) {
      this.invitedId=id;
      this.freshInvite=true;
      this.setData({expandedEvent:id});
    }
    this.onKeyboardHeight = ({ height }) => {
      this.keyboardHeight = height;
      if (!height && this.errorScroll) this.scrollToFormError();
    };
    wx.onKeyboardHeightChange && wx.onKeyboardHeightChange(this.onKeyboardHeight);
  },

  onShow() {
    theme.apply(this);
    this.current(this.owner);
    // An explicit invitation wins once. Later tab changes use their own navigation state.
    if (this.freshInvite) {
      this.freshInvite=false;
      for (const key of ['my-events','draw-focus-event','publish-club-id']) wx.removeStorageSync(key);
    }
    if (wx.getStorageSync('my-events')) {
      wx.removeStorageSync('my-events');
      this.invitedId=null;
      this.openPairings(null);
      this.cancel();
      this.setData({filter:'joined',search:'',showHistory:true,expandedEvent:null});
    }
    const focus = wx.getStorageSync('draw-focus-event');
    if (focus) {
      wx.removeStorageSync('draw-focus-event');
      this.focused=null;
      this.invitedId = Number(focus);
      this.openPairings(null);
      this.cancel();
      this.setData({filter:'all',search:'',showHistory:false,expandedEvent:this.invitedId});
    }
    const publishClubId=Number(wx.getStorageSync('publish-club-id'));
    if (publishClubId) {
      wx.removeStorageSync('publish-club-id');
      this.cancel();
    }
    this.visibleRefresh=this.refresh();
    const revision=this.revision;
    this.visibleRefresh.then(()=>{
      if (publishClubId && revision===this.revision && this.canSubmit(this.owner)) this.act({currentTarget:{dataset:{action:'publish',clubId:publishClubId}}});
    });
    clearInterval(this.poll);
    this.poll = setInterval(() => this.pollCurrent(), 15000);
  },

  pollCurrent() {
    const {busy,editor,loading,matchLoading,detailId,events,expandedEvent}=this.data;
    if (busy || editor || loading || matchLoading || detailId) return;
    if (events.some(ev => ev.live || ev.draw_phase==='playing' || ev.pending || ev.confirm_until || ev.waitingMine ||
        (ev.id===expandedEvent && ev.started) || (ev.joined && Date.parse(ev.starts_at)-Date.now()<3600000))) {
      return this.refresh({poll:true});
    }
  },

  onHide() {
    clearInterval(this.poll);
    // Consent may change on another tab. Keep drafts, but reload the roster
    // and pairings before displaying names again.
    this.revision=(this.revision||0)+1;
    this.matchRevision=(this.matchRevision||0)+1;
    this.openMatches=[];
    this.currentRaw=null;
    this.allHistory=[];
    this.loadingPosters=null;
    this.setData({loaded:false,events:[],visibleEvents:[],history:[],posters:{},featured:null,detailId:null,roster:[],
      accounts:[],receipts:[],assignments:[],waitlist:[],matchRows:[],matchLoading:false,matchMore:false});
  },

  onUnload() {
    clearInterval(this.poll);
    this.owner=null;
    this.revision=(this.revision||0)+1;
    this.matchRevision=(this.matchRevision||0)+1;
    wx.offKeyboardHeightChange && wx.offKeyboardHeightChange(this.onKeyboardHeight);
  },

  // 同一账号刷新时沿用标记。经历退出再登录，即使账号相同也不能接收之前的回调。
  resetAccount() {
    if(this.owner?.id){
      this.invitedId=null;
      this.focused=null;
      this.openPairings(null);
    }
    this.owner=null;
    this.cancel();
    this.currentRaw=null;
    this.allHistory=[];
    this.loadingPosters=null;
    this.setData({me:null,busy:false,events:[],visibleEvents:[],posters:{},history:[],historyLoaded:false,historyMore:false,
      featured:null,managerCount:0,managedEventId:0,managedTitle:'',detailId:null,roster:[],accounts:[],
      receipts:[],waitlist:[],assignments:[],internal:false,rosterManager:false});
  },

  current(owner) {
    if(!owner||owner!==this.owner)return false;
    if((owner.session&&!owner.session()) || owner.id!==(this.data.me?.id||null)||(api.currentPlayerId&&owner.id!==api.currentPlayerId())){
      this.resetAccount();
      return false;
    }
    return true;
  },

  canSubmit(owner) {
    return this.current(owner)&&owner.id&&!this.data.loading&&!this.data.loadError;
  },

  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },

  goProfile() {
    wx.switchTab({ url: '/pages/profile/index' });
  },

  goAuth() {
    if (this.invitedId) wx.setStorageSync('draw-focus-event',this.invitedId);
    wx.navigateTo({ url: '/pages/auth/index' });
  },

  switchFilter(e) {
    const filter = e.currentTarget.dataset.filter;
    this.setData({filter});
    return this.filterLists();
  },

  searchEvents(e) {
    this.setData({search:e.detail.value});
    return this.filterLists();
  },

  filterLists(){
    this.applyFilter();
    if(this.data.showHistory)return this.refresh({historyOnly:true});
  },

  applyFilter(keepHistory=false) {
    const { filter, events, search } = this.data;
    const query = search.trim().toLowerCase();
    const includes = ev => {
      if (query && ![ev.title, ev.club_name, ev.city, ev.venue].some(s => s && s.toLowerCase().includes(query))) return false;
      if (filter === 'all') return true;
      if (filter === 'joined') return ev.joined || ev.waitingMine;
      if (filter === 'weekly') return ev.tier === 'T1' || ev.tier === 'T0';
      if (filter === 'monthly') return ev.tier === 'T2' || ev.tier === 'T3';
      if (filter === 'regional') return ev.tier === 'T4' || ev.tier === 'T5';
      if (filter === 'team') return ev.format === 'team';
      return true;
    };
    const visibleEvents=events.filter(includes);
    const patch={visibleEvents};
    if (!keepHistory) {
      const history=this.data.showHistory ? (this.allHistory || []).filter(includes) : [];
      patch.history=history;
    }
    const owner=this.owner, revision=this.revision;
    this.setData(patch,()=>{
      if (owner!==this.owner || revision!==this.revision) return;
      this.loadPosters(visibleEvents);
      this.loadPosters(patch.history || this.data.history);
    });
  },

  async loadPosters(events) {
    const owner=this.owner, revision=this.revision;
    if (!this.loadingPosters) this.loadingPosters=new Map();
    const loading=this.loadingPosters;
    const missing = events.filter(e=>e.has_poster && !this.data.posters[e.id]);
    for (const event of missing) {
      if (owner!==this.owner || revision!==this.revision) return;
      const id=String(event.id);
      if (loading.has(id) || this.data.posters[id]) continue;
      // 撤下又重发时，同一赛事的旧请求不能覆盖新图或解除新请求的占用。
      const request={};
      loading.set(id,request);
      try {
        const {poster} = await api('event/'+id+'/poster');
        if (poster && this.loadingPosters?.get(id)===request && this.current(owner))
          this.setData({['posters.'+id]:poster});
      } catch { /* No cover: keep event facts readable. */ }
      finally { if (loading.get(id)===request) loading.delete(id); }
    }
  },

  async replacePoster(e) {
    const id=e.currentTarget.dataset.id;
    const owner=this.owner;
    if (this.data.busy || !this.canSubmit(owner)) return;
    this.setData({busy:true,error:''});
    try {
      const {tapIndex}=await wxCall(wx.showActionSheet,{itemList:['选择赛事封面（公开展示）','移除自定义封面']});
      if (!this.current(owner)) return;
      let poster=null;
      if (tapIndex===0) {
        const {tempFiles}=await wxCall(wx.chooseMedia,{count:1,mediaType:['image'],sizeType:['compressed']});
        if (!this.current(owner)) return;
        for (const width of [480,320,180]) {
          const {tempFilePath}=await wxCall(wx.compressImage,{src:tempFiles[0].tempFilePath,quality:65,compressedWidth:width});
          if (!this.current(owner)) return;
          poster=await media.publicImage(tempFilePath,true);
          if (!this.current(owner)) return;
          if (poster) break;
        }
        if (!poster) throw new Error('请选择更小的 JPG 海报');
      }
      // 微信选图返回会触发 onShow，等本次身份刷新完成后再上传。
      if (this.data.loading && this.visibleRefresh) await this.visibleRefresh;
      if (!this.canSubmit(owner)) return;
      await api('event/'+id+'/poster',{poster});
      if (!this.current(owner)) return;
      this.loadingPosters?.delete(String(id));
      this.setData({['posters.'+id]:poster});
      await this.refresh();
    } catch(err) {
      if (this.current(owner) && !/cancel/.test(err.errMsg || '')) this.setData({error:err.message || '封面更新失败，请选择 JPG 图片重试'});
    } finally {if (this.current(owner)) this.setData({busy:false});}
  },

  previewPoster(e) {
    const filePath=wx.env.USER_DATA_PATH+'/event-cover.jpg';
    wx.getFileSystemManager().writeFile({
      filePath, data:e.currentTarget.dataset.src.split(',')[1], encoding:'base64',
      success:()=>wx.previewImage({urls:[filePath]}),
      fail:()=>wx.showToast({title:'图片暂时无法放大',icon:'none'}),
    });
  },

  async showRoster(e) {
    const id=Number(e.currentTarget.dataset.id);
    if (id===this.data.detailId) return this.setData({detailId:null});
    await this.loadRoster(id);
  },

  async loadRoster(id) {
    const owner=this.owner;
    if (!this.current(owner)) return;
    const revision=this.revision;
    try {
      const result=await api('event/'+id+'/roster');
      if (revision!==this.revision || !this.current(owner)) return;
      const person=p=>({...playerOption(p),bib:p.alias||bib(id,p.id),char:Array.from(p.nickname)[0],paymentText:paymentText[p.payment] || '待收款'});
      const receipts=(result.receipts || []).map(r=>({
        ...r,when:stamp(r.created_at),bib:r.alias?'':bib(id,r.player_id),label:paymentText[r.status],
      }));
      const assignments=roles.map(([duty,label])=>({duty,label,...(result.assignments || []).find(a=>a.duty===duty)}));
      const waitlist=(result.waitlist || []).map(p=>({...playerOption(p),until:p.offer_until ? stamp(p.offer_until):''}));
      this.setData({detailId:id,roster:result.people.map(person),accounts:result.accounts.map(person),waitlist,
        internal:result.internal,rosterManager:result.manager,assignments,receipts,error:''});
    } catch(err) {if (revision===this.revision && this.current(owner)) this.setData({error:err.message});}
  },

  async assignDuty(e) {
    const owner=this.owner;
    if (this.data.busy || !this.canSubmit(owner)) return;
    const {id,duty,remove}=e.currentTarget.dataset;
    const slot=this.data.assignments.find(a=>a.duty===duty);
    if (!slot || duty==='publisher') return;
    this.setData({busy:true});
    try {
      const data={duty,previous:slot.player_id || 0,remove:Boolean(remove)};
      if (remove) {
        const answer=await wxCall(wx.showModal,{title:'解除'+slot.label,content:'确认解除 '+slot.nickname+' '+slot.number+' 的本场分工？'});
        if (!answer.confirm || !this.canSubmit(owner)) return;
      } else {
        const answer=await wxCall(wx.showModal,{title:'指定'+slot.label,editable:true,placeholderText:'完整球员编号 QT-00000001'});
        if (!answer.confirm || !this.canSubmit(owner)) return;
        const number=String(answer.content || '').trim().toUpperCase();
        if (!/^QT-\d{8,10}$/.test(number)) throw new Error('请填写完整编号，例如 QT-00000001');
        const check=await wxCall(wx.showModal,{title:'确认'+slot.label,content:'请与本人核对完整球员编号 '+number+'，确认无误后再指定。\n'+
          (duty==='desk'?'仅核对本场报名和签到，不含记分或收款。':'须已具备本场管理权限。')});
        if (!check.confirm || !this.canSubmit(owner)) return;
        data.number=number;
      }
      await api('event/'+id+'/duty',data);
      if (this.current(owner)) await this.loadRoster(Number(id));
    } catch(err){if(this.current(owner)&&err.message) wx.showToast({title:err.message,icon:'none'});}
    finally {if (this.current(owner)) this.setData({busy:false});}
  },

  async roll(e) {
    const owner=this.owner;
    if (this.data.busy || !this.canSubmit(owner)) return;
    const {id,player,checked}=e.currentTarget.dataset;
    this.setData({busy:true});
    try {
      await api('event/'+id+'/roll',{player_id:player,checked:!checked});
      if (this.current(owner)) await this.loadRoster(Number(id));
    } catch(err){
      if (!this.current(owner)) return;
      wx.showToast({title:err.message,icon:'none'});
      await this.loadRoster(Number(id));
    } finally {if (this.current(owner)) this.setData({busy:false});}
  },

  async payment(e) {
    const {id,player}=e.currentTarget.dataset;
    const owner=this.owner;
    if (this.data.busy || !this.canSubmit(owner)) return;
    const who=[...this.data.roster,...this.data.accounts].find(p=>p.id===Number(player));
    const event=[...this.data.events,...this.data.history].find(c=>c.id===Number(id));
    if (!who || !event) return;
    this.setData({busy:true});
    try {
      const {tapIndex}=await wxCall(wx.showActionSheet,{itemList:['记为已收款','记为已退费','更正为待收款']});
      if (!this.current(owner)) return;
      const payment=['paid','refunded','unpaid'][tapIndex];
      const amount=payment!=='unpaid';
      const answer=await wxCall(wx.showModal,{
        title:paymentText[payment]+' · '+who.bib,
        content:amount?String(event.fee_yuan):'确认将 '+who.nickname+' 更正为待收款？',
        editable:amount,placeholderText:'请输入实际'+(payment==='paid'?'收款':'退费')+'金额（整数元）',
      });
      if (!answer.confirm || !this.canSubmit(owner)) return;
      if (amount && !/^\d+$/.test(answer.content || '')) throw new Error('请输入实际线下处理的整数金额');
      await api('event/'+id+'/payment',{player_id:player,payment,previous:who.payment || 'unpaid',amount_yuan:amount?Number(answer.content):0});
      if (this.current(owner)) await this.loadRoster(Number(id));
    } catch(err) {
      if (this.current(owner) && err.message) wx.showToast({title:err.message,icon:'none'});
    } finally {if (this.current(owner)) this.setData({busy:false});}
  },

  focusGame(e) {
    const id=Number(e.currentTarget.dataset.id);
    this.setData({filter:'all',search:''},()=>{
      this.applyFilter();
      wx.nextTick(()=>wx.pageScrollTo({selector:'#match-event-'+id,duration:180}));
    });
    return this.openPairings(id);
  },

  toggleHistory() {
    if (this.data.loading) return;
    if (!this.data.showHistory) {
      this.setData({showHistory:true});
      return this.refresh();
    }
    if (this.data.history.some(c=>c.id===this.data.expandedEvent)) this.openPairings(null);
    this.allHistory=[];
    this.setData({showHistory:false,history:[],historyLoaded:false,historyMore:false,historyError:'',detailId:null});
  },

  moreHistory() {
    if(this.data.loading||!this.data.historyMore)return;
    return this.refresh({historyOnly:true,historyPage:this.historyPage+1});
  },

  togglePairings(e) {
    const id=Number(e.currentTarget.dataset.id);
    return this.openPairings(this.data.expandedEvent===id ? null : id);
  },

  openPairings(id) {
    this.matchRevision=(this.matchRevision || 0)+1;
    this.matchLimit=matchPage;
    this.openMatches=[];
    this.setData({expandedEvent:id,matchRows:[],matchMore:false,matchError:'',matchLoading:false});
    if (id) return this.loadPairings();
  },

  morePairings() {
    this.matchLimit=(this.matchLimit || matchPage)+matchPage;
    this.setData({matchRows:this.openMatches.slice(0,this.matchLimit),matchMore:this.openMatches.length>this.matchLimit});
  },

  async loadPairings() {
    const owner=this.owner;
    const id=this.data.expandedEvent;
    const event=[...this.data.events,...(this.allHistory || [])].find(c=>c.id===id);
    if (!event || !event.pairingCount) {
      if ((this.openMatches && this.openMatches.length) || this.data.matchError) this.openPairings(null);
      return;
    }
    const revision=(this.matchRevision=(this.matchRevision || 0)+1);
    if (this.openMatches && this.openMatches.length && this.openMatches[0].event_id!==id) {
      this.openMatches=[];
      this.matchLimit=matchPage;
      this.setData({matchRows:[],matchMore:false});
    }
    this.setData({matchLoading:true,matchError:''});
    try {
      const rows=await api('matches?eventId='+id);
      if (revision!==this.matchRevision || id!==this.data.expandedEvent || !this.current(owner)) return;
      const matches=rows.filter(m=>m.event_id===id).map(m=>withBib(m,this.data.me));
      const limit=this.matchLimit || matchPage;
      this.openMatches=matches;
      const patch={matchRows:matches.slice(0,limit),matchMore:matches.length>limit,matchLoading:false};
      if (event.ended_at) {
        const totals=new Map();
        for (const m of matches) {
          if (m.status!=='confirmed') continue;
          const aWon=m.games.filter(g=>g[0]>g[1]).length>m.games.length/2;
          for (const side of ['a','b']) {
            const player=totals.get(m[side]) || {id:m[side],name:m[side+'_name'],wins:0,losses:0};
            if ((side==='a')===aWon) player.wins++; else player.losses++;
            totals.set(player.id,player);
          }
        }
        this.allHistory=this.allHistory.map(c=>c.id===id?{...c,totals:Array.from(totals.values())}:c);
        patch.history=this.data.history.map(c=>c.id===id?this.allHistory.find(h=>h.id===id):c);
      }
      this.setData(patch);
    } catch (err) {
      if (revision!==this.matchRevision || id!==this.data.expandedEvent || !this.current(owner)) return;
      this.openMatches=[];
      this.setData({matchLoading:false,matchError:err.message || '对阵未加载，请重试',matchRows:[],matchMore:false});
    }
  },

  toggleWaiver() {
    if(!this.current(this.draftOwner)||!this.data.editor||this.data.busy)return;
    this.setData({ waiverAgreed: !this.data.waiverAgreed, error: '' });
  },

  revealFormError(selector) {
    if (!this.data.editor) return;
    this.errorScroll = selector;
    if (this.keyboardHeight > 0) wx.hideKeyboard({ fail: () => this.scrollToFormError() });
    else this.scrollToFormError();
  },

  scrollToFormError() {
    const selector = this.errorScroll;
    this.errorScroll = null;
    if (!this.data.editor || !selector) return;
    wx.pageScrollTo({ selector, offsetTop: -16, duration: 200 });
  },

  async refresh({poll=false,historyOnly=false,historyPage=1}={}) {
    if (!this.current(this.owner) || this.data.loading || this.data.loadError) {
      poll=false;
      historyOnly=false;
      historyPage=1;
    }
    const revision = (this.revision = (this.revision || 0) + 1);
    const {expandedEvent,showHistory,events:previous}=this.data;
    const needHistory=!poll && showHistory;
    const {filter,search}=this.data;
    const historyPath='events?view=history&page='+historyPage+
      (filter==='all'?'':'&filter='+filter)+(search.trim()?'&q='+encodeURIComponent(search.trim()):'');
    const target=this.invitedId && this.invitedId!==this.focused ? this.invitedId : expandedEvent;
    const focus=target && !needHistory && (!poll || previous.some(c=>c.id===target)) ? '&focus='+target : '';
    this.setData({ loading: true });
    try {
      const [meRes, eventsRes, historyRes, metaRes] = await Promise.allSettled([
        poll||historyOnly ? this.data.me : api('me'),
        historyOnly && this.currentRaw ? this.currentRaw : api('events?view=current'+focus),
        needHistory ? api(historyPath) : null,
        this.data.loaded ? Promise.resolve(null) : api('meta'),
      ]);
      if (revision !== this.revision) return;
      if (meRes.status === 'rejected') throw meRes.reason;
      const meRaw = meRes.value;
      const id=meRaw?.id||null;
      if (this.owner && (this.owner.id!==id || (this.data.me?.isPlatformAdmin && !meRaw?.isPlatformAdmin))) this.resetAccount();
      if (api.currentPlayerId && id!==api.currentPlayerId()) throw Error('账号已变化，请重新加载');
      if (eventsRes.status === 'rejected') throw eventsRes.reason;
      const canPublish = Boolean(meRaw && (meRaw.isPlatformAdmin || (meRaw.managedClubIds || []).length > 0));
      const me = meRaw ? { ...meRaw, canPublish, levelShort: meRaw.level || '选手' } : null;

      const historyError=historyRes.status==='rejected' ? historyRes.reason.message || '往期赛事未加载' : '';
      if(historyError&&historyOnly){this.setData({historyError,historyLoaded:historyPage>1});return;}
      this.currentRaw=eventsRes.value;
      const currentIds=new Set(eventsRes.value.map(c=>c.id));
      const historyRows=historyRes.value?.items || historyRes.value || [];
      const eventsRaw=eventsRes.value.concat(historyRows.filter(c=>!currentIds.has(c.id)));
      const meta = metaRes.status === 'fulfilled' && metaRes.value ? metaRes.value : null;
      const seasonName = meta && meta.season ? meta.season.name : this.data.seasonName;

      const now = Date.now();
      const cards = eventsRaw.map(({active_matches,...ev}) => {
        const live = Boolean(ev.opened_at && !ev.ended_at);
        const started = live || Date.parse(ev.starts_at) <= now;
        const closed = Boolean(ev.cancelled_at || ev.ended_at || ev.draw_phase==='playing' || (!live && Date.parse(ev.deadline) <= now));
        const held=Number(ev.held || 0);
        const pendingConsent=me && me.privacyReady===false;
        const standby=Boolean(ev.offer_minutes && !ev.opened_at && !ev.ended_at && !ev.cancelled_at && ev.draw_phase!=='playing');
        const reserved=held+(standby?Number(ev.waiting||0):0);
        const full=Number(ev.enrolled)+reserved>=ev.capacity;
        const waitingMine=Boolean(standby && ev.on_waitlist);
        const pairingCount=Number(ev.pairing_count);
        const completed=Number(ev.completed_count);
        const nonvoid=Number(ev.nonvoid_count)+Number(ev.exit_count||0);
        if ([ev.pairing_count,ev.completed_count,ev.nonvoid_count].some(n=>n==null || !Number.isSafeInteger(Number(n)) || n<0)
            || typeof ev.elapsed!=='boolean' || !Array.isArray(active_matches)) {
          throw new Error('赛事对阵未核清，请下拉刷新后再操作');
        }
        const active = active_matches.filter(m => ['scheduled','reported'].includes(m.status)).map(m=>withBib(m,me))
          .sort((a,b) => a.table_no - b.table_no);
        const unresolved = ev.draw_phase==='playing' || active_matches.length>0;
        const elapsed = Boolean(ev.elapsed);
        const canManage = Boolean(me && (ev.can_organize == null ?
          me.isPlatformAdmin || (me.managedClubIds || []).includes(ev.club_id) : ev.can_organize));
        const scopeText=ev.format==='team'?'团体':ev.scope==='members'?'主办方会员赛':ev.scope==='invited'?'邀请赛':'公开单打';
        const restricted=Boolean(me && Number(ev.scope_allowed)===0);
        const needWaiver = !ev.tierMeta || ev.tierMeta.requireWaiver !== false;
        const unit = ev.team_mode ? '队' : '人';
        const remaining = Math.max(0,ev.capacity - ev.enrolled-reserved);

        let action = '';
        if ((ev.team_mode || (ev.format==='team' && closed)) && !ev.cancelled_at) action='team';
        else if (ev.confirm_until && !ev.cancelled_at && !ev.host_closed) action='reconfirm';
        else if (!closed) {
          if (ev.joined) {
            if (!live) action = 'leave';
            else if (!ev.checked_in) action = 'check-in';
            else if (!active.some(m=>m.mine)) action = 'pause';
          }
          else if (pendingConsent) action='';
          else if (waitingMine && !ev.host_closed) action=ev.offer_until?'accept-seat':'';
          else if (!ev.host_closed && (!full || standby)) {
            if (me && me.review_status !== 'approved') action = 'reviewStatus';
            else if (ev.eligible !== false && !restricted) action = full?'waitlist':'join';
          }
        }

        let statusText = '可报名';
        let tagClass = 'blue';
        if (ev.cancelled_at) {
          statusText='已取消';
          tagClass='red';
        } else if(ev.confirm_until) {
          statusText='待重新确认';
          tagClass='amber';
        } else if (live) {
          statusText = '随到随打';
          tagClass = 'green';
        } else if (ev.ended_at) {
          statusText = '已结束';
          tagClass = '';
        } else if (ev.host_closed) {
          statusText='主办方已停业';
          tagClass='amber';
        } else if (waitingMine && !closed) {
          statusText=ev.offer_until?'候补待确认':'候补中';
          tagClass='amber';
        } else if (started) {
          statusText = elapsed ? '往期' : unresolved ? '进行中' : '已到开赛时间';
          tagClass = unresolved ? 'green' : '';
        } else if (closed) {
          statusText = ev.joined ? '已报名' : '已截止';
          tagClass = ev.joined ? 'green' : '';
        } else if (ev.joined) {
          statusText = '已报名';
          tagClass = 'green';
        } else if (restricted) {
          statusText = ev.scope==='members'?'仅限会员':'仅限受邀';
          tagClass = '';
        } else if (pendingConsent) {
          statusText = '待隐私或监护人授权';
          tagClass = 'amber';
        } else if (ev.eligible===false) {
          statusText = '不符合组别';
          tagClass = '';
        } else if (full) {
          statusText = standby?'可候补':'名额已满';
          tagClass = 'amber';
        }

        const reviewBtnText = me && me.review_status === 'pending' ? '复核中' : '去完善资料';
        const divShort = friendlyDivShort[ev.division] || ev.division;
        const tierShort = friendlyTierMap[ev.tier] || ev.tier;
        const groupText = ev.team_rating_cap ? '团队上限 ' + ev.team_rating_cap + ' 分' : divShort;
        const feeText = Number(ev.fee_yuan) === 0 ? '免费' : '赛务费 ¥' + ev.fee_yuan;
        const quotaAmber = !closed && !ev.joined && remaining > 0 && remaining <= 4;
        const quotaText = (ev.team_mode ? '已占 ' : '已报 ') + ev.enrolled + '/' + ev.capacity + ' ' + unit + (quotaAmber ? ' · 余' + remaining + (ev.team_mode?'队':'位') : '');
        const mine=active.find(m=>m.mine);
        const canChange=canManage && !ev.ended_at && !ev.cancelled_at && !live && ev.draw_phase!=='playing' && !nonvoid && !ev.team_result;

        return {
          ...ev,
          live, active:live?active:[], awaitingScore: active.some(m=>m.status==='reported'),
          waitingForPlayer: ev.ready_count < 2, completed,
          canOpen: canChange && !ev.host_closed && !ev.draw_phase && !ev.wait_confirm && ev.ready_count !== undefined && ev.format === 'singles' && !pairingCount && !ev.qp_awarded_count,
          canChange,
          canDraw:Boolean(ev.format==='singles' && !ev.cancelled_at && !ev.opened_at && (ev.draw_phase || (!ev.ended_at && !pairingCount))),
          canWithdraw:ev.draw_phase!=='playing' && !ev.cancelled_at && !ev.ended_at && ev.format==='singles' && ev.joined && (ev.change_exit || ev.confirm_until) && !live && !started && !nonvoid,
          confirmWhen:ev.confirm_until?stamp(ev.confirm_until):'',
          progress:Math.min(100,Math.round((Number(ev.enrolled)+held)*100/ev.capacity)),
          waitingMine, offerWhen:ev.offer_until?stamp(ev.offer_until):'',
          faces:ev.faces || [], bib:me && ev.joined ? ev.myAlias||bib(ev.id,me.id) : '',
          desk:Boolean(ev.desk && !ev.ended_at && !ev.cancelled_at && me && me.review_status==='approved'),
          myInfo: mine ? (mine.table_no?mine.table_no+' 号台 · ':'')+'对阵 '+mine.opponentName+' '+(mine.a===me.id?mine.bBib:mine.aBib)+' · '+mine.state :
            started || live ? '查看赛程与对阵' : '距开赛约 '+Math.ceil((Date.parse(ev.starts_at)-now)/60000)+' 分钟',
          pending:active.filter(m=>m.actions.some(a=>['report','confirm'].includes(a))).length,
          when: stamp(ev.opened_at || ev.starts_at),
          deadlineText: live ? '结束前可报名，满员为止' : stamp(ev.deadline) + (closed ? '（已截止）' : ''),
          started,
          elapsed,
          closed,
          full,
          needWaiver,
          pairingCount,
          canManage,
          action,
          reviewBtnText,
          statusText,
          tagClass,
          groupFeeText: tierShort + ' · ' + scopeText+' · ' + groupText + ' · ' + feeText,
          quotaText,
          quotaAmber,
          hasExtra: Boolean(pairingCount || (canManage && closed && !ev.cancelled_at && !ev.team_mode && !ev.draw_phase)),
          eligibilityNote:
            !closed && !ev.joined && restricted ? (ev.scope==='members'?'需先加入主办俱乐部':'本场仅限受邀球友报名') :
            !closed && !ev.joined && me && me.review_status === 'approved' && ev.eligible === false
              ? ev.ineligibleReason || '当前核定分不符合该组别'
              : '',
        };
      });

      const priority = c => c.id === this.invitedId ? 9 : c.confirm_until || c.offerWhen ? 8 : c.joined && (c.started || c.live) ? 7 :
        c.joined ? 6 : c.live ? 5 : c.started ? 4 : me && c.city===me.city && !c.closed && !c.full ? 3 : !c.closed && !c.full ? 2 : 1;
      const events = cards.filter(c => !c.elapsed).sort((a,b) =>
        priority(b) - priority(a) || (a.live || a.started ? -1 : 1) * (Date.parse(a.starts_at) - Date.parse(b.starts_at)));
      const history = cards.filter(c => c.elapsed).sort((a,b)=>Number(b.id===target)-Number(a.id===target));
      const previousHistory=poll ? (this.allHistory || []) : [];
      if(historyPage>1){
        const seen=new Set(this.allHistory.map(c=>c.id));
        this.allHistory=this.allHistory.concat(history.filter(c=>!seen.has(c.id)));
      }else{
        this.allHistory=history.concat(previousHistory.filter(c=>!currentIds.has(c.id)));
      }
      if(!poll)this.historyPage=historyPage;
      const keepHistory=poll && !history.length && previousHistory.length===this.allHistory.length;
      const featured=events.find(c=>c.joined || c.offerWhen) || null;
      const managing=events.filter(c=>c.pending || c.canManage || c.desk);
      const manage=managing.find(c=>c.pending) || managing[0];
      if(!this.owner)this.owner={id,session:id&&api.accountGuard?.(id)};
      // 列表只标记有无海报。完整刷新重取可见图，轮询和翻页复用仍有效的图。
      const covers={};
      if (!poll && !historyOnly) {
        this.loadingPosters=null;
        covers.posters={};
      } else {
        const retained=poll || historyPage>1 ? events.concat(this.allHistory) : events;
        const ids=new Set(retained.filter(c=>c.has_poster).map(c=>String(c.id)));
        for (const id of Object.keys(this.data.posters)) {
          if (!ids.has(id) && this.data.posters[id]) covers['posters.'+id]=null;
        }
        for (const id of this.loadingPosters?.keys() || []) {
          if (!ids.has(id)) this.loadingPosters.delete(id);
        }
      }
      this.setData({ ...covers, me, seasonName, events, loaded: true, loadError: '',
        featured:featured && {id:featured.id,title:featured.title,info:featured.offerWhen?'候补确认至 '+featured.offerWhen:featured.confirmWhen?'重新确认至 '+featured.confirmWhen:featured.myInfo},
        managerCount:managing.reduce((n,c)=>n+c.pending,0), managedEventId:manage?manage.id:0,managedTitle:manage?manage.title:'',
        showHistory:showHistory||history.length>0,
        ...(poll ? {} : {historyLoaded:needHistory&&!historyError,historyMore:Boolean(historyRes.value?.more),historyError}),
        ...(poll||historyPage>1 ? {} : {detailId:null,roster:[],accounts:[],receipts:[],waitlist:[]})
      }, () => {
        if (this.invitedId && this.invitedId!==this.focused && cards.some(c=>c.id===this.invitedId)) {
          this.focused=this.invitedId;
          if (wx.nextTick) wx.nextTick(()=>wx.pageScrollTo({selector:'#match-event-'+this.focused,duration:180}));
        }
      });
      this.applyFilter(keepHistory);
      if(historyPage>1)return;
      const selected=this.data.expandedEvent;
      if (selected && !cards.some(c=>c.id===selected) && !(poll && this.allHistory.some(c=>c.id===selected))) {
        this.openPairings(null);
      } else if (selected && (!poll || this.data.visibleEvents.some(c=>c.id===selected))) {
        await this.loadPairings();
      }
    } catch (err) {
      if (revision === this.revision) {
        this.current(this.owner);
        this.setData({ loadError: err.message || '加载失败' });
      }
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },

  cancel() {
    this.draftOwner=null;
    this.errorScroll=null;
    this.setData({ editor: null, waiverAgreed:false, error: '', fieldError: null });
  },

  change(e) {
    if(!this.current(this.draftOwner))return;
    this.setData({ ['editor.fields[' + e.currentTarget.dataset.index + '].value']: e.detail.value, fieldError: null });
  },

  pick(e) {
    if(!this.current(this.draftOwner))return;
    const i = e.currentTarget.dataset.index;
    const { fields, action } = this.data.editor;
    const opt = fields[i].options[e.detail.value];
    const updates = {
      ['editor.fields[' + i + '].value']: opt.id,
      ['editor.fields[' + i + '].display']: opt.nickname,
      ['editor.fields[' + i + '].optionIndex']: Number(e.detail.value),
      fieldError: null,
    };
    if (action==='publish' && ['club_id','tier'].includes(fields[i].key)) {
      updates['editor.warning']=publishWarning(fields,fields[i].key,opt.id);
    }
    if (action === 'publish' && fields[i].key === 'club_id' && fields[i].value !== opt.id) {
      const values = { city: opt.city, venue: opt.address, fee_yuan: '' };
      fields.forEach((f, index) => {
        if (f.key in values) updates['editor.fields[' + index + '].value'] = values[f.key];
      });
    }
    if (action === 'publish' && fields[i].key === 'format') {
      const team=opt.id==='team';
      fields.forEach((f,index)=>{
        const prefix='editor.fields['+index+'].';
        if (f.teamOnly) updates[prefix+'hidden']=!team;
        if (f.key==='drawMode' || f.key==='scope') updates[prefix+'hidden']=team;
        if (f.key==='offer_minutes') updates[prefix+'hidden']=team || fields.find(x=>x.key==='drawMode').value==='live';
        if (f.key==='invitees') updates[prefix+'hidden']=team || fields.find(x=>x.key==='scope').value!=='invited';
        if (f.key==='capacity') updates[prefix+'label']=team?'队伍上限':'人数上限';
      });
    }
    if (action==='publish' && fields[i].key==='drawMode') {
      const index=fields.findIndex(f=>f.key==='offer_minutes');
      updates['editor.fields['+index+'].hidden']=opt.id==='live';
    }
    if (action==='publish' && fields[i].key==='scope') {
      const index=fields.findIndex(f=>f.key==='invitees');
      updates['editor.fields['+index+'].hidden']=opt.id!=='invited';
    }
    this.setData(updates);
  },

  changeScore(e) {
    if(!this.current(this.draftOwner))return;
    const { game, side } = e.currentTarget.dataset;
    this.setData({ ['editor.games[' + game + '].scores[' + side + ']']: e.detail.value, fieldError: null });
  },

  async act(e) {
    const owner=this.owner;
    if (this.data.busy || this.data.loading) return;
    const { action, id } = e.currentTarget.dataset;
    const { me } = this.data;
    if (!me) {
      if (id) this.invitedId=Number(id);
      this.goAuth();
      return;
    }
    if (!this.current(owner) || !owner.id) return;
    if (action==='publish' && !me.canPublish) return;

    if (action === 'reviewStatus') {
      if (me.review_status === 'pending') wx.switchTab({ url: '/pages/profile/index' });
      else { this.invitedId=Number(id); this.goAuth(); }
      return;
    }
    if (this.data.loadError || (this.data.expandedEvent===Number(id) && (this.data.matchLoading || this.data.matchError)
      && ['pair','autoPair','finish','end-live','open-live'].includes(action))) {
      this.setData({error:'对阵未核清，请刷新成功后再操作'});
      return;
    }

    if (action === 'autoPair') {
      this.setData({ busy: true, error: '' });
      try {
        await api('events/' + id + '/auto-pair', {});
        if (!this.current(owner)) return;
        this.setData({expandedEvent:Number(id)});
        await this.refresh();
        if (this.current(owner)) wx.showToast({ title: '已生成对阵', icon: 'none' });
      } catch (err) {
        if (this.current(owner)) this.setData({ error: err.message });
      } finally {
        if (this.current(owner)) this.setData({ busy: false });
      }
      return;
    }

    const event = [...this.data.events, ...this.data.history].find(item => String(item.id) === String(id)) || null;
    let match = (this.openMatches || []).find(m=>m.id===Number(id));
    if (!match) for (const card of this.data.events) {
      match=card.active.find(m=>m.id===Number(id));
      if (match) break;
    }

    if (['end-live','sit-out','check-in','pause'].includes(action)) {
      if (!event) return;
      const m = event.active.find(game => game.id === Number(e.currentTarget.dataset.match));
      const playerId = Number(e.currentTarget.dataset.player);
      const player = m && (playerId === m.a ? m.a_name : m.b_name);
      const prompts = {
        'end-live': ['结束比赛', '将关闭报名和签到，保留已计分战绩，无法重开。' + (event.active.length ? '将取消 ' + event.active.length + ' 场未录分对阵，请确认所有球台均已打完并记分。' : '')],
        'sit-out': ['换人', '取消未开打的对阵，让' + player + '暂停排队，重新匹配。'],
        'pause': ['暂停排队', '保留报名和成绩，回来后可重新签到。'],
        'check-in': ['到场签到', '确认已到场，可以上台比赛。']
      };
      const [title,content] = prompts[action];
      this.setData({busy:true,error:''});
      try {
        const ok = await new Promise(resolve => wx.showModal({title, content, success:r=>resolve(r.confirm), fail:()=>resolve(false)}));
        if (!ok || !this.canSubmit(owner)) return;
        await api('events/' + id + '/' + action, { activeIds:event.active.map(game=>game.id).sort((a,b)=>a-b), currentId:m ? m.id : null, playerId:playerId || null });
        if (!this.current(owner)) return;
        this.setData({filter:'all',showHistory:action==='end-live',expandedEvent:event.id});
        await this.refresh();
        if (this.current(owner)) wx.showToast({title:action==='end-live' ? '已结束，成绩见往期比赛' : '已更新',icon:'none'});
      } catch (err) {
        if (!this.current(owner)) return;
        wx.showToast({title:err.message,icon:'none'});
        this.setData({error:err.message});
      } finally { if (this.current(owner)) this.setData({busy:false}); }
      return;
    }
    let fields = [];
    let path = action;
    let summary = [];


    this.setData({ busy: true, error: '', fieldError: null, waiverAgreed: false });
    try {
      if (edits[action] && event) {
        path='event/'+id+'/'+edits[action][0];
        if (action==='close' || action==='start-now') {
          fields=[{...field('reason','操作原因（将通知参赛者）'),max:160}];
          summary=action==='close'
            ? [event.team_mode?'立即停止报名，尚未转正的队伍将退出。开赛时间保持不变。':'立即停止报名，排队中的候补暂停顺延。开赛时间保持不变。','有保留名额或队伍正在补人时，请先等其处理完毕。']
            : ['请确认全员已到场并同意现在开赛。提交后立即允许计分。','仅限同一天提前不超过两小时，所有参赛者须已签到或核对到场。'];
        } else if (action==='absent') {
          const who=this.data.roster.find(p=>p.id===Number(e.currentTarget.dataset.player));
          if (!who || who.checked_in || who.verified || who.confirm_until) throw new Error('名单已变动，请重新核对');
          fields=[{...field('reason','缺席原因（将通知本人）'),max:160}];
          summary=[who.alias?who.nickname:who.nickname+' · 参赛号 '+who.bib,'请先联系本人。移出后不计成绩，已收款项须线下核对退还。'];
        } else if (action==='change') {
          fields=[
            ...schedule('start','新开赛',event.starts_at),
            ...(event.closed ? [] : schedule('end','新报名截止',event.deadline)),
            field('city','比赛城市','text',event.city),field('venue','比赛地点','text',event.venue),
            field('capacity',event.team_mode?'队伍上限':'人数上限','number',String(event.capacity)),
            feeField(String(event.fee_yuan)),
            ...(event.format==='singles'?[duration('hours','重大变更后留给球员确认的时长',[6,12,24,48],24)]:[]),
            {...field('reason','变更说明（将通知参赛者）'),max:160},
          ];
          summary=event.format==='team' ? ['已有队伍的团体赛请保留原安排，或取消后重新发布。'] :
            ['每次对比上次公布的安排。跨日、开赛时间变动超过两小时、换城市或场地、涨价时，原球员需重新确认，超时释放名额。确认后仍可在开赛前无责退出。',
              event.closed?'改期后报名仍关闭。原球员最晚在开赛前确认。待确认人数为 0 且有空位时，请回赛事卡片点「重开报名」。':'确认时长最晚到新报名截止时间。'];
        } else if (action==='cancel-event') {
          fields=[{...field('reason','取消原因（将通知参赛者）'),max:160}];
          summary=['取消不可撤销，名单及收款记录保留。请主办方线下核对退费。'];
        } else if (action==='reopen') {
          fields=schedule('end','新报名截止',event.starts_at);
          const scopeText=event.scope==='invited'?'仅限受邀球友报名':event.scope==='members'?'仅限会员报名':event.scope==='public'?'公开报名':'沿用原报名范围';
          summary=['保留已确认名额，'+scopeText+'。',event.waiting?'原有 '+event.waiting+' 人仍在候补，重开后按原排队顺序优先通知。':'暂无排队候补，仅开放空余名额。'];
        } else if (action==='decline') summary=['退出后将立即释放名额。已缴费请联系主办方线下核对退费。'];
        else if (action==='reconfirm') summary=[event.change_reason,'我已核对新安排，确认继续参赛。实际开赛前仍可无责退出。'];
        else summary=['本场将移入往期，保留成绩，无法再排赛。'];
      } else if (action === 'open-live' || action === 'tables') {
        path = 'events/' + id + '/' + action;
        fields = [field('table_count', '可用球台数（从 1 号台起）', 'number', String(event.table_count || 1))];
        summary = action === 'open-live'
          ? ['立即开放签到，已有报名保留。满两人自动配对，结束前仍可报名。','开启后不能切回普通排赛。' + (event.tier === 'T0' ? '馆内交流不改变水平分。' : '确认计分会结算水平分。')]
          : ['增加球台后自动补排。减少球台时保留已排对阵，打完后逐步停用高编号球台。'];
      } else if (action === 'publish') {
        const [meta,clubs] = await Promise.all([api('meta'),api('clubs')]);
        if (!this.canSubmit(owner)) return;
        const tierOpts = meta.eventTiers.map(t => ({
          id: t.code, minStar:t.minStar, nickname: (friendlyTierMap[t.code] || t.label) + (t.minStar ? ' · 至少 ' + t.minStar + ' 星' : '') + (t.minStar>=3?' · 须认证':''),
        }));
        const divOpts = meta.divisions.map(d => ({ id: d.name, nickname: d.friendlyName || d.name }));
        const clubOpts = clubs.filter(c => !c.closed_at && !c.suspended && (me.isPlatformAdmin || (me.managedClubIds || []).includes(c.id)))
          .map(c => ({ id: c.id, starLevel:c.starLevel, verified:c.verified, nickname: c.name + (c.starLevel ? ' · ' + c.starLevel + ' 星' : '')+(c.verified?' · 已认证':''), city: c.city || '', address: c.address || '' }));
        const preferred=Number(e.currentTarget.dataset.clubId);
        const host = preferred ? clubOpts.find(c=>c.id===preferred) : null;
        if (preferred && !host) throw new Error('该馆不可用或您已无办赛权限，请刷新后重试');
        if (!clubOpts.length) throw new Error('暂无可办赛的主办方，请核对权限和停赛状态');
        const start = Date.now() + 86400000;
        path = 'events';
        summary=['固定赛制发布后进入赛制页完善分组。随到随打请在现场手动开启。费用仅作线下登记。'];
        fields = [
          field('title', '比赛名称'),
          { ...select('club_id', '主办俱乐部', clubOpts), value: host ? host.id : '', display: host ? host.nickname : '请选择主办俱乐部' },
          { ...select('tier', '比赛规格', tierOpts), value: 'T1', display: tierOpts.find(t => t.id === 'T1').nickname },
          { ...select('division', '参赛分组', divOpts), value: divOpts[0].id, display: divOpts[0].nickname },
          choice('format','参赛方式',[['singles','个人单打'],['team','团体赛（按队报名）']]),
          choice('scope','单打报名范围',[['public','公开，符合组别即可报名'],['members','限主办俱乐部会员'],['invited','限指定球员编号']]),
          {...field('invitees','受邀球员编号（最多 300 人，逗号分隔）'),placeholder:'QT-00000001，QT-00000002',hidden:true,max:4000},
          choice('drawMode','赛制',[['group','小组循环加淘汰'],['league','大循环'],['knockout','单淘汰'],['live','随到随打'],['manual','手动排赛']]),
          choice('offer_minutes','满员后个人候补确认时限',[[30,'30 分钟'],[60,'1 小时'],[120,'2 小时'],[360,'6 小时'],[0,'关闭候补']],120),
          choice('best_of','局数',[[3,'三局两胜'],[5,'五局三胜']]),
          field('city', '比赛城市', 'text', host ? host.city : ''),
          field('venue', '比赛地点', 'text', host ? host.address : ''),
          ...schedule('start', '开赛', start),
          ...schedule('end', '截止', start - 3600000),
          field('capacity', '人数上限', 'number', '16'),
          ...teamOptions.map(f=>({...f,teamOnly:true,hidden:true})),
          feeField(''),
          choice('mode','比分确认方式',[['admin','赛事管理员确认'],['players','双方球员确认'],['direct','记分员直接确认']]),
          choice('double_check','强制双人复核',[[0,'关闭'],[1,'开启（与直接确认互斥）']]),
        ];
      } else if (action === 'pair') {
        const people = await api('events/' + id + '/roster');
        if (!this.canSubmit(owner)) return;
        if (people.length < 2) throw new Error('至少需要两位已报名球友');
        path = 'events/' + id + '/pair';
        const options = people.map(p => ({id:p.id, nickname:playerOption(p).nickname +
          (p.rating!=null ? ' · '+p.rating+' 分' : '') + (p.paired_count!=null ? ' · 已排 '+p.paired_count+' 场' : '')}));
        fields = [select('a', '选手一', options), select('b', '选手二', options)];
      } else if (['join','leave','waitlist','drop-seat','accept-seat'].includes(action)) {
        path = 'events/' + id + '/' + action;
        if (action==='waitlist') summary=['候补不是报名成功。按排队顺序通知，有空位后请在 '+event.offer_minutes+' 分钟内确认，最晚到报名截止。'];
        else if (action==='drop-seat') summary=['放弃后不保留当前顺序或名额。'];
        else if (['join','accept-seat'].includes(action) && event) {
          const overlaps=this.data.events.filter(c=>c.joined && c.id!==event.id &&
            (c.live && event.live || Math.abs(Date.parse(c.starts_at)-Date.parse(event.starts_at))<7200000));
          summary = [
            '报名核定分：' + (event.entryRating || me.entryRating) + ' 分',
            '赛事公开名单和对阵，正式赛还展示比分。未授权公开个人战绩时使用本场独立匿名编号。',
            ...(action==='accept-seat'?['请于 '+event.offerWhen+' 前确认，重新核验参赛资格。']:[]),
            ...overlaps.map(c=>'注意，已报名「'+c.title+'」时间相近（'+c.when+'），请核对行程。'),
            ...(event.live ? ['确认已到场，报名后立即加入排队。'] : []),
          ];
        } else {
          summary = ['确定退出本场报名吗？'];
        }
      } else if (match && match.actions.includes(action)) {
        const editor=scoreEditor({...match,a_name:match.a_name+' '+match.aBib,b_name:match.b_name+' '+match.bBib}, action);
        if (match.games && match.games.length && action==='confirm') {
          const aWins=match.games.filter(([a,b])=>a>b).length;
          editor.summary.push('胜者 · '+(aWins>match.games.length/2 ? match.a_name+' '+match.aBib : match.b_name+' '+match.bBib));
        }
        if (match.revision!=null) editor.summary.push('比分版本 '+match.revision);
        this.draftOwner=owner;
        this.setData({editor});
        wx.pageScrollTo({ scrollTop: 0, duration: 0 });
        return;
      } else throw new Error('对阵或权限已变化，请刷新后重试');

      for (const f of fields) if (f.options) f.optionIndex=Math.max(0,f.options.findIndex(o=>o.id===f.value));
      this.draftOwner=owner;
      this.setData({
        editor: {
          warning:action==='publish'?publishWarning(fields):'',
          absentPlayer:action==='absent'?Number(e.currentTarget.dataset.player):null,
          publishKey:action==='publish'?Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2):'',
          title: edits[action] ? edits[action][1] : ({waitlist:'加入候补','accept-seat':'确认候补参赛','drop-seat':'放弃候补',leave:'确认退出报名','open-live':'开启随到随打',tables:'调整球台'})[action] || labels[action] || action,
          path,
          action,
          needWaiver: event ? event.needWaiver : true,
          fields,
          summary,
          event,
        },
      });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    } catch (err) {
      if (this.current(owner)) this.setData({ error: err.message });
    } finally {
      if (this.current(owner)) this.setData({ busy: false });
    }
  },

  async submit() {
    const owner=this.draftOwner;
    const editor=this.data.editor;
    if (this.data.busy || !editor || !this.canSubmit(owner)) return;
    this.errorScroll = null;
    const { path, action, needWaiver, fields, games, expected, event } = editor;
    this.setData({ busy: true, error: '', fieldError: null });
    try {
      const data = {};
      for (const [index, f] of fields.entries()) {
        if (f.hidden) continue;
        const value = String(f.value === undefined || f.value === null ? '' : f.value).trim();
        if (!value && !f.optional) {
          const msg = f.options ? '请选择' + f.label : '请填写' + f.label;
          this.setData({ fieldError: { index, message: msg } }, () => this.revealFormError('#field-' + index));
          return;
        }
        if (value) data[f.key] = typeof f.value === 'string' ? value : f.value;
      }

      if (data.startDay) data.starts_at = instant(data, 'start');
      if (data.endDay) data.deadline = instant(data, 'end');
      if (['publish','change'].includes(action)) {
        const fee=Number(data.fee_yuan);
        if (!Number.isSafeInteger(fee) || fee<0 || (fee>2000 && !(action==='change' && fee===Number(event.fee_yuan))))
          throw new Error('赛务费须为 0 至 2000 元的整数');
      }
      if (['publish','change'].includes(action) && data.deadline && (Date.parse(data.deadline) <= Date.now() || data.deadline > data.starts_at)) {
        throw new Error('报名截止 ' + stamp(data.deadline) + ' 须晚于当前时间，且不晚于开赛 ' + stamp(data.starts_at) + '。请调整日期或时间。');
      }

      if (action==='publish') {
        if (this.data.editor.warning) throw new Error(this.data.editor.warning);
        data.publish_key=this.data.editor.publishKey;
        data.double_check=Boolean(Number(data.double_check));
        if (data.mode==='direct' && data.double_check) throw new Error('直接确认不能启用双人复核');
        if (data.format==='team') {
          data.team_mode=true;
          data.team_min=Number(data.team_min);
          data.team_limit=Number(data.team_limit);
        }
      }
      if (action==='pair') {
        const pairings=await api('matches?eventId='+event.id);
        if (!this.canSubmit(owner) || editor!==this.data.editor) return;
        const same=pairings.filter(m=>(m.status!=='void'||m.manual_exit) && ((m.a===data.a && m.b===data.b)||(m.a===data.b && m.b===data.a)));
        data.allow_rematch=false;
        if (same.length) {
          const latest=same.reduce((last,m)=>m.id>last.id?m:last);
          const {confirm}=await wxCall(wx.showModal,{title:'本场已有相同对阵',
            content:'两人已排 '+same.length+' 场，最近一场为 #'+latest.id+'。确认再安排一场吗？',confirmText:'确认加赛'});
          if (!confirm || !this.canSubmit(owner) || editor!==this.data.editor) return;
          data.allow_rematch=true;
          data.rematch_after=latest.id;
        }
      }
      if (action==='absent') data.player_id=this.data.editor.absentPlayer;
      if (edits[action] || (['join','waitlist','accept-seat'].includes(action) && event.revision)) data.revision=event.revision || 0;
      if (expected!=null) data.expected=expected;
      if (action === 'join' && event.live) data.checkIn = true;
      if (['join','accept-seat'].includes(action) && needWaiver) {
        if (!this.data.waiverAgreed) {
          throw new Error('请先确认健康安全声明');
        }
        data.waiver_agreed = true;
      }

      if (games) data.games = readScores(games);
      if (action==='manual-exit') readExit(data);

      if (this.keyboardHeight > 0) wx.hideKeyboard();
      const result=await api(path, data);
      if (!this.current(owner) || editor!==this.data.editor) return;
      if (action==='publish' && result.id) {
        this.invitedId=result.id;
        this.openPairings(null);
        this.setData({filter:'all',search:'',showHistory:false});
      }
      if (action==='pair') this.setData({expandedEvent:event.id});
      if (action==='finish' || action==='cancel-event') {
        this.invitedId=event.id;
        this.focused=null;
        this.setData({filter:'all',search:'',showHistory:true,expandedEvent:event.id});
      }
      if (['open-live','join','accept-seat','waitlist'].includes(action)) {
        this.invitedId = event.id;
        this.focused=null;
        this.setData({filter:'all', search:'', showHistory:false});
      }
      this.cancel();
      await this.refresh();
      if (!this.current(owner)) return;
      if (action==='publish' && result.id && ['group','league','knockout'].includes(data.drawMode)) {
        wx.navigateTo({url:'/pages/draw/index?eventId='+result.id+'&mode='+data.drawMode});
        return;
      }
      wx.showToast({ title: result.message || (['join','accept-seat'].includes(action) ? '报名成功' : action==='waitlist'?'已加入候补':'已保存'), icon: 'none' });
    } catch (err) {
      if (!this.current(owner) || editor!==this.data.editor) return;
      const error=action==='publish' && err.statusCode===423
        ? '内容已送人工审核，尚未建赛。请保留本页。通过后核对报名范围，再点下方「发布比赛」。' : err.message;
      this.setData({ error }, () => this.revealFormError('#editor-error'));
    } finally {
      if (this.current(owner)) this.setData({ busy: false });
    }
  },
});
