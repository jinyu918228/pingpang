const api = require('../../api');
const theme = require('../../theme');
const {friendlyDivShort}=require('../../utils');

function display(p,mode,me) {
  const isMine=p.id===me;
  const qr=mode==='qr';
  return {id:p.id,isMine,rank:p.rank,medal:p.rank<=3?p.rank:0,avatar:p.avatar_url,initial:Array.from(p.nickname)[0],
    name:p.nickname+(isMine?'（我）':''),badge:qr?p.streakLabel:p.champions?p.champions+' 冠':'',
    meta:qr?p.wins+'胜 '+(p.played-p.wins)+'负 · 胜率 '+p.winRate+'%':
      (friendlyDivShort[p.track]||p.track)+' · 计入 '+p.eventsCounted+' 站',
    club:p.club_name||'自由球员',number:p.number,points:qr?p.rating:p.seasonQp};
}
function selfLine(own,mode,title,scope,hasClub) {
  if(!own) return null;
  const qr=mode==='qr';
  if(own.published===false)return {name:'个人排名未公开',action:'我的战绩'};
  const hit=own[mode];
  if(hit) return {name:'我在'+title+'排第 '+hit.rank+' 名',action:'我的战绩',points:qr?hit.rating:hit.seasonQp};
  if(scope==='club'&&!hasClub) return {name:'暂未选择主战俱乐部',action:'查看俱乐部',tab:'clubs'};
  if(!own.included) return {name:'当前查看其他地区',action:'回到我的地区',local:true};
  if(!qr) return {name:'该赛季和组别暂无我的赛季分',action:'我的战绩'};
  if(own.remaining) return {name:'已完成 '+own.played+'/5 场，再打 '+own.remaining+' 场正式赛上榜',points:own.rating,action:'找比赛',tab:'events'};
  if(own.inactive) return {name:'超过 90 天未参赛，打 1 场正式赛恢复排名',points:own.rating,action:'找比赛',tab:'events'};
  return {name:'我的水平分不在当前分组',action:'查看全部组别',reset:true};
}

Page({
  data:{
    largeFont:false,rankMode:'qr',rankTrack:'all',
    trackOptions:[{key:'all',label:'全部'},{key:'精英公开组 Open',label:'公开组'},
      {key:'高手组 U1900',label:'高手组'},{key:'进阶组 U1600',label:'进阶组'},{key:'新秀组 U1300',label:'新秀组'}],
    scopes:[{key:'national',label:'全国'},{key:'province',label:'省'},{key:'city',label:'市'},
      {key:'district',label:'区县'},{key:'club',label:'主战俱乐部'}],
    scope:'national',region:[],title:'全国',needRegion:false,keyword:'',seasons:[],seasonName:'',
    list:[],count:0,ownSummary:null,entryNote:'',bestN:8,loading:true,loaded:false,loadError:''
  },
  onShow(){theme.apply(this);this.initialize();},
  onHide(){clearTimeout(this.searchTimer);this.revision=(this.revision||0)+1;},
  onUnload(){clearTimeout(this.searchTimer);this.revision=(this.revision||0)+1;},
  async onPullDownRefresh(){try{await this.initialize();}finally{wx.stopPullDownRefresh();}},
  onReachBottom(){this.more();},
  async initialize(){
    const rev=this.revision=(this.revision||0)+1;
    this.setData({loading:true,loaded:false,loadError:'',list:[],ownSummary:null});
    try{
      const me=await api('me');
      if(rev!==this.revision) return;
      this.me=me||{};
      this.storage='ranking-range-v1-'+(this.me.id||'visitor');
      const saved=wx.getStorageSync(this.storage)||{};
      const mine=[this.me.province,this.me.city,this.me.district];
      this.home=mine.every(Boolean)?mine:[];
      const region=saved.custom&&Array.isArray(saved.region)?saved.region:this.home;
      this.custom=!!saved.custom;
      let scope=saved.scope||(region.length?'district':'national');
      if(!region.length&&scope!=='national'&&scope!=='club') scope='national';
      const entryNote=me && me.review_status==='approved' && me.entryRating!=null
        ? '我的水平分 '+me.rating+' · 报名核定分 '+me.entryRating+
          (me.entryRating>me.rating?'（受近一年峰值或保底分影响）':'') : '';
      this.setData({entryNote,needRegion:!!this.me.id&&!this.home.length,region,scope});
      await this.load();
    }catch(e){if(rev===this.revision)this.setData({loadError:e.message,loading:false});}
  },
  switchMode(e){this.setData({rankMode:e.currentTarget.dataset.mode});this.render();},
  switchTrack(e){this.setData({rankTrack:e.currentTarget.dataset.track});this.load();},
  saveScope(scope,region,custom){
    this.custom=custom;
    wx.setStorageSync(this.storage,{scope,region:custom?region:[],custom});
    this.setData({scope,region});
    this.load();
  },
  switchScope(e){this.saveScope(e.currentTarget.dataset.key,this.data.region,this.custom);},
  selectRegion(e){this.saveScope(e.currentTarget.dataset.key||'district',e.detail.value,true);},
  selectSeason(e){this.season=this.data.seasons[Number(e.detail.value)].code;this.load();},
  search(e){
    // Invalidate the previous result even during the debounce window.
    this.revision=(this.revision||0)+1;
    this.boards=null;
    this.setData({keyword:e.detail.value,list:[],count:0,loading:true,loaded:false,ownSummary:null,loadError:''});
    clearTimeout(this.searchTimer);
    this.searchTimer=setTimeout(()=>this.load(),300);
  },
  clearSearch(){clearTimeout(this.searchTimer);this.setData({keyword:''});this.load();},
  more(){if(this.boards&&!this.data.loading&&this.data.list.length<this.data.count) this.load(true);},
  async load(append=false){
    if(!this.me)return;
    clearTimeout(this.searchTimer);
    const rev=this.revision=(this.revision||0)+1;
    const {scope,region,rankTrack,keyword}=this.data;
    const title={national:'全国',club:this.me.club_name||'主战俱乐部',province:region[0],city:region[1],district:region[2]}[scope];
    this.setData({title,loading:true,loadError:'',...(append?{}:{list:[],loaded:false,ownSummary:null})});
    if(!append) this.boards=null;
    const page=append?this.page+1:1;
    const params={scope,province:region[0],city:region[1],district:region[2],club_id:this.me.club_id,
      track:rankTrack,q:keyword.trim(),season:this.season,page};
    const query=Object.keys(params).filter(k=>params[k]).map(k=>k+'='+encodeURIComponent(params[k])).join('&');
    try{
      const res=await api('rankings?'+query);
      if(rev!==this.revision)return;
      this.page=page;
      if(append){res.qr=this.boards.qr.concat(res.qr);res.qp=this.boards.qp.concat(res.qp);}
      this.boards=res;
      this.setData({bestN:res.season.best_n || 8,seasonName:res.season.name,seasons:res.seasons,seasonIndex:Math.max(0,res.seasons.findIndex(s=>s.code===res.season.code))});
      this.render();
    }catch(e){if(rev===this.revision)this.setData({loadError:e.message});}
    finally{if(rev===this.revision)this.setData({loading:false});}
  },
  render(){
    if(!this.boards||!this.me)return;
    const {rankMode,title,scope}=this.data;
    const {own,totals}=this.boards;
    this.setData({list:this.boards[rankMode].map(p=>display(p,rankMode,this.me.id)),count:totals[rankMode],
      ownSummary:selfLine(own,rankMode,title,scope,!!this.me.club_id),loaded:true});
  },
  fillRegion(){wx.switchTab({url:'/pages/profile/index'});},
  visitOwn(){
    const s=this.data.ownSummary;
    if(s.tab)return wx.switchTab({url:'/pages/'+s.tab+'/index'});
    if(s.local)return this.saveScope(this.home.length?'district':'national',this.home,false);
    if(s.reset){this.setData({rankTrack:'all'});return this.load();}
    wx.navigateTo({url:'/pages/player/index'});
  },
  visit(e){wx.navigateTo({url:'/pages/player/index?id='+e.currentTarget.dataset.id});}
});
