export const QR_MIN = 400;
export const QR_MAX = 3000;
export const RD_INIT = 220;
export const RD_MIN = 55;
export const RD_STABLE_THRESHOLD = 130;
export const BEST_N_EVENTS = 8;
export const TRANSFER_COOLDOWN_DAYS = 90;
const GLICKO_Q = Math.log(10) / 400;

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function winner(games, bestOf = 3) {
  if (![3, 5].includes(bestOf)) return null;
  const needed = Math.ceil(bestOf / 2);
  if (!Array.isArray(games) || games.length < needed || games.length > bestOf) return null;
  const wins = [0, 0];
  for (const game of games) {
    if (
      !Array.isArray(game) ||
      game.length !== 2 ||
      wins.includes(needed) ||
      game.some(score => !Number.isSafeInteger(score) || score < 0 || score > 2147483647)
    ) {
      return null;
    }
    const high = Math.max(game[0], game[1]);
    const low = Math.min(game[0], game[1]);
    if (!((high === 11 && low <= 9) || (high >= 12 && high - low === 2))) return null;
    wins[game[0] > game[1] ? 0 : 1]++;
  }
  return wins.includes(needed) ? wins.indexOf(needed) : null;
}

export function matchPointMargin(games) {
  if (!Array.isArray(games)) return 0;
  return games.reduce((sum, g) => sum + (Array.isArray(g) && g.length === 2 ? Math.abs(g[0] - g[1]) : 0), 0);
}

export function isCleanSweep(games, bestOf = 3) {
  const w = winner(games, bestOf);
  if (w === null) return false;
  const needed = Math.ceil(bestOf / 2);
  return games.length === needed;
}

export function effectiveRd(rd, lastMatchAt, now = new Date()) {
  const base = clamp(Number.isFinite(Number(rd)) ? Number(rd) : RD_INIT, RD_MIN, RD_INIT);
  if (!lastMatchAt) return base;
  const lastMs = lastMatchAt instanceof Date ? lastMatchAt.getTime() : Date.parse(lastMatchAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs)) return base;
  const inactiveDays = (nowMs - lastMs) / 86400000;
  if (inactiveDays <= 90) return base;
  const blocks = Math.ceil((inactiveDays - 90) / 30);
  return clamp(base + blocks * 15, RD_MIN, RD_INIT);
}

export function ratingConfidence(rd, lastMatchAt, now = new Date()) {
  const effRd = effectiveRd(rd, lastMatchAt, now);
  let dormant = false;
  if (lastMatchAt) {
    const lastMs = lastMatchAt instanceof Date ? lastMatchAt.getTime() : Date.parse(lastMatchAt);
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && (nowMs - lastMs) / 86400000 > 90) {
      dormant = true;
    }
  }
  if (dormant) return { code: 'dormant', label: '久未参赛', effectiveRd: effRd };
  if (effRd >= RD_STABLE_THRESHOLD) return { code: 'calibrating', label: '正在定级', effectiveRd: effRd };
  return { code: 'stable', label: '分值稳定', effectiveRd: effRd };
}

function glickoG(rd) {
  return 1 / Math.sqrt(1 + (3 * (GLICKO_Q ** 2) * (rd ** 2)) / (Math.PI ** 2));
}

function glickoExpected(rating, oppRating, oppRd) {
  return 1 / (1 + 10 ** ((-glickoG(oppRd) * (rating - oppRating)) / 400));
}

function updateGlickoPlayer(playerRating, playerRd, oppRating, oppRd, score, weight) {
  if (weight <= 0) {
    return { afterRating: Math.round(playerRating), delta: 0, afterRd: Math.round(playerRd) };
  }
  const gOpp = glickoG(oppRd);
  const expected = glickoExpected(playerRating, oppRating, oppRd);
  const invD2 = (GLICKO_Q ** 2) * (gOpp ** 2) * expected * (1 - expected) * weight;
  const priorInvVar = 1 / (playerRd ** 2);
  const postInvVar = priorInvVar + invD2;
  const rawDelta = (GLICKO_Q / postInvVar) * gOpp * weight * (score - expected);
  const delta = Math.round(rawDelta);
  const afterRating = clamp(Math.round(playerRating) + delta, QR_MIN, QR_MAX);
  const afterRd = clamp(Math.round(Math.sqrt(1 / postInvVar)), RD_MIN, RD_INIT);
  return { afterRating, delta: afterRating - Math.round(playerRating), afterRd };
}

export function calculateQrMatch({
  winner: winPlayer,
  loser: losePlayer,
  tierWeight = 1.0,
  repeatFactor = 1.0,
  games = [],
  bestOf = 3,
}) {
  const wRating = clamp(Number(winPlayer?.rating ?? 1200), QR_MIN, QR_MAX);
  const lRating = clamp(Number(losePlayer?.rating ?? 1200), QR_MIN, QR_MAX);
  const wRd = clamp(Number(winPlayer?.rd ?? RD_INIT), RD_MIN, RD_INIT);
  const lRd = clamp(Number(losePlayer?.rd ?? RD_INIT), RD_MIN, RD_INIT);
  const baseWeight = Math.max(0, Number(tierWeight) * Number(repeatFactor));

  const dominantCalibratingSweep = isCleanSweep(games, bestOf) && matchPointMargin(games) >= 10;
  const wWeight = baseWeight * (wRd >= RD_STABLE_THRESHOLD && dominantCalibratingSweep ? 1.15 : 1.0);
  const lWeight = baseWeight * (lRd >= RD_STABLE_THRESHOLD && dominantCalibratingSweep ? 1.15 : 1.0);

  const wRes = updateGlickoPlayer(wRating, wRd, lRating, lRd, 1, wWeight);
  const lRes = updateGlickoPlayer(lRating, lRd, wRating, wRd, 0, lWeight);

  return {
    winnerBefore: Math.round(wRating),
    winnerAfter: wRes.afterRating,
    winnerDelta: wRes.delta,
    winnerRdBefore: Math.round(wRd),
    winnerRdAfter: wRes.afterRd,
    loserBefore: Math.round(lRating),
    loserAfter: lRes.afterRating,
    loserDelta: lRes.delta,
    loserRdBefore: Math.round(lRd),
    loserRdAfter: lRes.afterRd,
    weightUsed: baseWeight,
  };
}

export function repeatDecayFactor(priorMatchesIn30Days) {
  const count = Math.max(0, Math.floor(Number(priorMatchesIn30Days) || 0));
  if (count <= 2) return 1.0;
  if (count === 3) return 0.5;
  if (count === 4) return 0.25;
  return 0;
}

export function effectiveEntryRating(player) {
  const current = Number(player?.rating ?? 1200);
  const peak = Number(player?.peak_rating_12m ?? current);
  const floor = Number(player?.rating_floor ?? QR_MIN);
  return Math.max(current, peak - 60, floor);
}

export const divisions = [
  { name: '精英公开组 Open', friendlyName: '公开组 · 不限分数', short: 'Open', min: null, max: null, restricted: false },
  { name: '高手组 U1900', friendlyName: '高手组 · 1600至1899分', short: 'U1900', min: 1600, max: 1899, restricted: true },
  { name: '进阶组 U1600', friendlyName: '进阶组 · 1300至1599分', short: 'U1600', min: 1300, max: 1599, restricted: true },
  { name: '新秀组 U1300', friendlyName: '新秀组 · 1299分及以下', short: 'U1300', min: null, max: 1299, restricted: true },
];

export function findDivision(name) {
  return divisions.find(d => d.name === name || d.short === name) ?? divisions[0];
}

export function eligible(division, rating) {
  return (division.min === null || rating >= division.min) &&
    (division.max === null || rating <= division.max);
}

export function checkDivisionEligibility(division, player, graduatedDivisions = []) {
  const div = typeof division === 'string' ? findDivision(division) : (division ?? divisions[0]);
  const entryRating = effectiveEntryRating(player);
  if (div.restricted && graduatedDivisions.includes(div.name)) {
    const higher = divisions.find(d=>d.restricted && d.min>div.max &&
      !graduatedDivisions.includes(d.name) && eligible(d,entryRating));
    return {
      eligible: false,
      entryRating,
      reason: '已在该分段夺冠两次毕业，当前核定分 ' + entryRating + '，可报' +
        (higher ? higher.name + '或公开组' : '公开组'),
    };
  }
  const ok = eligible(div, entryRating);
  return {
    eligible: ok,
    entryRating,
    reason: ok ? null : `报名资格分 ${entryRating} 不符合「${div.name}」要求`,
  };
}

export const eventTiers = {
  T0: {
    code: 'T0',
    label: 'T0 馆内约战/练球',
    qrWeight: 0,
    minStar: 0,
    requireWaiver: false,
    cashAllowed: false,
    qp: null,
  },
  T1: {
    code: 'T1',
    label: 'T1 俱乐部周赛',
    qrWeight: 0.8,
    minStar: 1,
    requireWaiver: true,
    cashAllowed: false,
    qp: { champion: 40, runner_up: 28, semifinal: 18, quarterfinal: 10, participant: 5 },
  },
  T2: {
    code: 'T2',
    label: 'T2 月赛/公开赛',
    qrWeight: 1.0,
    minStar: 2,
    requireWaiver: true,
    cashAllowed: false,
    qp: { champion: 100, runner_up: 70, semifinal: 45, quarterfinal: 25, participant: 10 },
  },
  T3: {
    code: 'T3',
    label: 'T3 城市联赛/市公开赛',
    qrWeight: 1.2,
    minStar: 3,
    requireWaiver: true,
    cashAllowed: false,
    qp: { champion: 250, runner_up: 175, semifinal: 110, quarterfinal: 60, top16: 30, participant: 15 },
  },
  T4: {
    code: 'T4',
    label: 'T4 省级巡回/大区赛',
    qrWeight: 1.35,
    minStar: 4,
    requireWaiver: true,
    cashAllowed: true,
    qp: { champion: 600, runner_up: 420, semifinal: 260, quarterfinal: 140, participant: 30 },
  },
  T5: {
    code: 'T5',
    label: 'T5 全国年度总决赛',
    qrWeight: 1.5,
    minStar: 5,
    requireWaiver: true,
    cashAllowed: true,
    qp: { champion: 1000, runner_up: 700, semifinal: 450, quarterfinal: 240, participant: 60 },
  },
};

export const eventFormats = [
  { code: 'singles', label: '单打积分赛' },
  { code: 'team', label: '限分/团体联赛' },
];

export const qpPlacements = [
  { code: 'champion', label: '冠军' },
  { code: 'runner_up', label: '亚军' },
  { code: 'semifinal', label: '四强' },
  { code: 'quarterfinal', label: '八强' },
  { code: 'top16', label: '十六强' },
  { code: 'participant', label: '完赛参与' },
];

export function qpForPlacement(tierCode, placement) {
  const tier = eventTiers[tierCode];
  if (!tier?.qp) return 0;
  return tier.qp[placement] ?? tier.qp.participant ?? 0;
}

export function seasonQpTotal(awards, bestN = BEST_N_EVENTS) {
  if (!Array.isArray(awards) || !awards.length) return 0;
  return awards
    .map(a => (typeof a === 'number' ? a : Number(a?.points ?? 0)))
    .filter(n => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a)
    .slice(0, bestN)
    .reduce((sum, n) => sum + n, 0);
}

function selectSquad(members) {
  if (!Array.isArray(members) || members.length === 0) return [];
  const byRatingDesc = (a, b) => (b.rating ?? 1200) - (a.rating ?? 1200);
  const high = members.filter(m => (m.rating ?? 1200) >= 1600).sort(byRatingDesc).slice(0, 2);
  const mid = members.filter(m => {
    const r = m.rating ?? 1200;
    return r >= 1300 && r < 1600;
  }).sort(byRatingDesc).slice(0, 2);
  const usedIds = new Set([...high, ...mid].map(m => m.id));
  const baseOrWomen = members
    .filter(m => !usedIds.has(m.id) && ((m.rating ?? 1200) < 1300 || m.gender === 'F'))
    .sort(byRatingDesc)
    .slice(0, 2);
  const selected = [...high, ...mid, ...baseOrWomen];
  return selected.length > 0 ? selected : [...members].sort(byRatingDesc).slice(0, 6);
}

const squadAverage = pool => pool.length ? Math.round(pool.reduce((s,m)=>s+(m.rating ?? 1200),0)/pool.length) : 1200;
export function computeSquadQr(members) {
  return squadAverage(selectSquad(members));
}

export function starFromInfluence(influenceScore, baseStar = 1, starDeduction = 0) {
  let earned = 1;
  if (influenceScore >= 550) earned = 5;
  else if (influenceScore >= 320) earned = 4;
  else if (influenceScore >= 160) earned = 3;
  else if (influenceScore >= 60) earned = 2;
  return clamp(Math.max(baseStar, earned) - Math.max(0, Number(starDeduction) || 0), 1, 5);
}

export function computeClubScores({
  teamElo = 1500,
  members = [],
  hostedEvents = 0,
  completedEntries = 0,
  calibratedNewPlayers = 0,
  crossClubMatches = 0,
  penaltyPoints = 0,
  baseStar = 1,
  starDeduction = 0,
}) {
  const squad = selectSquad(members);
  const squadQr = squadAverage(squad);
  const clubPower = Math.round(0.6 * teamElo + 0.4 * squadQr);
  const influenceScore = Math.max(
    0,
    hostedEvents * 30 +
      completedEntries * 3 +
      calibratedNewPlayers * 15 +
      crossClubMatches * 8 -
      Math.max(0, Number(penaltyPoints) || 0)
  );
  const starLevel = starFromInfluence(influenceScore, baseStar, starDeduction);
  return { teamElo: Math.round(teamElo), squadQr, squadCount:squad.length, clubPower, influenceScore, starLevel };
}

export function clubTeamEloDelta(winnerElo, loserElo) {
  const expected = 1 / (1 + 10 ** ((loserElo - winnerElo) / 400));
  return Math.round(32 * (1 - expected));
}

export const startingLevels = [
  { points: 800, label: '刚入门 · 刚开始练球' },
  { points: 1100, label: '初级球友 · 公园社区常打' },
  { points: 1350, label: '进阶球友 · 球馆中等主力' },
  { points: 1600, label: '实力球手 · 当地业余好手' },
  { points: 1850, label: '业余高手 · 市级比赛前列' },
  { points: 2100, label: '专业精英 · 体校或省市强手' },
];

export const ratingLevels = [
  { min: null, name: '青铜新秀' },
  { min: 1000, name: '白银球手' },
  { min: 1300, name: '黄金进阶' },
  { min: 1600, name: '铂金高手' },
  { min: 1900, name: '城市大师' },
  { min: 2200, name: '全国球王' },
];

export function ratingProgress(rating) {
  const score = Number(rating ?? 1200);
  const index = ratingLevels.findLastIndex(level => level.min === null || score >= level.min);
  const next = ratingLevels[index + 1];
  return {
    level: ratingLevels[index].name,
    nextLevel: next?.name ?? null,
    pointsToNext: next ? next.min - score : null,
  };
}

export const ratingGuide = [
  {
    title: '一、水平分怎么算',
    lines: [
      '分值区间 400–3000 分。刚注册打满前 5 场调分较快，定稳后同水平对局每场约 ±12 分，赢强手多加、输了少扣。',
      '成人单独授权后才公开个人榜单。完成 5 场正式积分对局进入实力榜。超过 90 天未打正式赛时暂隐，水平分保留，再确认 1 场正式对局即可恢复。T0 练习单独统计，不计入正式战绩。',
    ],
  },
  {
    title: '二、分组与防压分',
    lines: [
      '实力榜按当前水平分筛选组别，公开组不限分。报名还要看核定分和升组记录。',
      '报名核定分取当前分、近 12 个月正式赛峰值减 60 分、保底分三者中的最高值。',
      '同一限分组拿过 2 次月赛及以上冠军后，不能再报原组。核定分未达更高组门槛时可报公开组。',
      '同一对球友 30 天内正式赛第 4 场计一半，第 5 场计四分之一，之后不调整水平分。交流赛不占次数。',
    ],
  },
  {
    title: '三、赛季总分怎么算',
    lines: [
      '按北京时间开赛所在自然年归属赛季，取成绩最好的 8 站。周赛冠军 40 分、月赛冠军 100 分、城市赛冠军 250 分、省赛冠军 600 分。成绩更正时重新核算。',
      '手动单打改判胜负时，只有两人一场且已发齐冠亚军，才按新胜负调整名次和赛季分。其他手动单打先撤回这两人的已发名次和赛季分，主办方核对后重新提交平台复核。只改局分且胜者不变时保留名次。',
      '固定赛程循环排名先比总胜场。同胜场者在原同分组内依次比相互胜场、胜负局比、得失分比。三项比完仍并列的，缩小范围重算。只剩两人时看直接交手。完全相同按赛制加赛或抽签。',
      '固定赛程即使靠轮空、对手弃权夺冠，也保留名次。整站没有已确认实战，赛季分为 0，轮空和弃权不改变水平分。',
      '各组单独排名，每组取本组最好 8 站。「跨组汇总」从各组所有成绩中合取最好 8 站，不相加各组总分。',
    ],
  },
  {
    title: '四、俱乐部与团体赛',
    lines: [
      '可加入多家俱乐部，只能选一家主战。没有团体报名限制时，首次代表出场前可自由改选，此后每 90 天可更换一次。',
      '正式团体赛每盘计个人水平分，整场对抗分出胜负后计一次团体战力。同馆对抗不改变馆际战力。T3 以上含 T3，主办方还须通过官方认证。',
      '近 12 个月内，每场已确认的跨馆正式对局给双方所属俱乐部各加 8 活跃分。同站同一对球员多次交手，逐场计算。球员首次正式出场另给当时所属俱乐部加 15 分。交流赛和取消的赛事不计。',
      '限分团体赛报名时须能排出三名不同球员且总分不超限。排三盘或五盘时，再按实际上场人员的报名核定分核对。',
    ],
  },
  {
    title: '五、奖励与参赛安全',
    lines: [
      '周赛、月赛和城市赛不设现金奖池，奖励以奖牌、用球、器材、练球券和省赛门票为主；省赛与总决赛可由商业赞助方提供奖金。',
      '参加周赛及以上正式比赛，报名时需确认健康安全声明。',
      '个人赛每次与上一次公布的安排比较。跨日、开赛时间变动超过两小时、换城市或场地、涨价，均须重新确认。单次恰好两小时不触发。同日 9 点改至 11 点再改至 13 点，其他安排不变，无需重确认。',
      '重大变更前已报名者，确认继续参赛后仍可在实际开赛前无责退出。退出后重新报名按新安排执行。',
    ],
  },
];

// Queue order breaks ties between players with the same number of games.
export function nextLivePair(queue, matches) {
  const played = new Map(queue.map(id => [id, new Set()]));
  const busy = new Set();
  for (const {a, b, status} of matches) {
    if (status === 'void') continue;
    if (status !== 'confirmed') { busy.add(a); busy.add(b); continue; }
    played.get(a)?.add(b);
    played.get(b)?.add(a);
  }
  const order = queue.filter(id => !busy.has(id)).sort((a,b) => played.get(a).size - played.get(b).size);
  for (const a of order) {
    const b = order.find(id => id !== a && !played.get(a).has(id));
    if (b !== undefined) return [a,b];
  }
  return null;
}
