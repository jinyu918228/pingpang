const api=require('../../api');
const theme=require('../../theme');
Page({
  data:{people:[],busy:false,reason:'',error:'',loading:true},
  onLoad(options){this.id=Number(options.eventId);theme.apply(this);this.load();},
  async load(){
    this.setData({loading:true,error:'',reason:'',title:'',people:[]});
    try{
      const sheet=await api('awards/'+this.id);
      const people=sheet.people.map(p=>{
        const options=[p.placement?{label:'撤销名次及本场赛季分',code:'withdraw'}:{label:'暂不发分',code:null},
          ...(p.withdrawOnly?[]:sheet.options)];
        // Keep a historical placement visible even if it can no longer be issued.
        if(p.placement&&!options.some(o=>o.code===p.placement))
          options.push({code:p.placement,label:p.priorLabel||'原名次',points:p.points});
        const index=Math.max(0,options.findIndex(o=>o.code===p.placement));
        const labels=options.map(o=>o.points!=null?o.label+' · '+o.points+' 分':o.label);
        return {...p,options,labels,index,original:index};
      });
      this.setData({title:sheet.title,people,version:sheet.version});
    }catch(e){this.setData({error:e.message});}
    finally{this.setData({loading:false});}
  },
  pick(e){
    const i=e.currentTarget.dataset.index,value=Number(e.detail.value);
    this.setData({['people['+i+'].index']:value,error:''});
  },
  note(e){this.setData({reason:e.detail.value});},
  async submit(){
    if(this.data.busy)return;
    const {people,version,reason}=this.data;
    const changed=people.filter(p=>p.index!==p.original);
    if(!changed.length)return this.setData({error:'请先选择要登记或调整的名次'});
    if(changed.some(p=>p.options[p.index].code==='withdraw')&&!reason.trim())
      return this.setData({error:'请填写撤销原因，待平台复核通过后才会扣回赛季分'});
    const preview=changed.map(p=>p.nickname+' '+p.number+' '+p.labels[p.original]+' → '+p.labels[p.index]).join('\n');
    this.setData({busy:true,error:''});
    try{
      if(!(await wx.showModal({title:'核对 '+changed.length+' 人的名次',content:preview,confirmText:'确认提交'})).confirm)return;
      const awards=changed.map(p=>({player_id:p.id,placement:p.options[p.index].code}));
      const res=await api('events/'+this.id+'/award-qp',{version,awards,reason});
      await this.load();
      wx.showToast({title:res.message||'名次已登记',icon:'none'});
    }catch(e){this.setData({error:e.message});}finally{this.setData({busy:false});}
  }
});
