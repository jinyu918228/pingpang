// One fictional player and one event, scoped to this running preview.
const player = {
  id:90000001, number:'QT-90000001', nickname:'演练球友',
  isPlatformAdmin:true, review_status:'approved', privacyReady:true, published:false,
  rating:1100, entryRating:1100,
};
const club = {id:1, name:'球台网演练馆', city:'徐州市', address:'模拟场地', starLevel:3, verified:true};
const tier = {code:'T1', label:'T1 俱乐部周赛', minStar:1, requireWaiver:true};
const division = {name:'精英公开组 Open', friendlyName:'公开组 · 不限分数'};
const alias = 'E1-3D75J6T2Q4R8';
let event = null;
let joined = false;

function publish(data) {
  if (String(data.club_id) !== String(club.id) || data.city !== club.city || data.venue !== club.address) {
    throw Error('请使用球台网演练馆和模拟场地');
  }
  if (data.tier !== tier.code || data.division !== division.name || data.format !== 'singles' ||
      data.drawMode !== 'manual' || data.scope !== 'invited' || data.invitees !== player.number ||
      String(data.capacity) !== '2' || String(data.fee_yuan) !== '0') {
    throw Error('本次只演练免费单打周赛，限 2 人。请保留预设的分组、赛制和受邀编号');
  }
  const title = typeof data.title === 'string' && data.title.trim();
  if (!title) throw Error('请填写比赛名称');
  const starts = Date.parse(data.starts_at), deadline = Date.parse(data.deadline);
  if (!(deadline > Date.now() && deadline <= starts)) throw Error('报名截止须晚于现在且不晚于开赛');
  const key = data.publish_key || '';
  if (event && (event.key !== key || event.title !== title || event.starts !== starts || event.deadline !== deadline)) {
    throw Error('已有一场演练赛，请重置后再发布');
  }
  event = {key,title,starts,deadline};
  return {id:1,message:'演练赛已创建，仅本机可见'};
}

function eventCard() {
  return {
    id:1, title:event.title, club_id:club.id, club_name:club.name, city:club.city, venue:club.address,
    starts_at:new Date(event.starts).toISOString(), deadline:new Date(event.deadline).toISOString(),
    tier:tier.code, tierMeta:{...tier}, division:division.name, format:'singles', drawMode:'manual',
    scope:'invited', scope_allowed:true, fee_yuan:0, capacity:2, eligible:true, entryRating:player.entryRating,
    joined, enrolled:joined ? 1 : 0, myAlias:joined ? alias : null, can_organize:true,
    elapsed:false, pairing_count:0, completed_count:0, nonvoid_count:0, active_matches:[],
  };
}

async function api(path,data) {
  if (data === undefined) {
    if (path === 'me') return {...player};
    if (path === 'clubs') return [{...club}];
    if (path === 'meta') return {season:{name:'本地演练'},eventTiers:[{...tier}],divisions:[{...division}]};
    if (/^events\?view=current(&focus=\d+)?$/.test(path)) return event ? [eventCard()] : [];
    if (/^events\?view=history(&|$)/.test(path)) return {items:[],more:false};
    if (event && path === 'event/1/roster') {
      const people = joined ? [{id:alias,alias,nickname:'球友 '+alias}] : [];
      return {people,accounts:[],internal:false,manager:false};
    }
  } else if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (path === 'events') return publish(data);
    if (event && (path === 'events/1/join' || path === 'events/1/leave')) {
      if (Date.now() >= event.deadline) throw Error('报名已截止，请重置后重新演练');
      const joining = path === 'events/1/join';
      if (joining && data.waiver_agreed !== true) throw Error('请先确认健康安全声明');
      joined = joining;
      return {ok:true,message:joined ? '演练报名成功' : '已退出演练报名'};
    }
  }
  throw Error('本次演练不支持该操作');
}

api.currentPlayerId = () => player.id;
api.reset = () => { event = null; joined = false; };
module.exports = api;
