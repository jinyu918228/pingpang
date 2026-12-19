const api = require('../../api');
const theme = require('../../theme');
const { shortWhen } = require('../../utils');

const options = {
  mode: [['group','小组循环 ＋ 淘汰'],['league','大循环'],['knockout','单淘汰']],
  pairing: [['snake','蛇形分组'],['seed','种子分散后抽签'],['random','随机抽签']],
  bracket: [['ranked','按名次分档抽签'],['fixed','固定交叉'],['random','完全随机']],
  bye: [['first','小组第一优先'],['rating','水平分优先'],['random','全员随机'],['fixed','固定轮空位置']],
  tie: [['play','单局循环加赛，再同分抽签'],['draw','公开抽签']],
};
const titles = { mode:'比赛形式',pairing:'分配方式',bracket:'淘汰对阵',bye:'轮空安排',tie:'完全同分',
  tables:'可用球台数', minutes:'每场预计分钟', window:'计划总分钟',groups:'分组数（0 为推荐）',advance:'每组晋级人数',
  avoid:'尽量同馆回避', bronze:'设置季军赛' };
const initial = {mode:'group',pairing:'snake',bracket:'ranked',bye:'first',tie:'play',tables:4,minutes:15,window:240,
  groups:0,advance:2,avoid:true,bronze:false};
const labels = { group:'循环赛',tie:'单局加赛',ko:'淘汰赛' };
const groupName = g => g<26 ? String.fromCharCode(65+g)+' 组' : '第 '+(g+1)+' 组';
function fields(config) {
  const keys=['mode','tables','minutes','window'];
  if (config.mode==='group') keys.push('groups','advance','pairing','avoid','bracket');
  if (config.mode!=='league') keys.push('bye','bronze');
  if (config.mode!=='knockout') keys.push('tie');
  return keys.map(key=>{
    let choices=options[key];
    if (key==='bye') choices=choices.filter(([code])=>config.mode==='knockout'?['rating','random'].includes(code):
      config.bracket==='fixed'?code==='fixed':code!=='fixed');
    const value=config[key];
    const index=choices ? Math.max(0,choices.findIndex(t=>t[0]===value)) : 0;
    return {key,title:titles[key],kind:choices?'picker':typeof value==='boolean'?'switch':'number',value,index,
      choices:choices?choices.map(([code,name])=>({code,name})):[],display:choices?choices[index][1]:value};
  });
}

function showGame(m,names) {
  const pair=names[m.a]+'  对  '+names[m.b];
  const result=m.games?.length?m.games:m.partial||[];
  const score=result.map(g=>g.join(' : ')).join('  ');
  const state=m.private?'交流练习':m.withdrawn_player ? names[m.withdrawn_player]+' 弃权'+(m.reason?' · '+m.reason:'') :
    m.skip ? '退赛免打' : m.win ? '胜者 '+names[m.win] : m.reported || m.status==='reported'?'待核对':'待比赛';
  return {...m,pair,score,state,an:names[m.a],bn:names[m.b]};
}

function decorate(page) {
  const names={};
  page.roster.forEach(p=>{
    p.title=p.anonymous?p.name:page.event.id+'-'+String(p.id).padStart(3,'0')+' '+p.name;
    names[p.id]=p.title;
  });
  const my=page.roster.find(p=>p.id===page.meId);
  page.myAlias=my&&my.anonymous?my.name:'';
  page.enrolled=!!my;
  page.signed=Boolean(my&&my.checked);
  page.start=shortWhen(page.event.starts_at);
  page.early=Date.parse(page.event.starts_at)>Date.now();
  page.mode=page.config?options.mode.find(t=>t[0]===page.config.mode)[1]:'尚未配置';
  page.canEdit=!page.cancelled&&!page.ended&&!page.wave&&page.manager;
  page.canCheck=!page.cancelled&&!page.ended&&page.phase==='open';
  page.active=page.phase==='playing'&&!page.cancelled&&!page.ended;
  page.stageName=labels[page.stage]||'';
  page.nextLabel={wave:'安排下一批',ko:'生成下一轮淘汰对阵',tie:'安排同分加赛',finish:'确认结赛并发放赛季分'}[page.action]||'';
  if (page.action==='finish'&&page.event.tier==='T0') page.nextLabel='确认结束交流赛';
  page.groups=(page.groups||[]).map((g,i)=>({title:groupName(i),text:g.map(id=>names[id]).join('、')}));
  page.ranks=(page.ranks||[]).map((g,i)=>({title:groupName(i),players:g.map(p=>({...p,name:names[p.id]}))}));
  page.groups.forEach((g,i)=>{g.players=page.ranks[i]?page.ranks[i].players:[];});
  page.byeText=(page.byes||[]).map(id=>names[id]).join('、');
  page.lotText=(page.lots||[]).map(l=>groupName(l.group)+' · '+l.order.map(id=>names[id]).join(' → ')).join('；');
  page.games=(page.games||[]).map(m=>showGame(m,names));
  page.history=[...(page.history||[]),...(page.extra||[])].map(m=>showGame(m,names));
  page.standings=(page.standings||[]).map(p=>({...p,name:names[p.id],rankText:p.withdrawn?'退赛':p.rank?'第 '+p.rank+' 名':'小组赛',
    deltaText:p.delta==null?'':(p.delta>0?'+':'')+p.delta}));
  page.upcoming=(page.upcoming||[]).map(m=>showGame(m,names));
  page.upNext=page.upcoming.find(m=>m.a===page.meId||m.b===page.meId)||null;
  return page;
}

Page({
  data:{loading:true, page:null, busy:false, error:'', config:null, fields:[], editing:false, preview:null,
    judge:null, historyOpen:false, scheduleOpen:false, largeFont:false},
  onLoad(options) {
    this.path='draw/'+Number(options.eventId);
    const mode=['group','league','knockout'].includes(options.mode)?options.mode:'group';
    this.initial={...initial,mode,tables:Number(options.tables)||initial.tables,bye:mode==='knockout'?'random':'first'};
  },
  onShow() {theme.apply(this);this.refresh();},
  onHide() {
    this.revision=(this.revision||0)+1;
    this.setData({page:null,preview:null,judge:null,loading:true});
  },
  onPullDownRefresh() {this.refresh().finally(()=>wx.stopPullDownRefresh());},
  async refresh() {
    const revision=(this.revision||0)+1;
    this.revision=revision;
    try {
      const page=decorate(await api(this.path));
      if (this.revision!==revision) return;
      const config=page.config||this.initial||initial;
      this.setData({page,config,fields:fields(config),loading:false,error:'',editing:page.canEdit&&(!page.config||!page.roster.length),
        judge:null,preview:null,reason:''});
    } catch(error) {
      if (this.revision===revision) this.setData({page:null,preview:null,judge:null,loading:false,error:error.message});
    }
  },
  toggleSettings(){
    if(this.data.busy)return;
    const config=this.data.page.config||this.initial||initial;
    this.setData({editing:!this.data.editing,config,fields:fields(config),preview:null,reason:'',error:''});
  },
  input(e) {
    const key=e.currentTarget.dataset.key;
    const value=e.detail.value;
    const config={...this.data.config,[key]:value};
    const field=this.data.fields.find(f=>f.key===key);
    if (field.kind==='picker') config[key]=field.choices[Number(value)].code;
    if (config.mode==='knockout' && !['rating','random'].includes(config.bye)) config.bye='random';
    if (config.mode==='group'&&config.bracket==='fixed'&&config.bye!=='fixed') {
      const previous=this.data.config;
      return wx.showModal({title:'固定交叉将锁定轮空位置',content:'原轮空方式将不再适用。是否同步改用固定轮空位置？',
        success:r=>{
          if(!this.data.editing||previous!==this.data.config)return;
          const next=r.confirm?{...config,bye:'fixed'}:this.data.config;
          this.setData({config:next,fields:fields(next),preview:null});
        }});
    }
    if (config.mode==='group'&&config.bracket==='fixed') config.bye='fixed';
    else if (config.bye==='fixed') config.bye='first';
    if (config.mode==='league') config.bronze=false;
    this.setData({config,fields:fields(config),preview:null,error:''});
  },
  async send(action,payload={}) {
    if (this.data.busy || !this.data.page) return;
    const revision=this.revision;
    this.setData({busy:true,error:'',...(action==='preview'?{preview:null}:{})});
    try {
      const response=await api(this.path+'/'+action,this.data.page.manager?{rev:this.data.page.rev,...payload}:payload);
      if (!this.data.page) return;
      if(action==='preview') {
        if (revision!==this.revision) return;
        const names={};
        this.data.page.roster.forEach(p=>{names[p.id]=p.title;});
        const ids=[...response.groups.flat(),...response.byes,...response.fixtures.flatMap(m=>[m.a,m.b])];
        if(response.rev!==this.data.page.rev || ids.some(id=>id!=null&&!names[id]))
          throw new Error('名单或赛制已变化，请刷新后重新核对');
        const s=response.summary;
        response.end=shortWhen(new Date(this.data.page.event.starts_at).getTime()+s.minutes*60000);
        response.groups=response.groups.map((g,i)=>({title:groupName(i),text:g.map(id=>names[id]).join('、')}));
        response.byes=response.byes.map(id=>names[id]).join('、');
        response.fixtures=response.fixtures.map(m=>showGame(m,names));
        response.sizeText=s.sizes.join(' / ');
        this.setData({preview:response,scheduleOpen:false});
      } else {
        await this.refresh();
        if (!this.data.error) wx.showToast({title:action==='finish'?'已结赛':'已更新',icon:'success'});
      }
    } catch(error) {
      if (!this.data.page) return;
      this.setData({error:error.message});
      wx.showModal({title:'操作未完成',content:error.message,showCancel:false});
    } finally {this.setData({busy:false});}
  },
  reasonInput(e){this.setData({reason:e.detail.value});},
  configure(){
    const {page,config,reason}=this.data;
    if (!page.config) return this.send('configure',{config});
    const changes=fields(config).filter(f=>String(f.value)!==String(page.config[f.key])).map(f=>{
      const old=fields(page.config).find(k=>k.key===f.key);
      const text=v=>v.kind==='switch'?(v.value?'是':'否'):v.display;
      return f.title+' '+(old?text(old):'无')+' → '+text(f);
    });
    if (!changes.length) {this.toggleSettings();return;}
    wx.showModal({title:'核对变更并通知球员',content:changes.join('\n'),success:r=>{
      if(r.confirm)this.send('configure',{config,reason});
    }});
  },
  preview(){return this.send('preview');},
  sign(e) {
    const {id,checked}=e.currentTarget.dataset;
    const payload={cancel:Boolean(checked)};
    if (this.data.page?.manager) payload.playerId=id;
    return this.send('check-in',payload);
  },
  confirm(e) {
    const {page,preview}=this.data;
    const start=e.currentTarget.dataset.start;
    const action=start?'start':page.action==='finish'?'finish':'advance';
    const title=start?'确认锁定名单':page.nextLabel;
    const content=start?'仅 '+preview.count+' 名已签到球员参赛，锁定后不能修改赛制和名单。':
      action==='finish'?'请核对名次和积分。确认后关闭赛事，按成绩单一次性结算。':'本批赛果将用于后续对阵。请先核对比分。';
    wx.showModal({title,content,success:r=>{if(r.confirm)this.send(action,{rev:start?preview.rev:page.rev});}});
  },
  score(){
    wx.setStorageSync('draw-focus-event',this.data.page.event.id);
    wx.switchTab({url:'/pages/events/index'});
  },
  openJudge(e) {
    const {page}=this.data;
    const m=page.games[Number(e.currentTarget.dataset.index)];
    const report=m.reported;
    const playerId=report?.playerId??e.currentTarget.dataset.id;
    const tie=page.stage==='tie';
    const score=report?.score||['',''];
    this.setData({judge:{title:tie&&!playerId?m.pair:'确认 '+(m.a===playerId?m.an:m.bn)+' 弃权',tie,table:m.table_no,matchId:m.match,
      rev:page.rev,a:score[0],b:score[1],pending:!!report,playerId,reason:report?.reason||'',
      partial:(report?.partial||[]).map(pair=>pair.join(':')).join(' '),
      own:!!report&&report.by===page.meId,conflict:!!report&&[m.a,m.b].includes(report.by)}});
  },
  judgeInput(e){this.setData({['judge.'+e.currentTarget.dataset.key]:e.detail.value});},
  cancelJudge(){this.setData({judge:null,error:''});},
  returnJudge() {
    const j=this.data.judge;
    if(!j?.pending)return;
    wx.showModal({title:'退回重录',content:'第 '+j.table+' 台的本次记录将撤回，重录后需重新复核。',success:r=>{
      if(r.confirm)this.send('judge',{rev:j.rev,table:j.table,returnReport:true});
    }});
  },
  submitJudge() {
    const j=this.data.judge;
    if(!j||j.own||j.conflict)return;
    const payload={rev:j.rev,table:j.table,playerId:j.playerId,matchId:j.matchId};
    if(j.tie&&!j.playerId) {
      if (j.a===''||j.b==='') return wx.showToast({title:'请填写双方比分',icon:'none'});
      payload.score=[Number(j.a),Number(j.b)];
    } else {
      payload.reason=j.reason;
      if(j.partial.trim()) payload.partial=j.partial.trim().split(/[，,、\s]+/).map(x=>x.split(/[:：-]/).map(Number));
    }
    const message=j.tie?(j.playerId?'本局判对方胜，未打完的比分不计入排名。':'')+'本次只判断并列名次，不发放水平分。':'循环赛中弃权者退出循环排名，淘汰赛中对手晋级，弃权局不计水平分。';
    const review=this.data.page.doubleCheck&&!j.pending?'提交后须由另一位未参赛的管理员复核。':'';
    wx.showModal({title:j.title,content:message+review,success:r=>{
      if(r.confirm)this.send('judge',payload);
    }});
  },
  toggleHistory(){this.setData({historyOpen:!this.data.historyOpen});},
  toggleSchedule(){this.setData({scheduleOpen:!this.data.scheduleOpen});}
});
