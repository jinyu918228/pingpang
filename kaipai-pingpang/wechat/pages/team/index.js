const api = require('../../api');
const theme = require('../../theme');
const { stamp, labels, decorateMatch, scoreEditor, readScores } = require('../../utils');
const stateText = {
  forming:'组队中', waiting:'候补中', offered:'待领队确认', confirmed:'已报名', filling:'待补人',
};
const actionText = {
  take:'确认候补', pass:'放弃候补', withdraw:'整队退出', leave:'退出本队', remove:'移出名单',
  accept:'确认加入', decline:'拒绝邀请', finish:'结束赛事',
};
const person = p => {
  const id = p.player_id || p.id;
  return typeof id==='number' && !p.alias ? p.nickname + ' · QT-' + String(id).padStart(8,'0') : p.nickname;
};
const option = p => ({...p,label:person(p)});
const matchPlayer = (m,side) => ({id:m[side],nickname:m[side+'_name'],alias:m[side+'_alias']});
const warn = message => wx.showModal({title:'请核对',content:message,showCancel:false});
const rulingTypes = {absent:'赛前弃权',retired:'比赛中伤退'};
const rulingText = r => r.partial && r.partial.length ? r.partial.map(pair=>pair.join(' ∶ ')).join('，') : '';

Page({
  data: {
    loading:true, busy:false, largeFont:false, error:'', editor:null,
    event:null, teams:[], duels:[], clubs:[], available:[], labels,
  },
  onLoad(options) {
    this.id = Number(options.eventId);
    this.path = 'team/' + this.id;
  },
  onShow() {
    theme.apply(this);
    this.refresh();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.data.busy && !this.data.loading && !this.data.editor && !this.data.stopped) this.refresh();
    },30000);
  },
  onHide() {
    clearInterval(this.timer);
    this.attempt=(this.attempt||0)+1;
    this.setData({event:null,teams:[],available:[],duels:[],rulings:[],loading:true});
  },
  onUnload() { clearInterval(this.timer); },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()); },
  onShareAppMessage() {
    return {imageUrl:'/assets/share.png',title:this.data.event ? this.data.event.title : '球台网 · 团体赛',path:'/pages/team/index?eventId=' + this.id};
  },
  login() { wx.navigateTo({url:'/pages/auth/index'}); },
  async refresh() {
    const attempt = this.attempt = (this.attempt || 0)+1;
    this.setData({loading:true});
    try {
      const view = await api(this.path);
      const games = view.duels.length ? await api('matches?eventId=' + this.id) : [];
      if (this.attempt!==attempt) return;
      const event = view.event;
      const stopped = Boolean(event.cancelled_at || event.ended_at);
      const teams = view.teams.map(s => ({
        ...s, label:view.legacy ? s.name : s.club_name + ' · ' + s.name,
        caption:stateText[s.state], until:s.until_at ? stamp(s.until_at) : '',
        members:s.members.map(p=>({...p,label:person(p) + (p.entry_rating==null?'':' · ' + p.entry_rating + '分')})),
        pending:s.pending.map(option), missing:Math.max(0,(event.minimum_players || 0)-s.count),
      }));
      const available = teams.filter(s=>s.state==='confirmed' && !s.overLimit);
      const rulings = new Map((view.rulings || []).map(r=>[r.match_id,r]));
      const duels = view.duels.map(d => {
        const rubbers = games.filter(g=>g.team_match_id===d.id)
          .sort((a,b)=>a.rubber_no-b.rubber_no).map(m=>{
            const item=decorateMatch(m,{id:view.meId});
            const ruling=rulings.get(m.id);
            const neutral=view.manager && !item.mine && !stopped && view.closed && Date.parse(event.starts_at)<=Date.now();
            if (ruling) {
              const side=ruling.winner_side===0?'a':'b';
              const winner=person(matchPlayer(m,side));
              item.judgment={...ruling,caption:rulingTypes[ruling.kind] || '裁定',winner,partialText:rulingText(ruling),
                canApprove:neutral && ruling.pending && !ruling.mine,canReturn:neutral && ruling.pending};
            }
            item.canJudge=neutral && !ruling && m.status==='scheduled' && d.status==='scheduled';
            return item;
          });
        return {...d,rubbers,amend:!view.legacy && rubbers.length===d.total_rubbers && rubbers.some(g=>g.status==='scheduled')
            && [d.squad_a_id,d.squad_b_id].every(id=>available.some(s=>s.id===id)),
          winner:d.status==='confirmed' ? (d.club_a_wins>d.club_b_wins ? d.a_name : d.b_name) : ''};
      });
      this.setData({...view, teams, available, duels, stopped,
        canManage:!stopped && view.closed && view.manager,
        canSchedule:!stopped && !event.resumed && view.closed && view.manager && available.length>=2,
        deadline:stamp(event.deadline), start:stamp(event.starts_at), error:'', loading:false});
    } catch (e) {
      if (attempt===this.attempt) this.setData({error:e.message,loading:false});
    }
  },
  close() {
    if (this.data.busy) return;
    this.searchId = (this.searchId || 0)+1;
    this.setData({editor:null});
  },
  async submit(path,data) {
    if (this.data.busy) return;
    this.setData({busy:true});
    try {
      const result = await api(path,data);
      this.setData({editor:null});
      await this.refresh();
      wx.showToast({title:result.message || stateText[result.state] || '操作成功',icon:'none'});
    } catch (e) {
      warn(e.message);
      await this.refresh();
    } finally { this.setData({busy:false}); }
  },
  act(e) {
    const {action,squad,player} = e.currentTarget.dataset;
    const item = this.data.teams.find(t=>t.id===squad);
    let content = item ? item.label : this.data.event.title;
    if (action==='accept') {
      content += '\n同场仅可代表一队。截止前可退队，截止后至结赛锁定主战。首次实际出场起锁定主战 90 天。';
      content += '\n赛事公开名单和对阵，正式赛还展示比分。未授权公开个人战绩时使用本场独立匿名编号。';
      if (this.data.requireWaiver) content += '\n我已了解运动风险，将量力参赛，身体不适时立即停止并求助。';
    }
    if (action==='remove') content += '\n将移出 ' + person(item.members.concat(item.pending).find(p=>p.player_id===player));
    if (action==='withdraw' || action==='pass') content += '\n将撤销全队报名及邀请，释放队伍名额。';
    const confirmUnplayed=action==='finish' ? (this.data.unplayed||[]) : undefined;
    if(confirmUnplayed?.length){
      const labels=confirmUnplayed.map(id=>this.data.teams.find(t=>t.id===id)?.label);
      if(labels.some(name=>!name))return warn('队伍有变，请刷新后重新核对');
      content+='\n以下 '+labels.length+' 支已报名队伍未出场，确认不再安排对抗？\n'+labels.join('、');
    }
    if (action==='finish') content += '\n请先核对所有对抗已完成。结束后无法继续排阵或录分。';
    wx.showModal({
      title:actionText[action], content, confirmText:action==='accept' ? '同意加入' : confirmUnplayed?.length?'确认结赛':'确认',
      success:res=>{
        if (res.confirm) this.submit(this.path + '/' + action,{squad,confirmUnplayed,player:action==='remove'?player:undefined,
          waiver_agreed:action==='accept' && this.data.requireWaiver});
      },
    });
  },
  openPeople(e) {
    const {action,squad} = e.currentTarget.dataset;
    const team = this.data.teams.find(t=>t.id===squad);
    const club = team ? {id:team.club_id,name:team.club_name} : this.data.clubs[0];
    this.setData({editor:{type:'people', title:{create:'建队并指定领队',leader:'更换领队',invite:'邀请主战球员'}[action],
      action, squad:squad || null, club, name:'', q:'', options:[], selected:null}},()=>this.search());
  },
  setField(e) { this.setData({['editor.' + e.currentTarget.dataset.key]:e.detail.value}); },
  setClub(e) {
    this.setData({'editor.club':this.data.clubs[Number(e.detail.value)],'editor.q':''},()=>this.search());
  },
  async search() {
    const form = this.data.editor;
    const request = this.searchId = (this.searchId || 0)+1;
    this.setData({'editor.options':[],'editor.selected':null,'editor.searching':true});
    const key = form.action==='invite' ? 'squad=' + form.squad : 'club=' + form.club.id;
    try {
      const people = await api(this.path + '/candidates?' + key + '&q=' + encodeURIComponent(form.q.trim()));
      if (this.searchId===request && this.data.editor) this.setData({'editor.options':people.map(option)});
    } catch(e) { warn(e.message); }
    finally { if (this.searchId===request && this.data.editor) this.setData({'editor.searching':false}); }
  },
  choose(e) { this.setData({'editor.selected':this.data.editor.options[Number(e.detail.value)]}); },
  savePeople() {
    const form = this.data.editor;
    if (form.action==='create' && !form.name.trim()) return warn('请输入队伍名称');
    if (!form.selected) return warn('请选择一名球友');
    this.submit(this.path + '/' + form.action,{club:form.club.id,name:form.name.trim(),squad:form.squad,
      [form.action==='invite'?'player':'leader']:form.selected.id});
  },
  lineup(e) {
    const duel = this.data.duels.find(d=>d.id===Number(e.currentTarget.dataset.duel));
    const teams = this.data.available;
    const left = duel ? teams.find(t=>t.id===duel.squad_a_id) : teams[0];
    const right = duel ? teams.find(t=>t.id===duel.squad_b_id) : teams[1];
    const original = duel ? duel.rubbers.map(r=>({a:r.a,b:r.b,locked:r.status!=='scheduled'})) : [];
    this.updateLineup({type:'lineup',title:duel ? '调整出场阵容' : '安排团体对抗',
      duel:duel ? duel.id : null,original,left,right,count:duel ? duel.total_rubbers : 3,pairs:original});
  },
  setTeam(e) {
    const {side} = e.currentTarget.dataset;
    const form = this.data.editor;
    const other = side==='left' ? 'right' : 'left';
    const team = this.data.available[Number(e.detail.value)];
    if (team.id===form[other].id) form[other] = form[side];
    this.updateLineup({...form,[side]:team,pairs:[]});
  },
  setCount(e) { this.updateLineup({...this.data.editor,count:Number(e.currentTarget.dataset.n)}); },
  setPlayer(e) {
    const form = this.data.editor;
    const {side,idx} = e.currentTarget.dataset;
    const player = (side==='a'?form.left:form.right).members[Number(e.detail.value)];
    const pairs = form.pairs.map(p=>({...p}));
    const other = pairs.find(p=>p[side]===player.player_id);
    if (other && other.locked) return warn('该队员已有比分，不能换盘');
    if (other && !this.data.legacy) other[side] = pairs[idx][side];
    pairs[idx][side] = player.player_id;
    this.updateLineup({...form,pairs});
  },
  updateLineup(form) {
    let sumA = 0, sumB = 0;
    const pairs = Array.from({length:form.count},(_,idx)=>({...form.pairs[idx],idx}));
    for (const [side,team] of [['a',form.left],['b',form.right]]) {
      const used = new Set();
      for (const pair of pairs) {
        const player = team.members.find(p=>p.player_id===pair[side]) ||
          team.members.find(p=>!pairs.some(row=>row[side]===p.player_id)) ||
          (this.data.legacy && team.members[pair.idx % team.members.length]);
        pair[side] = player ? player.player_id : null;
        pair[side+'Text'] = player ? player.nickname + ' · ' + player.entry_rating : '人数不足';
        if (player && !used.has(player.player_id)) {
          used.add(player.player_id);
          if (side==='a') sumA += player.entry_rating;
          else sumB += player.entry_rating;
        }
      }
    }
    const cap = this.data.event.team_rating_cap;
    const invalid = pairs.some(p=>!p.a || !p.b) ? '出场人数不足，请改用三盘制' :
      cap && (sumA>cap || sumB>cap) ? '出场总分超过上限，请调整阵容' : '';
    this.setData({editor:{...form,pairs,sumA,sumB,invalid}});
  },
  saveLineup() {
    const {left,right,pairs,duel,original,invalid} = this.data.editor;
    if (invalid) return warn(invalid);
    if (this.data.legacy) return this.submit('events/' + this.id + '/team-matches',
      {club_a_id:left.id,club_b_id:right.id,total_rubbers:pairs.length,pairs:pairs.map(p=>({a:p.a,b:p.b}))});
    this.submit(this.path + '/schedule',{a:left.id,b:right.id,pairs:pairs.map(p=>({a:p.a,b:p.b})),duel,original});
  },
  adjudicate(e) {
    const {id,action}=e.currentTarget.dataset;
    const game=this.data.duels.reduce((rows,d)=>rows.concat(d.rubbers),[]).find(m=>m.id===id);
    if (!game) return warn('对阵有变化，请刷新');
    const candidates=['a','b'].map(side=>option(matchPlayer(game,side)));
    const current=game.judgment;
    if (action==='approve-judgment') {
      if (!current || !current.canApprove) return;
      const content=[current.caption,current.partialText,current.reason,current.winner+' 所在队获胜，本盘不计个人成绩。'].filter(Boolean).join('\n');
      return wx.showModal({title:'复核第 '+game.rubber_no+' 盘',content,confirmText:'确认裁定',
        success:r=>{if(r.confirm)this.submit(this.path+'/'+action,{matchId:id,expected:game.revision});}});
    }
    if (action==='judge' ? !game.canJudge : !current || !current.canReturn) return;
    this.setData({editor:{type:'judgment',action,title:action==='judge'?'第 '+game.rubber_no+' 盘 · 弃权或伤退':'退回本盘裁定',
      matchId:id,expected:game.revision,candidates,selected:null,kind:'',reason:'',partial:''}});
  },
  selectWithdrawn(e) {
    this.setData({'editor.selected':this.data.editor.candidates[Number(e.detail.value)]});
  },
  selectKind(e) { this.setData({'editor.kind':e.currentTarget.dataset.kind}); },
  saveJudgment() {
    const {action,matchId,expected,candidates,selected,kind,partial,reason}=this.data.editor;
    if (!reason.trim()) return warn('请填写原因');
    const body={matchId,expected,reason:reason.trim()};
    if (action==='return-judgment') return this.submit(this.path+'/'+action,body);
    if (!selected || !kind) return warn('请指定退出球员和退出情形');
    const scores=kind==='retired'?partial.trim().split(/[，,、\s]+/):[];
    if (scores.some(s=>!/^\d{1,4}[:：-]\d{1,4}$/.test(s))) return warn('请按左、右顺序填写真实局分，如 11:8 3:5');
    body.player=selected.id;
    body.kind=kind;
    body.partial=scores.map(s=>s.split(/[:：-]/).map(Number));
    const winner=candidates.find(p=>p.id!==selected.id);
    const content=[selected.label+' · '+rulingTypes[kind],rulingText(body),reason.trim(),
      winner.label+' 所在队获胜，不计个人成绩。',this.data.event.double_check?'还需另一位赛事管理员复核。':'确认后裁定生效。'].filter(Boolean).join('\n');
    wx.showModal({title:'核对退出方与胜方',content,confirmText:'提交裁定',
      success:r=>{if(r.confirm)this.submit(this.path+'/'+action,body);}});
  },
  score(e) {
    const {id,action} = e.currentTarget.dataset;
    const game = this.data.duels.reduce((rows,d)=>rows.concat(d.rubbers),[]).find(m=>m.id===id);
    this.setData({editor:{...scoreEditor(game,action),type:'score',reason:''}});
  },
  changeScore(e) {
    const {game,side} = e.currentTarget.dataset;
    this.setData({['editor.games['+game+'].scores['+side+']']:e.detail.value});
  },
  saveScore() {
    const form = this.data.editor;
    const data = {expected:form.expected};
    if (form.action==='correct' || form.action==='return-score') {
      if (!form.reason.trim()) return warn('请填写原因');
      data.reason = form.reason.trim();
    }
    if (form.games) {
      try { data.games = readScores(form.games); }
      catch (e) { return warn(e.message); }
    }
    this.submit(form.path,data);
  },
});
