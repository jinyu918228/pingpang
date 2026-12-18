// Copied only into the optional standalone offline preview.
module.exports = {
  confirmExample(dialog) {
    const expected=this.data.page.completed===0?'确认 林一 弃权':'确认 吴四 弃权';
    if (dialog.title!==expected) throw Error('弃权人不一致，演练停止');
    return dialog.success({confirm:true,cancel:false});
  },
  async runDemo() {
    if (this.data.running) return;
    this.started=true;
    this.setData({running:true});
    try {
      await this.refresh();
      for (const [index,side] of [[0,'a'],[1,'b']]) {
        const current=this.data.page;
        if (!current || current.completed!==index) throw Error('演练对局顺序不一致');
        this.openJudge({currentTarget:{dataset:{index,id:current.games[index][side]}}});
        this.fillExample();
        await this.submitJudge();
        if (this.data.error) return;
        const updated=this.data.page;
        const game=updated.games[index];
        if (updated.completed!==index+1 || game.match!==101+index ||
            game.withdrawn_player!==current.games[index][side] ||
            game.win!==(index===0?12:13) ||
            (index===0?JSON.stringify(game.partial)!=='[[11,8],[3,5]]':game.partial.length!==0))
          throw Error('演练回执核对未通过');
      }
    } catch (error) {
      this.setData({error:error.message});
    } finally {
      this.setData({running:false});
    }
  },
};
