import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Each simulated phone has its own client, session state and page instances.
export const source = file => readFileSync(new URL('../wechat/' + file, import.meta.url), 'utf8');

export function loadWechatPages(wx, setTimeoutFn = setTimeout, getCurrentPages = () => [], readSource = source) {
  function load(name, deps = {}) {
    const module = { exports: {} };
    const Page = page => {
      page.setData = update => {
        for (const [key, value] of Object.entries(update)) {
          const path = key.replace(/\[(\d+)\]/g, '.$1').split('.');
          const field = path.pop();
          const target = path.reduce((obj, k) => obj[k], page.data);
          target[field] = value;
        }
      };
      module.exports = page;
    };
    runInNewContext(readSource(name + '.js'), { wx, module, Page, App:app=>{module.exports=app;},
      setTimeout: setTimeoutFn, clearTimeout, getCurrentPages,
      setInterval: () => 1, clearInterval() {}, require: key => deps[key] });
    return module.exports;
  }
  const config = load('config', { './target': load('target') });
  const api = load('api', { './config': config });
  const media = load('media');
  const deps = { '../../api': api, '../../config': config, '../../theme': { apply() {} }, '../../utils': load('utils'), '../../media': media };
  const openProfile = () => load('pages/profile/index', deps);
  return {
    config, api, media, app:load('app',{'./api':api,'./config':config}), openProfile, profile: openProfile(),
    auth: load('pages/auth/index', deps),
    openEvents: () => load('pages/events/index', deps),
    openTeam: () => load('pages/team/index', deps),
    openDraw: () => load('pages/draw/index', deps),
    openOfficial: () => load('pages/official/index', deps),
    openManage: () => load('pages/manage/index', deps),
    privacy: load('pages/privacy/index', deps),
    identity: load('pages/identity/index', deps),
  };
}
