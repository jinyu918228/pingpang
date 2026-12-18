import {createHmac, randomBytes} from 'node:crypto';

let key;
// Run under the schema lock. Replicas and restarts must agree, even for old matches.
// Never ship the key, store it on an event row, or fall back to the account number.
export async function initializeEventIdentity(db) {
  const select='SELECT secret FROM event_identity_key WHERE id=1';
  let [[row]]=await db.execute(select);
  if (!row) {
    await db.execute('INSERT INTO event_identity_key(id,secret) VALUES(1,?)',[randomBytes(32)]);
    [[row]]=await db.execute(select);
  }
  if (!Buffer.isBuffer(row?.secret) || row.secret.length!==32) throw Error('赛事匿名编号初始化失败');
  key=Buffer.from(row.secret);
}

export function eventAlias(eventId,playerId) {
  if (!key || !Number.isSafeInteger(eventId) || eventId<=0 || !Number.isSafeInteger(playerId) || playerId<=0)
    throw Error('无法生成本场匿名编号');
  const digest=createHmac('sha256',key).update('event:'+eventId+':player:'+playerId).digest('hex');
  // 60 keyed bits in 12 characters. No substring is derived from the raw QT number.
  return 'E'+eventId+'-'+BigInt('0x'+digest.slice(0,15)).toString(32).toUpperCase().padStart(12,'0');
}

export const anonymousName=alias=>'球友 '+alias;

// Only call after calculating rights, wins and actions using real IDs. A participant
// may identify their own side. Managers need numeric keys for authorised operations.
export function maskMatch(m,viewerId,manager) {
  for(const side of ['a','b']) {
    const id=m[side];
    if(!m[side+'_public']) {
      const alias=eventAlias(m.event_id,id);
      m[side+'_alias']=alias;
      m[side+'_name']=anonymousName(alias);
      if(!manager && id!==viewerId) {
        m[side]=alias;
        m[side+'_club']=null;
        m[side+'_delta']=null;
        if(m.manual_exit?.player===id)m.manual_exit.player=alias;
        // A repeat-opponent factor can reveal a prior meeting across events.
        m.repeat_factor=null;
      }
    }
    delete m[side+'_public'];
  }
  if(m.reporter && !m.reporter_public) {
    const alias=eventAlias(m.event_id,m.reporter);
    m.reporter_name=anonymousName(alias);
    if(!manager && m.reporter!==viewerId) m.reporter=alias;
    delete m.reporter_number;
  }
  delete m.reporter_public;
  return m;
}

// Registration, on-site checks and manual pairings use the same name. Only the
// internal roster keeps the numeric primary key needed to perform an action.
export function eventPlayer(eventId,{published,...player},internal=false) {
  if (published) return player;
  const alias=eventAlias(eventId,player.id);
  return {...player,id:internal?player.id:alias,alias,nickname:anonymousName(alias),
    ...(!internal && {avatar_url:null,rating:null,club_name:null})};
}
