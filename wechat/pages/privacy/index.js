const theme = require('../../theme');

Page({
  data: {largeFont: false, canOpenGuide: typeof wx.openPrivacyContract === 'function'},
  onShow() { theme.apply(this); },
  openGuide() {
    if (!this.data.canOpenGuide) return;
    wx.openPrivacyContract({
      fail: () => wx.showToast({title: '暂时无法打开，请稍后再试', icon: 'none'}),
    });
  },
});
