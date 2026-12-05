// Use the environment ID linked to this AppID when the cloud service is deployed.
module.exports = {
  cloudEnv: 'prod-d1gs40nlv582ec5b7',
  cloudService: 'pingpang-api',
  apiBase: 'http://127.0.0.1:3000/api/',
  // Set to null to hide the banner. Use a registered non-tab page for the URL.
  eventPromotion: {
    title: '球台乒乓积分赛',
    description: '了解水平分、赛季分与参赛分组',
    action: '查看计分与分组',
    url: '/pages/rules/index'
  }
};
