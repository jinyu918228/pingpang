import {eventAlias,anonymousName} from './event-identity.js';
import { numberOf, publicName, photoRef, visible } from './public.js';
export { publicName };
import { divisions,findDivision,ratingProgress,seasonQpTotal,winner } from '../rules.js';

const rows=async(db,sql,args=[]) => (await db.execute(sql,args))[0];
const DAY=86400000;
const ms=date=>date instanceof Date ? +date : Date.parse(date);

export function qualifying(played,latest,now=Date.now()) {
  if (played<5) return {eligible:false,remaining:5-played,inactive:false};
  const inactive=!latest || now-ms(latest)>90*DAY;
  return {eligible:!inactive,remaining:0,inactive};
}

export function streakLabel(current,month) {
  return current>=5?'当前 '+current+' 连胜':month>=8?'近 30 天最高 '+month+' 连胜':'';
}

export function playerStats(matches,now=Date.now()) {
  let wins=0,streak=0,bestStreak=0,recent=0,recentBest=0;
  for(const m of matches) {
    if (m.won) {
      wins++;
      bestStreak=Math.max(bestStreak,++streak);
      if (ms(m.confirmed_at)>=now-30*DAY) recentBest=Math.max(recentBest,++recent);
    } else streak=recent=0;
  }
  const played=matches.length;
  const latest=matches.at(-1)?.confirmed_at;
  return {played,wins,winRate:played?Math.round(100*wins/played):0,streak,bestStreak,recentBest,
    streakLabel:streakLabel(streak,recentBest),...qualifying(played,latest,now)};
}

export async function historyFor(db,id,includePractice) {
  const list=await rows(db,`SELECT m.id,m.a,m.b,m.games,m.confirmed_at,e.best_of,e.id event_id,e.title,e.tier,
    ${publicName('o')} opponent,o.id opponentId,${visible('o.id')} opponentPublished,l.before_rating,l.after_rating,IF(${visible('o.id')},opp.before_rating,NULL) opponentBefore
    FROM matches m JOIN events e ON e.id=m.event_id
    JOIN players o ON o.id=IF(m.a=?,m.b,m.a)
    LEFT JOIN rating_ledger l ON l.match_id=m.id AND l.player_id=?
    LEFT JOIN rating_ledger opp ON opp.match_id=m.id AND opp.player_id=o.id
    LEFT JOIN event_control ec ON ec.event_id=e.id
    WHERE m.status='confirmed' AND (m.a=? OR m.b=?) AND ec.cancelled_at IS NULL
    ${includePractice?'':"AND e.tier<>'T0'"} ORDER BY m.confirmed_order`,[id,id,id,id]);
  const official=[],practice=[];
  let biggestUpset=null;
  for(const m of list) {
    const side=winner(m.games,m.best_of);
    if (side===null) continue;
    const won=(m.a===id)===(side===0);
    const games=m.a===id?m.games:m.games.map(([x,y])=>[y,x]);
    const opponent=m.opponentPublished ? m.opponent : anonymousName(eventAlias(m.event_id,m.opponentId));
    const record={id:m.id,eventId:m.event_id,title:m.title,tier:m.tier,opponent,opponentId:m.opponentPublished?m.opponentId:null,
      games,won,confirmed_at:m.confirmed_at};
    if(m.tier==='T0') {practice.push(record);continue;}
    official.push({...record,before:m.before_rating,after:m.after_rating});
    if(!won||m.opponentBefore==null||m.before_rating==null) continue;
    const diff=m.opponentBefore-m.before_rating;
    if(diff>0&&(!biggestUpset||diff>biggestUpset.diff)) {
      biggestUpset={opponent:m.opponent,oppRating:m.opponentBefore,selfRating:m.before_rating,diff};
    }
  }
  return {official,practice,biggestUpset};
}

// Project both sides of confirmed official matches. Using event tier here
// keeps matches that were worth zero rating points, including repeat opponents.
const actual=`FROM matches m JOIN events e ON e.id=m.event_id
  LEFT JOIN event_control ec ON ec.event_id=e.id
  WHERE m.status='confirmed' AND e.tier<>'T0' AND ec.cancelled_at IS NULL`;

export async function nationalRank(db,rating,now) {
  const [result]=await rows(db,`WITH played AS (
    SELECT m.a player,m.confirmed_at ${actual}
    UNION ALL SELECT m.b,m.confirmed_at ${actual}
  ) SELECT COUNT(*)+1 rank_no FROM (
    SELECT p.id FROM players p JOIN played v ON v.player=p.id WHERE ${visible("p.id")} AND p.rating>?
    GROUP BY p.id HAVING COUNT(*)>=5 AND MAX(v.confirmed_at)>=?
  ) higher`,[rating,new Date(now-90*DAY)]);
  return Number(result.rank_no);
}

// A loss starts a new run. Count wins within runs independently of practice
// matches, then take the current run and the best in the rolling month.
const statsQuery=`WITH actual_games AS (
  SELECT m.a,m.b,m.confirmed_at,m.confirmed_order,
    (SELECT COUNT(*) FROM JSON_TABLE(m.games,'$[*]' COLUMNS(x INT PATH '$[0]',y INT PATH '$[1]')) s
      WHERE s.x>s.y)>=CEIL(e.best_of/2) a_won ${actual}
), sides AS (
  SELECT a id,confirmed_at,confirmed_order,a_won won FROM actual_games
  UNION ALL SELECT b,confirmed_at,confirmed_order,1-a_won FROM actual_games
), runs AS (
  SELECT id,confirmed_at,confirmed_order,won,
    SUM(1-won) OVER(PARTITION BY id ORDER BY confirmed_order) run_id FROM sides
), segments AS (
  SELECT id,run_id,COUNT(*) played,SUM(won) wins,MAX(confirmed_at) latest,
    SUM(IF(confirmed_at>=?,won,0)) recent,ROW_NUMBER() OVER (PARTITION BY id ORDER BY run_id DESC) recency
  FROM runs GROUP BY id,run_id
)
SELECT id,SUM(played) played,SUM(wins) wins,MAX(latest) latest,MAX(recent) recentBest,
  MAX(IF(recency=1,wins,0)) streak FROM segments GROUP BY id`;

export function assignRanks(list,key) {
  let rank=0;
  return list.sort((a,b)=>b[key]-a[key]||b.rating-a.rating||a.id-b.id).map((p,i)=>{
    if(!i||p[key]!==list[i-1][key]) rank=i+1;
    return {...p,rank};
  });
}

export function inScope(p,params) {
  const city=params.get('city');
  const scope=params.get('scope')||(city&&city!=='all'?'city':'national');
  if(scope==='national') return true;
  if(scope==='club') return !!p.club_id && p.club_id===Number(params.get('club_id'));
  if(!p.province||!p.city||!p.district) return false;
  if(scope==='province') return p.province===params.get('province');
  if(city!==p.city || (params.has('province')&&p.province!==params.get('province'))) return false;
  return scope==='city'||(scope==='district'&&params.get('district')===p.district&&params.has('province'));
}

export function rankFilter(list,query) {
  const term=query.trim().toUpperCase();
  if(!term) return list;
  return list.filter(p=>term.startsWith('QT-')?p.number===term:p.nickname.toUpperCase().includes(term));
}

export async function rankings(db,season,params,me) {
  const track=params.get('track');
  const div=track&&track!=='all'?findDivision(track):null;
  const now=Date.now();
  const [stats,prizes,users,seasons]=await Promise.all([
    rows(db,statsQuery,[new Date(now-30*DAY)]),
    rows(db,`SELECT q.player_id,q.points,q.placement,q.track FROM qp_awards q
      JOIN events e ON q.event_id=e.id LEFT JOIN event_control ec ON ec.event_id=e.id
      WHERE q.season_id=? AND q.points>0 AND e.tier<>'T0' AND ec.cancelled_at IS NULL`,[season.id]),
    rows(db,`SELECT p.id,${visible("p.id")} published,${publicName('p')} nickname,p.rating,p.club_id,c.name club_name,
      ${photoRef()} avatar_url,d.province,d.city,d.district FROM players p
      LEFT JOIN clubs c ON c.id=p.club_id LEFT JOIN player_details d ON d.player_id=p.id
      WHERE p.id IN (SELECT m.a FROM matches m WHERE m.status='confirmed'
        UNION SELECT m.b FROM matches m WHERE m.status='confirmed'
        UNION SELECT q.player_id FROM qp_awards q WHERE q.season_id=?) OR p.id=?`,[season.id,me?.id??null]),
    rows(db,'SELECT code,name FROM seasons WHERE starts_at<=NOW(3) ORDER BY starts_at DESC')
  ]);
  const byId=new Map(stats.map(p=>[p.id,p]));
  const byPrize=new Map();
  for(const prize of prizes) {
    if(div&&div.name!==prize.track) continue;
    if(!byPrize.has(prize.player_id)) byPrize.set(prize.player_id,[]);
    byPrize.get(prize.player_id).push(prize);
  }
  const cities=new Set(),allQr=[],allQp=[];
  let own=null;
  for (const p of users) {
    const info=byId.get(p.id)||{};
    const played=Number(info.played||0),wins=Number(info.wins||0);
    const eligible=qualifying(played,info.latest,now);
    const included=inScope(p,params);
    const awards=byPrize.get(p.id);
    const base={id:p.id,nickname:p.nickname,number:numberOf(p.id),rating:p.rating,avatar_url:p.avatar_url,club_name:p.club_name};
    if (p.id===me?.id) own={...base,...eligible,played,included,published:!!p.published};
    if (!p.published) continue;
    if (p.province&&p.city&&p.district&&(eligible.eligible||awards)) cities.add(p.city);
    if (!included) continue;
    if (eligible.eligible && (!div?.restricted || ((div.min===null||p.rating>=div.min)&&(div.max===null||p.rating<=div.max)))) {
      const streak=Number(info.streak),recentBest=Number(info.recentBest);
      allQr.push({...base,...ratingProgress(p.rating),played,wins,winRate:Math.round(100*wins/played),streak,recentBest,
        streakLabel:streakLabel(streak,recentBest)});
    }
    if (awards) {
      allQp.push({...base,track:div?.name||'全赛道汇总',seasonQp:seasonQpTotal(awards,season.best_n),
        eventsCounted:Math.min(awards.length,season.best_n),totalEvents:awards.length,
        champions:awards.filter(a=>a.placement==='champion').length});
    }
  }
  const page=Math.max(1,Math.floor(Number(params.get('page'))||1));
  function board(list,key) {
    const ranked=assignRanks(list,key);
    const filtered=rankFilter(ranked,params.get('q')||'');
    const result=params.has('page')?filtered.slice((page-1)*30,page*30):filtered;
    return {result,count:filtered.length,mine:ranked.find(p=>p.id===me?.id)??null};
  }
  const qr=board(allQr,'rating'),qp=board(allQp,'seasonQp');
  return {season,seasons,qr:qr.result,qp:qp.result,tracks:divisions.map(d=>d.name),cities:[...cities],
    totals:{qr:qr.count,qp:qp.count},own:own?{...own,qr:qr.mine,qp:qp.mine}:null};
}
