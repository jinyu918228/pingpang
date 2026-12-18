const labels = {
  approve: '审核通过',
  reject: '退回修改',
  profile: '保存资料',
  publish: '发布比赛',
  autoPair: '智能排赛',
  pair: '手动排赛',
  join: '报名',
  leave: '已报名',
  report: '录入比分',
  confirm: '确认比分', void:'作废对阵',
  'return-score': '退回重录',
  'manual-exit': '弃权或伤退',
  'approve-exit': '复核通过裁定',
  'return-exit': '退回裁定',
  correct: '更正比分',
  createClub: '申请入驻俱乐部',
  awardQp: '颁发赛季分',
};

const states = {
  invited: '待确认',
  scheduled: '待开打',
  reported: '待确认',
  disputed: '有异议',
  confirmed: '已计分',
  void: '已取消',
};

const reviewLabels = {
  incomplete: '待补填参赛资料',
  pending: '参赛资料复核中',
  rejected: '资料被退回，请修改',
  approved: '已登记，可报名比赛',
};

const orgTypes = {
  venue:'实体球馆', club:'民间俱乐部', company:'企事业单位', association:'乒乓球协会', training:'培训机构', partner:'乒乓球协会',
};

const rewardLabels = {
  honor: '荣誉奖牌',
  supplies: '用球与练球券',
  tickets: '省市赛门票',
  sponsored_cash: '赞助奖金',
};

const friendlyTierMap = {
  T0: '馆内交流',
  T1: '周赛',
  T2: '月赛',
  T3: '城市赛',
  T4: '省赛',
  T5: '总决赛',
};

const friendlyDivMap = {
  '精英公开组 Open': '公开组（不限分数）',
  '高手组 U1900': '高手组（1600-1899分）',
  '进阶组 U1600': '进阶组（1300-1599分）',
  '新秀组 U1300': '新秀组（1299分以下）',
};

const friendlyDivShort = {
  all: '全部',
  '精英公开组 Open': '公开组',
  '高手组 U1900': '高手组',
  '进阶组 U1600': '进阶组',
  '新秀组 U1300': '新秀组',
};

const pad = n => String(n).padStart(2, '0');
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function stamp(value) {
  const d = new Date(new Date(value).getTime()+8*3600000);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}

function shortWhen(value) {
  const d = new Date(new Date(value).getTime()+8*3600000);
  return (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日 ' + weekdays[d.getUTCDay()] + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}

function friendlyConf(conf) {
  if (!conf) return '定级中';
  if (conf.code === 'stable') return '分值稳定';
  if (conf.code === 'dormant') return '久未参赛';
  return '定级中';
}

function decorateMatch(m, me) {
  const mine = Boolean(me && (m.a === me.id || m.b === me.id));
  const actions = m.actions || [];
  const delta = mine && m.status === 'confirmed' ? (me.id === m.a ? m.a_delta : m.b_delta) : null;
  const won = mine && m.status === 'confirmed' && m.games && m.games.length
    ? (m.games.filter(([a,b]) => a > b).length > m.games.length / 2) === (me.id === m.a)
    : null;
  const opponentName = mine ? (me.id === m.a ? m.b_name : m.a_name) : '';
  const exit=m.manual_exit;
  const exitState=exit && ((exit.kind==='absent'?'弃权':'伤退')+
    (m.status==='disputed'?' · 待复核':' · 不计分'));
  const scoreDisplay = (m.games || [])
    .map(g => {
      if (!mine || me.id === m.a) return g[0] + '-' + g[1];
      return g[1] + '-' + g[0];
    })
    .join(', ');

  return {
    ...m,
    mine,
    won,
    opponentName,
    actions,
    state: exitState || (m.event_tier==='T0' && m.status==='confirmed' ? '已确认 · 练习' : states[m.status] || m.status),
    when: shortWhen(m.starts_at),
    tierDisplay: friendlyTierMap[m.event_tier] || '认证赛',
    score: (exit?.partial || m.games || []).map(g => g.join(':')).join('  '),
    scoreDisplay,
    deltaNum: delta,
    deltaText: delta !== null ? (delta >= 0 ? '+' : '') + delta : '',
  };
}

const field = (key, label, kind = 'text', value = '') => ({ key, label, kind, value });
const select = (key, label, options) => ({ key, label, options, value: '', display: '' });

function schedule(prefix, label, at) {
  const [day, time] = stamp(at).split(' ');
  return [field(prefix + 'Day', label + '日期', 'date', day), field(prefix + 'Time', label + '时间', 'time', time)];
}

function instant(data, key) {
  const [y, m, d] = data[key + 'Day'].split('-').map(Number);
  const [h, min] = data[key + 'Time'].split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, h-8, min)).toISOString();
}

function scoreEditor(match, action) {
  const summary = [(match.table_no ? match.table_no + ' 号台 · ' : '') + match.event_title + ' · #' + match.id, match.a_name + ' 对阵 ' + match.b_name];
  if (match.reporter_name) summary.push('录分人 · '+match.reporter_name+' '+(match.reporter_number||''));
  if (match.a && match.b && match.event_id && match.aBib==null) {
    const bib=id=>(id===match.a?match.a_alias:match.b_alias)||match.event_id+'-'+String(id).padStart(3,'0');
    if(!match.a_alias || !match.b_alias) summary.push('参赛号 '+bib(match.a)+' 对 '+bib(match.b));
    if(action==='confirm' && match.games) {
      const aWins=match.games.filter(g=>g[0]>g[1]).length;
      summary.push('胜者 · '+(aWins>match.games.length/2?match.a_name+(match.a_alias?'':' '+bib(match.a)):match.b_name+(match.b_alias?'':' '+bib(match.b))));
    }
  }
  if (match.score) summary.push((action === 'correct' ? '原比分：' : '比分：') + match.score);
  if (action.endsWith('-exit')) {
    let fields=[];
    if(action==='manual-exit') {
      summary.push('开打后中止请按左右顺序填写实际局分，弃权留空。请勿填写病情或联系方式。');
      const player=side=>({id:match[side],nickname:match[side+'_name']+(match[side+'_alias']?'':' · QT-'+String(match[side]).padStart(8,'0'))});
      fields=[select('player','退出方',[player('a'),player('b')]),
        select('kind','退出类型',[{id:'absent',nickname:'赛前弃权'},{id:'retired',nickname:'比赛中伤退'}]),
        {...field('partial','实际局分（伤退必填）'),optional:true,placeholder:'例如 11:8 3:5'},
        field('reason','裁定原因（150 字以内）')];
    } else {
      const exit=match.manual_exit;
      const side=exit.player===match.a?'a':'b';
      summary.push('退出方 · '+(match[side+'_alias']?'':'QT-'+String(exit.player).padStart(8,'0')+' · ')+match[side+'_name']+' · '+match.state,'裁定原因 · '+exit.reason);
      if(action==='return-exit') fields=[field('reason','退回原因（150 字以内）')];
    }
    summary.push(action==='return-exit'?'退回后重新记分或裁定。':'裁定生效后，不计个人胜负或水平分。');
    return {action,summary,expected:match.revision,title:labels[action],path:'matches/'+match.id+'/'+action,fields,games:null};
  }
  return {
    action, summary, expected:match.revision,
    title: labels[action],
    path: 'matches/' + match.id + '/' + action,
    fields:action==='void'?[field('reason','作废原因')]: action === 'correct' ? [field('reason', '更正原因（必填）')] : [],
    matchNames: [match.a_name, match.b_name],
    games: ['confirm','return-score','void'].includes(action) ? null : Array.from({ length: match.best_of === 5 ? 5 : 3 }, (_, i) => ({
      number: i + 1,
      scores: ((match.games && match.games[i]) || ['', '']).map(String),
    })),
  };
}

function readExit(data) {
  if(data.kind==='absent' && data.partial) throw new Error('赛前弃权请留空局分');
  if(data.kind==='retired' && !data.partial) throw new Error('伤退请填写实际局分');
  data.player=Number(data.player);
  data.partial=data.partial ? data.partial.split(/[，,、\s]+/).map(pair=>{
    if (!/^\d{1,4}[:：]\d{1,4}$/.test(pair)) throw new Error('请用 11:8 3:5 这样的格式填写实际局分');
    return pair.split(/[:：]/).map(Number);
  }) : [];
}

function readScores(games) {
  const minReq = games.length === 5 ? 3 : 2;
  return games
    .map(g => g.scores)
    .filter(([a, b], i) => i < minReq || a !== '' || b !== '')
    .map(([a, b], i) => {
      if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) throw new Error('请把第 ' + (i + 1) + ' 局双方比分填完整');
      return [Number(a), Number(b)];
    });
}

module.exports = {
  scoreEditor, readScores, readExit,
  labels,
  states,
  reviewLabels,
  orgTypes,
  rewardLabels,
  friendlyTierMap,
  friendlyDivMap,
  friendlyDivShort,
  stamp,
  shortWhen,
  friendlyConf,
  decorateMatch,
  field,
  select,
  schedule,
  instant,
};
