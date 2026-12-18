const $ = id => document.getElementById(id);
const view = $('view');
const dialog = $('dialog');
const form = $('action-form');
const escape = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const time = value => format.format(new Date(value));
const signed = value => (value > 0 ? `+${value}` : String(value));

const matchStatuses = {
  invited: '待确认',
  scheduled: '待比赛',
  reported: '待确认比分',
  disputed: '有异议',
  confirmed: '已计分',
  void: '已取消',
};
const reviewLabels = {
  incomplete: '待完善资料',
  pending: '参赛资料复核中',
  rejected: '资料被退回，请修改',
  approved: '已登记，可报名',
};
const orgTypeLabels = {
  venue: '认证球馆',
  club: '民间球队',
  partner: '城市协会',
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
  '精英公开组 Open': '公开组',
  '高手组 U1900': '高手组',
  '进阶组 U1600': '进阶组',
  '新秀组 U1300': '新秀组',
};
const friendlyConf = conf => {
  if (!conf) return '定级中';
  if (conf.code === 'stable') return '分值稳定';
  if (conf.code === 'dormant') return '久未参赛';
  return '定级中';
};

let state = {
  meta: null,
  me: null,
  events: [],
  matches: [],
  teamMatches: [],
  clubs: [],
  calibration: [],
  rankings: { qr: [], qp: [], tracks: [], cities: [], season: null },
  reviews: [],
  playerCard: null,
  rankMode: 'qr',
  rankTrack: 'all',
  rankCity: 'all',
  eventTier: 'all',
  eventFormat: 'all',
};
let runForm;
let noticeTimer;
let loadVersion = 0;

function initPrefs() {
  const font = localStorage.getItem('qiutai-font') || 'standard';
  document.documentElement.setAttribute('data-font', font);
  $('font-toggle').textContent = font === 'large' ? '字号：大字' : '字号：标准';
}
function toggleFont() {
  const cur = document.documentElement.getAttribute('data-font') || 'standard';
  const next = cur === 'large' ? 'standard' : 'large';
  localStorage.setItem('qiutai-font', next);
  document.documentElement.setAttribute('data-font', next);
  $('font-toggle').textContent = next === 'large' ? '字号：大字' : '字号：标准';
}

async function api(path, data) {
  const response = await fetch(
    '/api/' + path,
    data === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败');
  return result;
}

function notify(message) {
  $('notice').textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($('notice').textContent = ''), 4000);
}

function widthClass(ratio) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  if (pct >= 100) return 'w-100';
  if (pct >= 85) return 'w-90';
  if (pct >= 70) return 'w-75';
  if (pct >= 55) return 'w-60';
  if (pct >= 45) return 'w-50';
  if (pct >= 35) return 'w-40';
  if (pct >= 20) return 'w-25';
  if (pct > 0) return 'w-15';
  return 'w-0';
}

const button = (label, action, id = '', extra = '', variant = 'secondary') =>
  `<button type="button" data-action="${action}" data-id="${id}" data-extra="${escape(extra)}" class="${variant}">${label}</button>`;
const empty = message => `<div class="empty">${message}</div>`;
const playerLink = (id, name) => `<a href="#player/${id}">${escape(name)}</a>`;
const heading = (title, action = '', level = 'h2') =>
  `<div class="heading"><${level}>${title}</${level}><div>${action}</div></div>`;

async function refresh() {
  const version = ++loadVersion;
  const [page, id] = (location.hash.slice(1) || 'events').split('/');
  try {
    const rankQuery = `rankings?track=${encodeURIComponent(state.rankTrack)}&city=${encodeURIComponent(state.rankCity)}`;
    const [meta, me, events, matches, teamMatches, clubs, rankings] = await Promise.all([
      state.meta ? Promise.resolve(state.meta) : api('meta'),
      api('me'),
      api('events'),
      api('matches'),
      api('team-matches'),
      api('clubs'),
      api(rankQuery),
    ]);
    const reviews = me?.isPlatformAdmin && (page === 'reviews' || page === 'profile') ? await api('reviews') : [];
    const clubRequests = me && page === 'profile' ? await api('club-requests') : [];
    const calibration = page === 'clubs' ? await api('calibration') : state.calibration;
    let playerCard = null;
    if (page === 'player' && id) playerCard = await api(`players/${Number(id)}`).catch(() => null);
    else if (page === 'profile' && me) playerCard = await api('me/card').catch(() => null);

    if (version !== loadVersion) return;
    state = { ...state, meta, me, events, matches, teamMatches, clubs, rankings, reviews, calibration, playerCard, clubRequests };
    render();
  } catch (error) {
    if (version === loadVersion) {
      view.innerHTML = `<div class="empty">${escape(error.message)}<div class="actions" style="justify-content:center">${button('重新加载', 'reload')}</div></div>`;
    }
  } finally {
    if (version === loadVersion) view.removeAttribute('aria-busy');
  }
}

function eventCard(event) {
  const { me } = state;
  const live = event.opened_at && !event.ended_at;
  const open = live || (!event.ended_at && Date.parse(event.deadline) > Date.now());
  const full = event.enrolled >= event.capacity;
  const canManage = me && (me.isPlatformAdmin || me.role === 'city_partner' || (me.managedClubIds || []).includes(event.club_id));

  let playerAction = '';
  if (live && event.joined) {
    playerAction = event.checked_in ? button('暂停排队','pause',event.id) : button('到场签到','check-in',event.id);
  } else if (open && event.joined) playerAction = button('已报名 · 退赛', 'leave', event.id, '', 'secondary btn-block');
  else if (open && !full && me && me.review_status !== 'approved') playerAction = button(reviewLabels[me.review_status], 'go-profile', '', '', 'secondary btn-block');
  else if (open && !full) {
    if (me && event.eligible === false) playerAction = '<button type="button" class="secondary btn-block" disabled>核定分不符该组别</button>';
    else playerAction = button(live ? '报名并签到' : '报名参赛', 'join', event.id, '', 'btn-block');
  }

  let adminDrawer = '';
  if (live && canManage) {
    adminDrawer = '<p>在小程序赛事页调整球台、处理缺席或结束比赛。</p>';
  } else if (event.ended_at && canManage && event.tier !== 'T0') {
    adminDrawer = button('颁发赛季分','award-qp',event.id);
  } else if (!event.ended_at && !open && canManage) {
    const adminBtns = event.format === 'team'
      ? [button('安排团体对抗', 'team-match', event.id, '', 'sm'), button('颁发赛季分', 'award-qp', event.id, '', 'secondary sm')]
      : [button('智能排赛', 'auto-pair', event.id, '', 'sm'), button('手动排赛', 'pair', event.id, '', 'secondary sm'), button('颁发赛季分', 'award-qp', event.id, '', 'secondary sm')];
    adminDrawer = `<details class="admin-drawer"><summary>赛务操作（排赛 / 颁分）</summary><div class="actions">${adminBtns.join('')}</div></details>`;
  }

  const tierText = friendlyTierMap[event.tier] || event.tier;
  const divText = friendlyDivMap[event.division] || event.division;
  const ratio = event.capacity ? event.enrolled / event.capacity : 0;
  const statusTag = live ? '随到随打' : event.ended_at ? '已结束' : event.joined ? '已报名' : open ? (full ? '名额已满' : '可报名') : '已截止';
  const tagCls = event.joined ? 'green' : open ? (full ? 'amber' : 'blue') : '';

  return `<article class="card">
    <div class="card-head">
      <h3>${escape(event.title)}</h3>
      <span class="badge ${tagCls}">${statusTag}</span>
    </div>
    <p class="ev-when">${time(event.opened_at || event.starts_at)} · ${escape(event.venue)}</p>
    <p>${escape(tierText)} · ${escape(divText)}${event.team_rating_cap ? `（团队上限 ${event.team_rating_cap}）` : ''}</p>
    <p>赛务费 ¥${event.fee_yuan} · ${escape(rewardLabels[event.reward_type] || '用球与练球券')}</p>
    ${me && event.eligible === false && !event.joined ? `<div class="warn-note">${escape(event.ineligibleReason || '当前核定分不符合本组别')}</div>` : ''}
    <div class="progress"><span class="${widthClass(ratio)}"></span></div>
    <p>已报 <strong>${event.enrolled}/${event.capacity}</strong> 人 · ${live ? event.table_count + ' 台 · 已签到 ' + event.ready_count + ' 人' : event.ended_at ? '已结束' : '截止 ' + time(event.deadline)}</p>
    ${playerAction ? `<div class="actions">${playerAction}</div>` : ''}
    ${adminDrawer}
  </article>`;
}

function matchCard(match, profileId) {
  const { me } = state;
  const canManage = me && (me.isPlatformAdmin || me.role === 'city_partner' || (me.managedClubIds || []).includes(match.event_club_id));
  const actions = [];
  if (canManage && match.event_id) {
    if (match.status === 'scheduled') actions.push(button('录入比分', 'report', match.id, '', 'sm'));
    if (match.status === 'reported') actions.push(button('确认计分', 'confirm', match.id, '', 'sm'));
    if (match.status === 'confirmed') actions.push(button('更正比分', 'correct', match.id, '', 'secondary sm'));
  }
  const delta = profileId === match.a ? match.a_delta : profileId === match.b ? match.b_delta : null;
  const games = match.games?.map(([a, b]) => `${a}:${b}`).join(' ');
  return `<article class="card">
    <div class="card-head">
      <h3>${match.table_no ? match.table_no + ' 号台 · ' : ''}${playerLink(match.a, match.a_name)} 对阵 ${playerLink(match.b, match.b_name)}</h3>
      <span class="badge">${matchStatuses[match.status] || match.status}</span>
    </div>
    <p>${escape(friendlyTierMap[match.event_tier] || '认证赛')} · ${time(match.starts_at)} · ${escape(match.venue)}</p>
    ${games ? `<p class="score">比分：${games}</p>` : ''}
    ${delta != null ? `<p class="${delta >= 0 ? 'delta-pos' : 'delta-neg'}">水平分：${signed(delta)} 分${match.repeat_factor < 1 ? `（熟人系数 ${match.repeat_factor}）` : ''}</p>` : ''}
    ${actions.length ? `<div class="actions">${actions.join('')}</div>` : ''}
  </article>`;
}

function teamMatchCard(tm) {
  return `<article class="card">
    <div class="card-head">
      <h3>${escape(tm.club_a_name)} ${tm.club_a_wins} : ${tm.club_b_wins} ${escape(tm.club_b_name)}</h3>
      <span class="badge ${tm.status === 'confirmed' ? 'green' : 'amber'}">${tm.status === 'confirmed' ? '已计分' : '进行中'}</span>
    </div>
    <p>${escape(tm.event_title)} · ${tm.total_rubbers} 盘制</p>
  </article>`;
}

function renderEventsPage() {
  const { me, events, matches, teamMatches, meta } = state;
  const canPublish = me && (me.isPlatformAdmin || (me.managedClubIds || []).length > 0 || me.role === 'city_partner');
  const filteredEvents = events.filter(e => {
    if (state.eventTier !== 'all' && e.tier !== state.eventTier) return false;
    if (state.eventFormat !== 'all' && e.format !== state.eventFormat) return false;
    return true;
  });

  const stripHtml = me
    ? `<section class="status-strip">
        <div>
          <div class="status-title">${escape(me.nickname)}<span class="status-score">${me.rating} 分</span><span class="badge">${escape(me.level)}</span></div>
          <div class="status-sub">${escape(meta?.season?.name || '2026 春夏赛季')} · 赛季总分 ${me.seasonQp} 分</div>
        </div>
        <div class="actions" style="margin-top:0">
          ${me.isPlatformAdmin ? button(`异常资料复核 (${state.reviews.length})`, 'go-reviews', '', '', 'secondary sm') : ''}
          ${button('个人战绩', 'go-profile', '', '', 'secondary sm')}
        </div>
      </section>`
    : `<section class="status-strip">
        <div>
          <div class="status-title">球台赛事管理台</div>
          <div class="status-sub">普通球友报名请用微信小程序；馆长与管理员可在此账号登录后台。</div>
        </div>
        <div class="actions" style="margin-top:0">${button('手机号登录', 'login', '', '', 'sm')}</div>
      </section>`;

  const tiers = [
    ['all', '全部'],
    ['T1', '周赛'],
    ['T2', '月赛'],
    ['T3', '城市赛'],
    ['T4', '省赛'],
    ['T0', '馆内交流'],
  ];
  const tierChips = tiers
    .map(([code, label]) => `<button type="button" data-action="filter-tier" data-extra="${code}" class="chip ${state.eventTier === code ? 'active' : ''}">${label}</button>`)
    .join('');

  return `${stripHtml}
  ${heading('近期赛事', canPublish ? button('+ 发布新比赛', 'create-event', '', '', '') : '')}
  <div class="toolbar">
    <div class="chip-row">${tierChips}</div>
    <div class="seg">
      <button type="button" data-action="filter-format" data-extra="all" class="${state.eventFormat === 'all' ? 'active' : ''}">全部</button>
      <button type="button" data-action="filter-format" data-extra="singles" class="${state.eventFormat === 'singles' ? 'active' : ''}">单打</button>
      <button type="button" data-action="filter-format" data-extra="team" class="${state.eventFormat === 'team' ? 'active' : ''}">团体</button>
    </div>
  </div>
  ${filteredEvents.length ? `<div class="grid">${filteredEvents.map(eventCard).join('')}</div>` : empty('暂无符合条件的赛事')}

  ${teamMatches.length ? `${heading('团体对抗赛')}<div class="grid">${teamMatches.map(teamMatchCard).join('')}</div>` : ''}
  ${heading('近期对阵与比分')}
  ${matches.length ? `<div class="grid">${matches.map(m => matchCard(m, me?.id)).join('')}</div>` : empty('暂无对阵记录')}`;
}

function renderRankingsPage() {
  const { rankings, rankMode, rankTrack, rankCity, me } = state;
  const list = rankMode === 'qr' ? rankings.qr : rankings.qp;
  const trackBtns = ['all', ...(rankings.tracks || [])]
    .map(tr => `<button type="button" data-action="rank-track" data-extra="${escape(tr)}" class="chip ${rankTrack === tr ? 'active' : ''}">${tr === 'all' ? '全部' : escape(friendlyDivShort[tr] || tr)}</button>`)
    .join('');
  const cityOpts = ['all', ...(rankings.cities || [])]
    .map(c => `<option value="${escape(c)}" ${rankCity === c ? 'selected' : ''}>${c === 'all' ? '全部城市' : escape(c)}</option>`)
    .join('');

  const listHtml = list.length
    ? `<div class="rank-list">${list
        .map(p => {
          const topCls = p.rank <= 3 ? ' top' : '';
          const mineNote = me?.id === p.id ? '（我）' : '';
          return rankMode === 'qr'
            ? `<div class="rank-row${topCls}">
                <div class="rank-left">
                  <div class="rank-num">${p.rank}</div>
                  <div>
                    <div class="rank-name">${playerLink(p.id, p.nickname + mineNote)} <span class="badge">${escape(p.level)}</span></div>
                    <div class="rank-meta">${escape(p.club_name || '自由球友')} · ${escape(p.city || '—')} · ${p.wins}胜 ${p.played - p.wins}负</div>
                  </div>
                </div>
                <div class="rank-score">${p.rating} 分</div>
              </div>`
            : `<div class="rank-row${topCls}">
                <div class="rank-left">
                  <div class="rank-num">${p.rank}</div>
                  <div>
                    <div class="rank-name">${playerLink(p.id, p.nickname + mineNote)} ${p.champions ? `<span class="badge amber">${p.champions}冠</span>` : ''}</div>
                    <div class="rank-meta">${escape(friendlyDivShort[p.track] || p.track)} · ${escape(p.club_name || '自由球友')} · 计入 ${p.eventsCounted} 站</div>
                  </div>
                </div>
                <div class="rank-score qp">${p.seasonQp} 分</div>
              </div>`;
        })
        .join('')}</div>`
    : empty('暂无上榜球友');

  return `${heading('积分排行榜', `<span class="badge blue">${escape(rankings.season?.name || '2026 春夏赛季')}</span>`, 'h1')}
  <div class="toolbar">
    <div class="seg">
      <button type="button" data-action="rank-mode" data-extra="qr" class="${rankMode === 'qr' ? 'active' : ''}">实力榜</button>
      <button type="button" data-action="rank-mode" data-extra="qp" class="${rankMode === 'qp' ? 'active' : ''}">赛季榜</button>
    </div>
    <select id="rank-city-select" style="width:auto;min-width:140px">${cityOpts}</select>
  </div>
  <div class="toolbar"><div class="chip-row">${trackBtns}</div></div>
  ${listHtml}`;
}

function renderClubsPage() {
  const { clubs, calibration, me } = state;
  const clubCards = clubs.length
    ? `<div class="grid">${clubs
        .map(c => {
          const actions = [];
          if (me && me.club_id !== c.id) actions.push(button('申请加入', 'bind-club', c.id, '', 'secondary btn-block'));
          if (me?.isPlatformAdmin) actions.push(button('信用处理', 'penalize-club', c.id, '', 'secondary sm'));
          return `<article class="card">
            <div class="card-head">
              <h3>${escape(c.name)}</h3>
              <span class="badge ${me?.club_id === c.id ? 'green' : c.suspended ? 'red' : ''}">${me?.club_id === c.id ? '主战' : c.suspended ? '已暂停' : `第 ${c.rank} 名`}</span>
            </div>
            <p>${escape(orgTypeLabels[c.org_type] || c.org_type)} · ${escape(c.city)}${c.table_count ? ` · ${c.table_count} 张球台` : ''} · 队员 ${c.memberCount} 人</p>
            <div class="club-split">
              <div class="split-tile"><span>战力分</span><strong>${c.clubPower}</strong></div>
              <div class="split-tile"><span>活跃分</span><strong>${c.influenceScore}</strong></div>
            </div>
            <p>团体 Elo ${c.teamElo} · 梯队均分 ${c.squadQr} · 跨馆 ${c.crossClubMatches} 场</p>
            ${actions.length ? `<div class="actions">${actions.join('')}</div>` : ''}
          </article>`;
        })
        .join('')}</div>`
    : empty('暂无已入驻俱乐部');

  const calCards = calibration.length
    ? `<div class="grid">${calibration
        .map(
          row => `<article class="card">
            <div class="card-head">
              <h3>${escape(row.city)}</h3>
              <span class="badge ${row.status === '校准均衡' ? 'green' : row.status === '存在通胀倾向' ? 'red' : 'amber'}">${escape(row.status)}</span>
            </div>
            <p>已登记球友 ${row.players} 人 · 平均水平分 ${row.avg_qr || '—'} · 跨城交流 ${row.bridgeCount} 场</p>
          </article>`
        )
        .join('')}</div>`
    : empty('暂无跨城校准样本');

  return `${heading('俱乐部与球馆', me?.review_status === 'approved' || me?.isPlatformAdmin ? button('+ 申请入驻', 'create-club', '', '', '') : '', 'h1')}
  ${clubCards}
  ${heading('城市水平分互认校准')}
  ${calCards}`;
}

function renderRulesPage() {
  const guide = state.meta?.ratingGuide || [];
  return `${heading('计分与分组说明', '<a class="badge blue" href="#events">返回赛事</a>', 'h1')}
  <div class="grid">
    ${guide
      .map(
        sec => `<article class="card">
          <h3>${escape(sec.title)}</h3>
          ${sec.lines.map(l => `<p>${escape(l)}</p>`).join('')}
        </article>`
      )
      .join('')}
  </div>`;
}

function renderProfilePage(page, id) {
  const { me, playerCard, matches, reviews } = state;
  const targetId = page === 'profile' ? me?.id : Number(id);
  const isSelf = Boolean(me && targetId === me.id);

  if (page === 'profile' && !me) {
    return `<div class="empty">登录后可管理赛事、复核异常资料与查看战绩。<div class="actions" style="justify-content:center">${button('手机号登录', 'login', '', '', '')}</div></div>`;
  }
  if (!playerCard) return empty('未找到选手信息');

  const record = matches.filter(m => m.status === 'confirmed' && [m.a, m.b].includes(targetId));
  const conf = playerCard.confidence;
  const cardHtml = `<section class="profile-card">
    <div class="profile-head">
      <div>
        <h1 style="margin:0;font-size:1.35rem">${escape(playerCard.nickname)} <span class="badge blue">${escape(playerCard.level)}</span> <span class="badge">${escape(friendlyConf(conf))}</span></h1>
        <p class="muted" style="margin:4px 0 0">${escape(playerCard.city)} · ${escape(playerCard.club_name || '暂未绑定俱乐部')}</p>
      </div>
      <div class="actions" style="margin-top:0">
        ${button('复制战绩', 'copy-card', targetId, '', 'sm')}
        ${isSelf ? button('改资料', 'nickname', '', '', 'secondary sm') : ''}
        ${isSelf ? button('换俱乐部', 'choose-club', '', '', 'secondary sm') : ''}
        ${isSelf ? button('退出', 'logout', '', '', 'secondary sm') : ''}
      </div>
    </div>
    <div class="metrics-grid">
      <div class="metric-box"><span>水平分</span><strong>${playerCard.rating}</strong></div>
      <div class="metric-box"><span>报名核定分</span><strong>${playerCard.entryRating}</strong></div>
      <div class="metric-box"><span>赛季分</span><strong>${playerCard.seasonQp}</strong></div>
      <div class="metric-box"><span>胜负与胜率</span><strong>${playerCard.wins}胜${playerCard.played - playerCard.wins}负 (${playerCard.winRate}%)</strong></div>
      <div class="metric-box"><span>当前连胜</span><strong>${playerCard.streak} 场</strong></div>
    </div>
    <p class="muted" style="margin:0">${playerCard.nextLevel ? `距离「${escape(playerCard.nextLevel)}」还差 ${playerCard.pointsToNext} 分` : '已达最高段位'}</p>
  </section>`;

  const requestsPanel = isSelf && page === 'profile' ? state.clubRequests.map(r => {
    const status = { pending:'待审', approved:'已通过', rejected:'已退回', cancelled:'已撤回' }[r.status];
    const info = r.details;
    return `<article class="card"><h3>${r.kind === 'create' ? '建部' : '入会'} · ${escape(r.name)} · ${status}</h3>
      <p>${escape(r.nickname)} · 编号 ${r.applicant_id} · ${escape(r.city)}</p>
      ${info ? `<p>${escape(info.city)} ${escape(info.district)} · ${info.tableCount} 张球台</p>` : ''}
      ${r.reason ? `<p>${escape(r.reason)}</p>` : ''}
      <div class="actions">
      ${r.canReview ? button('通过','request-approve',r.id) + button('退回','request-reject',r.id) : ''}
      ${r.mine && r.status === 'pending' ? button('撤回申请','request-cancel',r.id) : ''}</div></article>`;
  }).join('') : '';
  const selfPanel = isSelf
    ? `${requestsPanel}<div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <h3>参赛登记</h3>
          <span class="badge ${me.review_status === 'approved' ? 'green' : me.review_status === 'rejected' ? 'red' : 'amber'}">${escape(reviewLabels[me.review_status])}</span>
        </div>
        ${me.review_reason ? `<p class="warn-note">退回原因：${escape(me.review_reason)}</p>` : ''}
        <div class="actions">
          ${['incomplete', 'rejected'].includes(me.review_status) ? button('完善并重提实名资料', 'reapply', '', '', '') : ''}
          ${me.isPlatformAdmin ? `<a href="#reviews"><button type="button" class="secondary">异常资料复核台 (${reviews.length})</button></a>` : ''}
        </div>
      </div>`
    : '';

  return `${cardHtml}${selfPanel}${heading('近期已计分战绩')}${record.length ? `<div class="grid">${record.map(m => matchCard(m, targetId)).join('')}</div>` : empty('暂无已计分比赛')}`;
}

function renderReviewsPage() {
  const { me, reviews } = state;
  if (!me?.isPlatformAdmin) return empty('仅平台管理员可查看异常资料复核台');
  return `${heading('异常资料复核台', '<a href="#profile" class="badge">返回个人主页</a>', 'h1')}
  <p class="sub-caption">普通球友登记后即可报名。仅异常资料需要复核，已有计分记录请留空校准分。</p>
  <div class="actions">${button('发起复核', 'flag', '', '', 'secondary sm')}</div>
  ${reviews.length ? `<div class="grid">${reviews
    .map(
      app => `<article class="card">
        <div class="card-head"><h3>${escape(app.real_name)} · ${escape(app.nickname)}</h3><span class="badge amber">待复核</span></div>
        <p>${escape(app.phone)} · ${app.gender === 'F' ? '女' : '男'} · ${escape(app.city)}</p>
        <p>自评起步：<strong>${app.initial_rating} 分</strong>${app.club_name ? ` · ${escape(app.club_name)}` : ''}</p>
        <div class="actions">${button('审核通过', 'approve', app.id, '', '')}${button('退回修改', 'reject', app.id)}</div>
      </article>`
    )
    .join('')}</div>` : empty('暂无待复核资料')}`;
}

function render() {
  const [page, id] = (location.hash.slice(1) || 'events').split('/');
  for (const link of document.querySelectorAll('.desktop-nav a, .bottom-nav a')) {
    const active = link.hash === '#' + page || (page === 'player' && link.hash === '#profile');
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('account').textContent = state.me ? `${state.me.nickname} · ${state.me.rating}` : '登录';

  if (page === 'rankings') view.innerHTML = renderRankingsPage();
  else if (page === 'clubs') view.innerHTML = renderClubsPage();
  else if (page === 'rules') view.innerHTML = renderRulesPage();
  else if (page === 'profile' || page === 'player') view.innerHTML = renderProfilePage(page, id);
  else if (page === 'reviews') view.innerHTML = renderReviewsPage();
  else view.innerHTML = renderEventsPage();
}

function openForm(title, fieldsHtml, submitFn, label = '确认提交') {
  $('dialog-title').textContent = title;
  $('fields').innerHTML = fieldsHtml;
  $('form-error').textContent = '';
  $('submit').textContent = label;
  runForm = submitFn;
  if (!dialog.open) dialog.showModal();
}

const inputField = (label, name, type = 'text', value = '', attrs = 'required') =>
  `<label class="field-row">${label}<input ${attrs} name="${name}" type="${type}" value="${escape(value)}"></label>`;
const selectField = (label, name, options, selected = '', required = true) =>
  `<label class="field-row">${label}<select name="${name}" ${required ? 'required' : ''}><option value="">请选择</option>${options
    .map(o => `<option value="${escape(o.value)}" ${String(o.value) === String(selected) ? 'selected' : ''}>${escape(o.label)}</option>`)
    .join('')}</select></label>`;

function applicationFields(player = {}, includePhone = true) {
  const levels = state.meta?.startingLevels || [];
  const clubs = state.clubs || [];
  return (
    inputField('真实姓名', 'real_name', 'text', player.real_name || '', 'required maxlength="40"') +
    (includePhone ? inputField('手机号码（11 位）', 'phone', 'tel', player.phone || '', 'required maxlength="11" pattern="1[3-9][0-9]{9}"') : '') +
    selectField('性别', 'gender', [{ value: 'M', label: '男' }, { value: 'F', label: '女' }], player.gender || 'M') +
    inputField('所在城市', 'city', 'text', player.city || '徐州市', 'required maxlength="40"') +
    selectField(
      '水平自评',
      'initial_rating',
      levels.map(l => ({ value: l.points, label: `${l.points} 分 · ${l.label}` })),
      player.initial_rating || ''
    ) +
    selectField(
      '申请入会（可选，需审核）',
      'club_id',
      clubs.map(c => ({ value: c.id, label: `${c.name} (${c.city})` })),
      player.club_id || '',
      false
    )
  );
}

function auth(isRegister = false, prefill = '') {
  const fields =
    inputField('手机号码（11 位，登录账号）', 'phone', 'tel', prefill, 'required maxlength="11" pattern="1[3-9][0-9]{9}" autocomplete="tel"') +
    inputField('密码（至少 8 位）', 'password', 'password', '', `required minlength="8" maxlength="128" autocomplete="${isRegister ? 'new-password' : 'current-password'}"`) +
    (isRegister ? inputField('球场昵称', 'nickname', 'text', '', 'required maxlength="30"') + applicationFields({}, false) : '') +
    `<p style="margin-top:8px">${button(isRegister ? '已有账号？去登录' : '注册管理员 / 馆主账号', isRegister ? 'login' : 'register', '', '', 'secondary btn-block')}</p>`;

  openForm(
    isRegister ? '注册管理账号（手机号）' : '管理台登录',
    fields,
    async data => {
      await api(isRegister ? 'register' : 'login', data);
      if (isRegister) location.hash = 'profile';
    },
    isRegister ? '提交注册' : '登录'
  );
}

function scoreForm(operation, match) {
  const bestOf = match.best_of === 5 ? 5 : 3;
  const titles = { report: '录入每局比分', correct: '更正已确认比分' };
  const rowsHtml = Array.from({ length: bestOf }, (_, i) => {
    const g = match.games?.[i] || ['', ''];
    const req = i < Math.ceil(bestOf / 2) ? 'required' : '';
    return `<div class="sg-label">第 ${i + 1} 局</div>
      <input type="number" inputmode="numeric" name="g${i}a" value="${escape(g[0])}" min="0" max="99" ${req}>
      <input type="number" inputmode="numeric" name="g${i}b" value="${escape(g[1])}" min="0" max="99" ${req}>`;
  }).join('');

  openForm(
    titles[operation],
    `<p class="muted">填入每局得分，提前分出胜负后剩余局留空。</p>
    <div class="score-grid">
      <div></div><div class="sg-head">${escape(match.a_name)}</div><div class="sg-head">${escape(match.b_name)}</div>
      ${rowsHtml}
    </div>` +
      (operation === 'correct' ? '<label class="field-row">更正原因（必填）<textarea name="reason" required maxlength="500" rows="3"></textarea></label>' : ''),
    async data => {
      const games = [];
      const minReq = Math.ceil(bestOf / 2);
      for (let i = 0; i < bestOf; i++) {
        const sa = String(data[`g${i}a`] ?? '').trim();
        const sb = String(data[`g${i}b`] ?? '').trim();
        if (i >= minReq && sa === '' && sb === '') continue;
        if (sa === '' || sb === '') throw new Error(`请把第 ${i + 1} 局比分填写完整`);
        games.push([Number(sa), Number(sb)]);
      }
      await api(`matches/${match.id}/${operation}`, { games, reason: data.reason });
    },
    operation === 'correct' ? '确认更正并重算' : '保存比分'
  );
}

async function handle(action, id, extra) {
  const { me, events, matches, clubs, meta } = state;
  if (action === 'reload') return refresh();
  if (action === 'go-profile') { location.hash = 'profile'; return; }
  if (action === 'go-reviews') { location.hash = 'reviews'; return; }
  if (action === 'filter-tier') { state.eventTier = extra; return render(); }
  if (action === 'filter-format') { state.eventFormat = extra; return render(); }
  if (action === 'rank-mode') { state.rankMode = extra; return render(); }
  if (action === 'rank-track') { state.rankTrack = extra; return refresh(); }
  if (action === 'login' || action === 'register') return auth(action === 'register', form.elements.phone?.value);

  if (action === 'copy-card' && state.playerCard) {
    const c = state.playerCard;
    const text = `【球台战绩】${c.nickname}｜水平分 ${c.rating}分（${c.level}·${friendlyConf(c.confidence)}）｜赛季分 ${c.seasonQp}｜${c.wins}胜${c.played - c.wins}负（胜率${c.winRate}%）｜${c.club_name || '自由球友'}`;
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text).catch(() => {});
    notify('已复制战绩文字');
    return;
  }

  if (!me) return auth(false);

  switch (action) {
    case 'logout':
      await api('logout', {});
      location.hash = 'events';
      return refresh();

    case 'nickname':
      return openForm(
        '修改资料',
        inputField('球场昵称', 'nickname', 'text', me.nickname, 'required maxlength="30"') +
          inputField('所在城市', 'city', 'text', me.city || '徐州市', 'required maxlength="40"'),
        data => api('profile', data)
      );

    case 'request-approve':
    case 'request-reject':
    case 'request-cancel': {
      const operation = action.split('-')[1];
      const req = state.clubRequests.find(x => x.id === id);
      if (!req) return refresh();
      return openForm({approve:'通过申请',reject:'退回申请',cancel:'撤回申请'}[operation],
        `<p>${escape(req.nickname)} · ${escape(req.name)}</p>` +
        (operation === 'reject' ? inputField('退回原因','reason','text','','required maxlength="300"') : ''),
        data => api(`club-requests/${id}/${operation}`,data));
    }
    case 'flag':
      return openForm('发起复核', '<p>复核期间暂停该球友新报名和建部，保留已有报名。</p>' +
        inputField('球场昵称', 'nickname', 'text', '', 'required maxlength="30"') +
        inputField('登记手机号', 'phone', 'tel', '', 'required maxlength="11" pattern="1[3-9][0-9]{9}"'),
        data => api('reviews/flag', data));
    case 'reapply':
      return openForm('完善并重新提交实名资料', applicationFields(me, true), data => api('reapply', data));

    case 'choose-club':
      return openForm(
        '申请加入 / 更换主战俱乐部',
        '<p class="muted">入会申请通过后设为主战，满 90 天方可换队。</p>' +
          selectField('选择俱乐部', 'club_id', clubs.map(c => ({ value: c.id, label: `${c.name} · ${c.city}` })), me.club_id || ''),
        data => api('me/club', { club_id: Number(data.club_id) })
      );

    case 'bind-club': {
      const club = clubs.find(c => c.id === id);
      return openForm(
        '申请加入俱乐部',
        `<p>确定申请加入「<strong>${escape(club?.name)}</strong>」？通过后 90 天内不可换队。</p>`,
        () => api('me/club', { club_id: id })
      );
    }

    case 'create-club':
      return openForm(
        '申请入驻俱乐部 / 球馆',
        '<p>平台管理员审核通过后建部，申请进度见个人主页。</p>' +
        inputField('俱乐部或球馆名称', 'name', 'text', '', 'required maxlength="60"') +
          selectField('类型', 'org_type', [{ value: 'venue', label: '认证球馆' }, { value: 'club', label: '民间球队 / 协会' }, { value: 'partner', label: '城市合作方' }], 'club') +
          inputField('所在省份', 'province', 'text', '江苏省', 'required maxlength="30"') +
          inputField('所在城市', 'city', 'text', me.city || '徐州市', 'required maxlength="30"') +
          inputField('区 / 县', 'district', 'text', '睢宁县', 'maxlength="30"') +
          inputField('地址（选填）', 'address', 'text', '', 'maxlength="120"') +
          inputField('球台数（非球馆填 0）', 'table_count', 'number', '0', 'min="0" max="500"'),
        data => api('clubs', data),
        '提交入驻'
      );

    case 'penalize-club': {
      const club = clubs.find(c => c.id === id);
      return openForm(
        `信用处理 · ${club?.name || ''}`,
        inputField('原因', 'reason', 'text', '', 'required maxlength="300"') +
          inputField('扣除活跃分', 'penalty_points', 'number', '50', 'required min="0" max="1000"') +
          inputField('扣除星级', 'star_deduction', 'number', '1', 'required min="0" max="4"') +
          inputField('暂停办赛天数', 'suspend_days', 'number', '30', 'required min="0" max="365"'),
        data => api(`clubs/${id}/penalize`, data),
        '确认处理'
      );
    }

    case 'approve':
    case 'reject': {
      const app = state.reviews.find(p => p.id === id);
      if (!app) return refresh();
      return openForm(
        (action === 'approve' ? '审核通过 · ' : '退回修改 · ') + app.real_name,
        action === 'approve'
          ? `<p class="muted">自评起步：${app.initial_rating} 分。留空按自评分通过，或填入校准起点分。</p>` +
              inputField('校准起点分（可选 400–3000）', 'override_rating', 'number', '', 'min="400" max="3000"')
          : inputField('退回原因', 'reason', 'text', '', 'required maxlength="300"'),
        data => api(`reviews/${id}/${action}`, data)
      );
    }

    case 'create-event': {
      const hosts = clubs.filter(c => me.isPlatformAdmin || me.role === 'city_partner' || (me.managedClubIds || []).includes(c.id));
      if (!hosts.length) return notify('请先创建主办俱乐部或刷新重试');
      const tiers = meta?.eventTiers || [];
      const divs = meta?.divisions || [];
      const host = hosts.find(c => c.id === me.club_id) || hosts[0];
      const now = Date.now();
      // datetime-local 接收无时区的本地时间；提交时才转换为 UTC。
      const localInput = at => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      const defaultStart = localInput(now + 86400000);
      const defaultDeadline = localInput(now + 72000000);
      openForm(
        '发布新比赛',
        inputField('比赛名称', 'title', 'text', '', 'required maxlength="100"') +
          selectField('主办俱乐部', 'club_id', hosts.map(c => ({ value: c.id, label: c.name })), host.id) +
          selectField('比赛规格', 'tier', tiers.map(t => ({ value: t.code, label: `${friendlyTierMap[t.code] || t.label} (需${t.minStar}星)` })), 'T1') +
          selectField('赛制', 'format', [{ value: 'singles', label: '单打' }, { value: 'team', label: '团体' }], 'singles') +
          selectField('局制', 'best_of', [{ value: 3, label: '三局两胜' }, { value: 5, label: '五局三胜' }], 3) +
          selectField('分组', 'division', divs.map(d => ({ value: d.name, label: d.friendlyName || d.name })), divs[0]?.name || '') +
          inputField('地点', 'venue', 'text', host.address || '', 'required maxlength="100"') +
          inputField('城市', 'city', 'text', host.city || '', 'required maxlength="40"') +
          inputField('开赛时间', 'starts_at', 'datetime-local', defaultStart, 'required') +
          inputField('截止时间', 'deadline', 'datetime-local', defaultDeadline, 'required') +
          inputField('人数上限', 'capacity', 'number', '16', 'required min="2" max="512"') +
          inputField('团体总分上限（团体赛选填）', 'team_rating_cap', 'number', '', 'min="1000" max="20000"') +
          inputField('赛务费（元，免费填 0）', 'fee_yuan', 'number', '', 'required min="0" max="2000"') +
          selectField('奖励形式', 'reward_type', [
            { value: 'supplies', label: '用球与练球券' },
            { value: 'honor', label: '荣誉奖牌' },
            { value: 'tickets', label: '省市赛门票' },
            { value: 'sponsored_cash', label: '赞助商奖金（仅省赛/总决赛）' },
          ], 'supplies') +
          inputField('赞助商名称（现金奖必填）', 'sponsor_name', 'text', '', 'maxlength="80"') +
          inputField('赞助奖金总额', 'cash_pool_yuan', 'number', '0', 'min="0" max="1000000"'),
        data => {
          const start = new Date(data.starts_at);
          const deadline = new Date(data.deadline);
          if (deadline <= new Date() || deadline > start) {
            throw new Error(`报名截止 ${time(deadline)} 须晚于当前时间，且不晚于开赛 ${time(start)}。请调整日期或时间。`);
          }
          return api('events', { ...data, starts_at: start.toISOString(), deadline: deadline.toISOString() });
        },
        '发布比赛'
      );
      form.elements.club_id.addEventListener('change', () => {
        const selected = hosts.find(c => String(c.id) === form.elements.club_id.value);
        form.elements.city.value = selected?.city || '';
        form.elements.venue.value = selected?.address || '';
        form.elements.fee_yuan.value = '';
      });
      return;
    }

    case 'check-in':
    case 'pause':
      return openForm(action === 'pause' ? '暂停排队' : '到场签到','<p>签到后自动排赛，暂停保留报名和战绩。</p>',()=>api(`events/${id}/${action}`,{}),'确定');
    case 'join': {
      const ev = events.find(e => e.id === id);
      const checkIn = Boolean(ev?.opened_at && !ev.ended_at);
      const needWaiver = ev?.tierMeta?.requireWaiver !== false;
      return openForm(
        `报名 · ${ev?.title || ''}`,
        `<p>报名核定分：<strong>${ev?.entryRating ?? me.entryRating} 分</strong></p>` +
          (needWaiver
            ? `<label class="check-row"><input type="checkbox" name="waiver_agreed" value="1" required><span>确认近期身体健康、适宜打球，并同意安全声明。</span></label>`
            : '<p class="muted">确认后即可完成报名。</p>'),
        data => api(`events/${id}/join`, { checkIn, waiver_agreed: Boolean(data.waiver_agreed) }),
        checkIn ? '报名并签到' : '确认报名'
      );
    }

    case 'leave':
      return openForm('确认退赛', '<p>确认退出本场报名吗？</p>', () => api(`events/${id}/leave`, {}), '确认退赛');

    case 'auto-pair':
      return openForm('智能排赛', '<p>按当前水平分自动配对首轮对阵。</p>', () => api(`events/${id}/auto-pair`, {}), '生成对阵');

    case 'pair': {
      const roster = await api(`events/${id}/roster`);
      if (roster.length < 2) return notify('已报名球友不足 2 人');
      const opts = roster.map(p => ({ value: p.id, label: `${p.nickname} · ${p.rating}分` }));
      return openForm('手动排赛', selectField('选手一', 'a', opts) + selectField('选手二', 'b', opts), data =>
        api(`events/${id}/pair`, { a: Number(data.a), b: Number(data.b) })
      );
    }

    case 'team-match': {
      const roster = await api(`events/${id}/roster`);
      if (roster.length < 2) return notify('已报名球友不足');
      const clubOpts = clubs.map(c => ({ value: c.id, label: c.name }));
      const pOpts = roster.map(p => ({ value: p.id, label: `${p.nickname} (${p.rating}分 · ${p.club_name || '无俱乐部'})` }));
      return openForm(
        '安排三盘团体对抗',
        selectField('主队', 'club_a_id', clubOpts) +
          selectField('客队', 'club_b_id', clubOpts) +
          selectField('第 1 盘主队', 'a1', pOpts) +
          selectField('第 1 盘客队', 'b1', pOpts) +
          selectField('第 2 盘主队', 'a2', pOpts) +
          selectField('第 2 盘客队', 'b2', pOpts) +
          selectField('第 3 盘主队', 'a3', pOpts) +
          selectField('第 3 盘客队', 'b3', pOpts),
        data =>
          api(`events/${id}/team-matches`, {
            club_a_id: Number(data.club_a_id),
            club_b_id: Number(data.club_b_id),
            total_rubbers: 3,
            pairs: [
              { a: Number(data.a1), b: Number(data.b1) },
              { a: Number(data.a2), b: Number(data.b2) },
              { a: Number(data.a3), b: Number(data.b3) },
            ],
          })
      );
    }

    case 'award-qp': {
      const roster = await api(`events/${id}/roster`);
      if (!roster.length) return notify('暂无已报名球友');
      const pOpts = roster.map(p => ({ value: p.id, label: `${p.nickname}` }));
      const plOpts = (meta?.qpPlacements || []).map(p => ({ value: p.code, label: p.label }));
      return openForm(
        '颁发赛季分',
        selectField('球友', 'player_id', pOpts) + selectField('名次', 'placement', plOpts, 'champion'),
        data => api(`events/${id}/award-qp`, { player_id: Number(data.player_id), placement: data.placement })
      );
    }

    case 'report':
    case 'correct': {
      const match = matches.find(m => m.id === id);
      if (match) return scoreForm(action, match);
      break;
    }

    case 'confirm':
      return openForm('确认计分', '<p>确认比分无误后将结算双方水平分。</p>', () => api(`matches/${id}/confirm`, {}), '确认计分');
  }
}

document.addEventListener('click', async event => {
  const target = event.target.closest('button[data-action]');
  if (!target) return;
  try {
    await handle(target.dataset.action, Number(target.dataset.id), target.dataset.extra);
  } catch (error) {
    notify(error.message);
  }
});

document.addEventListener('change', event => {
  if (event.target.id === 'rank-city-select') {
    state.rankCity = event.target.value;
    void refresh();
  }
});

$('font-toggle').addEventListener('click', toggleFont);
$('close').addEventListener('click', () => dialog.close());
$('account').addEventListener('click', () => (state.me ? (location.hash = 'profile') : auth(false)));

form.addEventListener('submit', async event => {
  event.preventDefault();
  $('submit').disabled = true;
  $('form-error').textContent = '';
  try {
    const raw = Object.fromEntries(new FormData(form));
    await runForm(raw);
    dialog.close();
    notify('已保存');
    await refresh();
  } catch (error) {
    $('form-error').textContent = error.message;
  } finally {
    $('submit').disabled = false;
  }
});

addEventListener('hashchange', () => {
  if (state.meta) render();
  void refresh();
});
addEventListener('focus', () => {
  if (!dialog.open) void refresh();
});

initPrefs();
refresh();
