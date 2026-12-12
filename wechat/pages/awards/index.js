const api=require('../../api');
const theme=require('../../theme');
Page({
  data:{people:[],busy:false,reason:'',error:'',loading:true},
  onLoad(options){this.id=Number(options.eventId);theme.apply(this);this.load();},
  async load(){
    this.setData({loading:true,error:'',reason:'',title:'',people:[]});
    try{
      const sheet=await api('awards/'+this.id);
      const options=[{label:'暂不发分',code:null},...sheet.options];
      const people=sheet.people.map(p=>{
        const index=Math.max(0,options.findIndex(o=>o.code===p.placement));
        return {...p,index,original:index};
      });
      this.setData({title:sheet.title,people,options,version:sheet.version,
        labels:options.map(o=>o.code?o.label+' · '+o.points+' 分':o.label)});
    }catch(e){this.setData({error:e.message});}
    finally{this.setData({loading:false});}
  },
  pick(e){
    const i=e.currentTarget.dataset.index,value=Number(e.detail.value);
    if(!value&&this.data.people[i].original)return this.setData({error:'已有名次请改选正确档位，不能直接清空'});
    this.setData({['people['+i+'].index']:value,error:''});
  },
  note(e){this.setData({reason:e.detail.value});},
  async submit(){
    if(this.data.busy)return;
    const {people,options,version,reason}=this.data;
    const changed=people.filter(p=>p.index!==p.original);
    if(!changed.length)return this.setData({error:'请先选择要登记或调整的名次'});
    const preview=changed.map(p=>p.nickname+' '+p.number+' '+options[p.original].label+' → '+options[p.index].label).join('\n');
    this.setData({busy:true,error:''});
    try{
      if(!(await wx.showModal({title:'核对 '+changed.length+' 人的名次',content:preview,confirmText:'确认提交'})).confirm)return;
      const awards=changed.map(p=>({player_id:p.id,placement:options[p.index].code}));
      const res=await api('events/'+this.id+'/award-qp',{version,awards,reason});
      await this.load();
      wx.showToast({title:res.message||'名次已登记',icon:'none'});
    }catch(e){this.setData({error:e.message});}finally{this.setData({busy:false});}
  }
});
