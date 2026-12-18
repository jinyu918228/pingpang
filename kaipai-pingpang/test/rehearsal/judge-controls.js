module.exports = {
  onLoad() {this.path='draw/1';},
  onShow() {
    wx.hideShareMenu();
    return this.refresh();
  },
  fillExample() {
    if (!this.data.judge || this.data.busy) return;
    const injury=this.data.page.completed===0;
    const fields={reason:injury?'左方受伤，无法继续比赛':'右方未到场，未开打',partial:injury?'11:8 3:5':''};
    for (const [key,value] of Object.entries(fields))
      this.judgeInput({currentTarget:{dataset:{key}},detail:{value}});
  },
  restart() {
    if (this.data.busy || this.data.loading) return;
    api.reset();
    return this.refresh();
  },
};
