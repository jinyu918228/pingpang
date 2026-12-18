const api=require('../../api');
const theme=require('../../theme');
const {shortWhen}=require('../../utils');

function chart(matches) {
  const rated=matches.filter(m=>m.before!=null&&m.after!=null).slice(-30);
  if(!rated.length) return null;
  const values=[rated[0].before,...rated.map(m=>m.after)];
  const peak=Math.max(...values),low=Math.min(...values);
  const span=Math.max(20,peak-low),center=(low+peak)/2;
  const points=values.map((v,i)=>({x:100*i/(values.length-1),y:50-80*(v-center)/span,value:v}));
  return {points,peak,low,first:values[0],last:values[values.length-1],count:rated.length};
}
function showRecords(list) {
  return list.slice().reverse().map(m=>{
    const delta=m.after==null||m.before==null?null:m.after-m.before;
    return {...m,when:shortWhen(m.confirmed_at),score:m.games.map(g=>g.join(':')).join('　'),
      delta:delta==null?'':(delta>0?'+':'')+delta+' 分'};
  });
}
Page({
  data:{largeFont:false,loading:true,error:'',card:null,category:'official',limit:20,shown:[],count:0,graph:null},
  onLoad(options){this.id=Number(options.id)||null;},
  onShow(){theme.apply(this);this.refresh();},
  onPullDownRefresh(){this.refresh().finally(()=>wx.stopPullDownRefresh());},
  async refresh(){
    const rev=this.revision=(this.revision||0)+1;
    this.setData({error:'',loading:true,card:null,shown:[],graph:null});
    try{
      const card=await api(this.id?'players/'+this.id:'me/card');
      if(rev!==this.revision)return;
      const graph=chart(card.official);
      this.records={official:showRecords(card.official),practice:showRecords(card.practice||[])};
      const events=new Set(card.official.map(m=>m.eventId));
      const category=card.own?this.data.category:'official';
      const info={name:card.nickname,initial:Array.from(card.nickname)[0],avatar:card.avatar_url,number:card.number,club:card.club_name||'自由球员',
        rating:card.rating,level:card.level,seasonQp:card.seasonQp,season:card.seasonName,rank:card.nationalRank,
        rankText:card.published===false?'个人排名未公开':card.nationalRank?'全国第 '+card.nationalRank+' 名':card.inactive?'超过 90 天未赛，暂未上榜':'已完成 '+card.played+'/5 场',
        winRate:card.played?card.winRate+'%':'—',played:card.played,wins:card.wins,streak:card.streak,best:card.bestStreak,
        recent:card.recentBest,own:card.own,events:events.size,awards:card.qpAwards,
        practiceCount:this.records.practice.length,practiceWins:card.practiceWins};
      this.setData({card:info,graph,loading:false,category},()=>{this.showMatches();if(graph)this.plot(graph);});
    }catch(e){if(rev===this.revision)this.setData({loading:false,error:e.message});}
  },
  plot(graph){
    this.createSelectorQuery().select('#rating-graph').boundingClientRect(rect=>{
      if(!rect||!rect.width||!rect.height)return;
      const segments=[];
      graph.points.forEach((v,i)=>{
        if(i===0)return;
        const prev=graph.points[i-1],dx=(v.x-prev.x)*rect.width/100,dy=(v.y-prev.y)*rect.height/100;
        segments.push({x:prev.x,y:prev.y,width:Math.sqrt(dx*dx+dy*dy),angle:Math.atan2(dy,dx)*180/Math.PI});
      });
      this.setData({'graph.segments':segments});
    }).exec();
  },
  onResize(){if(this.data.graph)this.plot(this.data.graph);},
  switchCategory(e){this.setData({category:e.currentTarget.dataset.key,limit:20},()=>this.showMatches());},
  showMatches(){
    const rows=this.records[this.data.category];
    this.setData({shown:rows.slice(0,this.data.limit),count:rows.length});
  },
  more(){this.setData({limit:this.data.limit+20},()=>this.showMatches());},
  copyNumber(){wx.setClipboardData({data:this.data.card.number});},
  openOpponent(e){if(!e.currentTarget.dataset.id)return;wx.navigateTo({url:'/pages/player/index?id='+e.currentTarget.dataset.id});}
});
