const target = require('./target');

function checkAccount() {
  if (wx.getAccountInfoSync?.().miniProgram?.envVersion !== 'trial' ||
      target.cloudEnv !== 'qtwtest-d0g01s0jma94e8225' || target.cloudService !== 'qtw-test-api') {
    throw Error('仅允许上海联测体验版演练');
  }
  if (wx.getAccountInfoSync?.().miniProgram?.appId !== target.appId) {
    throw Error(`账号不匹配，请从${target.displayName}进入`);
  }
  if (!target.cloudEnv || !target.cloudService) {
    throw Error(`${target.displayName}尚未连接独立云服务，暂时无法访问`);
  }
}

module.exports = {
  ...target,
  checkAccount,
  eventPromotion: {
    title: `${target.displayName} · 乒乓球积分赛`,
    description: '了解水平分、赛季分与参赛分组',
    action: '查看计分与分组',
    url: '/pages/rules/index'
  }
};
