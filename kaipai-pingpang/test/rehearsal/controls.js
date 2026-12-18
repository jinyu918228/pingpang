  onShow() {
    wx.hideShareMenu();
    return this.refresh();
  },

  prefill(fields) {
    const values = {title:'球台网邀请体验赛', scope:'invited', invitees:'QT-90000001',
      drawMode:'manual', offer_minutes:0, capacity:'2', fee_yuan:'0'};
    for (const f of fields) {
      if (Object.prototype.hasOwnProperty.call(values,f.key)) {
        f.value=values[f.key];
        f.hidden=false;
        if (f.options) f.display=f.options.find(o=>o.id===f.value).nickname;
      }
    }
    this.setData({preview:fields.filter(f=>['title','club_id','tier','scope','invitees','capacity','fee_yuan'].includes(f.key))
      .map(f=>({label:({invitees:'受邀编号',fee_yuan:'赛务费'})[f.key]||f.label,
        value:f.key==='fee_yuan'?'0 元':f.display||f.value}))});
  },

  async restart() {
    if (this.data.busy || this.data.loading) return;
    api.reset();
    this.cancel();
    this.invitedId=null;
    this.focused=null;
    this.setData({completed:false,expandedEvent:null,detailId:null});
    await this.refresh();
  },
