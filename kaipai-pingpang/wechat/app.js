const {cloudEnv, checkAccount} = require('./config');

App({
  onLaunch() {
    // Requests repeat this check so the page can display the reason without sending data.
    if (!cloudEnv || !wx.cloud) return;
    try { checkAccount(); } catch { return; }
    wx.cloud.init({ env: cloudEnv });
  },
  onShow() {
    if (!cloudEnv || !wx.cloud) return;
    // Also cover pages that do not fetch data again when the app resumes.
    return require('./api').checkUpdates().catch(error=>{
      wx.showToast({title:error.message||'请重新核对隐私政策',icon:'none'});
    });
  }
});
