// Two fixed, fictional exercises. Only this running preview holds their results.
let state;
function reset() {
  state = {
    event: {id:1, starts_at:new Date(Date.now()-60000).toISOString()},
    rev:state ? state.rev+1 : 1, completed:0, manager:true, meId:90,
    phase:'playing', stage:'group', wave:1, round:1, config:{mode:'league',tables:2},
    roster:['林一','陈二','周三','吴四'].map((name,i)=>({id:11+i,name,anonymous:true,checked:true})),
    games:[
      {id:101,match:101,table_no:1,a:11,b:12,status:'scheduled'},
      {id:102,match:102,table_no:2,a:13,b:14,status:'scheduled'},
    ]
  };
}
reset();

async function api(path, data) {
  if (path==='draw/1' && data===undefined) return JSON.parse(JSON.stringify(state));
  if (path!=='draw/1/judge' || !data) throw Error('仅支持本机退赛演练');
  if (data.rev!==state.rev) throw Error('赛程已变化，请重新核对');
  const game=state.games[state.completed];
  if (!game || game.status!=='scheduled') throw Error('两场已完成，请重新演练');
  if (game.table_no!==data.table || data.matchId!==game.match || ![game.a,game.b].includes(data.playerId))
    throw Error('请核对本人所在的对局');
  const injury=state.completed===0;
  if (data.playerId!==(injury?game.a:game.b))
    throw Error(injury?'请取消后选择左方弃权':'请取消后选择右方弃权');
  const reason=typeof data.reason==='string' && data.reason.trim();
  if (!reason || reason.length>150) throw Error('请填写缺席或伤退原因（不超过 150 字）');
  if (data.score!==undefined || data.games!==undefined) throw Error('弃权不能上报完赛比分');
  // This exercise has a known score, so even another legal score must be corrected.
  if (injury && JSON.stringify(data.partial)!=='[[11,8],[3,5]]')
    throw Error('请按演练记录填写中断局分 11:8 3:5');
  if (!injury && data.partial!==undefined) throw Error('未到场未开打，请清空中断局分');
  Object.assign(game,{
    status:'void', withdrawn_player:data.playerId, win:injury?game.b:game.a,
    reason, games:null, partial:injury?[[11,8],[3,5]]:[],
  });
  state.completed++;
  state.rev++;
  return {ok:true};
}
api.reset=reset;
module.exports=api;
