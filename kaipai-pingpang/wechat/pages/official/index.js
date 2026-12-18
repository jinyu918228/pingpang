const api=require('../../api');
const theme=require('../../theme');
const modes=['admin','direct','players'], scopes=['event','table','match'];
Page({
  data:{modes:['赛事管理员确认','记分员直接确认','参赛双方确认'],duties:['记分员','临时裁判'],scopes:['整场赛事','指定球台','指定对局'],mode:0,duty:0,scope:0,number:'',target:'',busy:false},
  onLoad(o){this.id=Number(o.eventId);},
  onShow(){theme.apply(this);this.refresh();},
  async onPullDownRefresh(){await this.refresh(); wx.stopPullDownRefresh();},
  async refresh(){
    const revision=this.revision=(this.revision||0)+1;
    try {
      const c=await api('official/'+this.id);
      if(revision!==this.revision)return;
      const staff=c.staff.map(o=>({...o,role:o.duty==='score'?'记分员':'裁判',range:o.scope==='event'?'整场':o.scope==='table'?o.target+' 号台':'对局 #'+o.target}));
      this.setData({...c,staff,mode:modes.indexOf(c.mode),error:''});
    }catch(e){if(revision===this.revision)this.setData({error:e.message,title:'',staff:[],ended:true,number:'',target:''});}
  },
  input(e){const key=e.currentTarget.dataset.key;this.setData({[key]:['scope','mode','duty'].includes(key)?Number(e.detail.value):e.detail.value});},
  async save(e){
    if(this.data.busy||this.data.ended||!this.data.title)return;
    const {action,id}=e.currentTarget.dataset;
    const {mode,double_check,duty,scope,target,number}=this.data;
    if(action==='revoke'&&!(await wx.showModal({title:'撤销现场授权',content:'撤销后立即失效，已确认成绩保留。'})).confirm)return;
    const payload=action==='mode'?{mode:modes[mode],double_check}:action==='grant'?{number,duty:duty?'ref':'score',scope:scopes[scope],target}:{staffId:id};
    this.revision=(this.revision||0)+1;
    this.setData({busy:true});
    try{
      await api('official/'+this.id+'/'+action,payload);
      this.setData({number:'',target:''});
      await this.refresh();wx.showToast({title:'已保存'});
    }catch(e){
      if(e.uncertainWrite){
        this.revision++;
        this.setData({error:e.message,title:'',staff:[],ended:true,number:'',target:''});
      }else this.setData({error:e.message});
    }finally{this.setData({busy:false});}
  },
});
