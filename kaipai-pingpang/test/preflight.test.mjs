// Offline inspection of the generated client. No IDE, account, network or backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import {lstatSync, readFileSync, readdirSync} from 'node:fs';
import {join, posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {crc32, inflateSync} from 'node:zlib';

const root = fileURLToPath(new URL('../wechat', import.meta.url));
const files = new Map();
function inventory(dir = '') {
  const base = join(root, dir);
  assert.ok(lstatSync(base).isDirectory(), '目录不能是链接 ' + dir);
  for (const entry of readdirSync(base, {withFileTypes: true})) {
    const name = posix.join(dir, entry.name);
    if (entry.isDirectory()) inventory(name);
    else {
      assert.ok(entry.isFile(), '不允许链接或特殊文件 ' + name);
      files.set(name, lstatSync(join(root, name)).size);
    }
  }
}
inventory();
function read(name) {
  assert.ok(files.get(name) > 0, '文件缺失、大小写不符或为空 ' + name);
  return readFileSync(join(root, name));
}
const text = name => read(name).toString('utf8');
const json = name => JSON.parse(text(name));
const app = json('app.json');
const project = json('project.config.json');
const privateConfig = 'project.private.config.json';
const tabs = app.tabBar.list.map(tab => tab.pagePath);
const components = Object.values(app.usingComponents).map(path => path.replace(/^\//, ''));
const routes = [...app.pages, ...components];
const manifest = new Set(['api.js','app.js','app.json','app.wxss','config.js','media.js',
  'project.config.json','score.wxml','sitemap.json','target.js','theme.js','utils.js','assets/share.png']);
for (const route of routes) {
  assert.match(route, /^(pages|components)\/[a-z0-9-]+\/index$/);
  for (const ext of ['js','json','wxml','wxss']) manifest.add(route + '.' + ext);
}
for (const tab of app.tabBar.list) {
  for (const icon of [tab.iconPath, tab.selectedIconPath]) {
    assert.match(icon, /^assets\/tabs\/[a-z0-9-]+\.png$/);
    manifest.add(icon);
  }
}

test('发布文件逐一对应构建清单，统计本地主包源码体积', t => {
  // Includes the independent share cover added by build.py.
  const names = [...files.keys()].filter(name => name !== privateConfig);
  assert.deepEqual(names.sort(), [...manifest].sort());
  for (const name of names) assert.ok(files.get(name) > 0, name + ' 为空');
  const bytes = names.reduce((n, name) => n + files.get(name), 0);
  t.diagnostic(names.length + ' 个文件，源码共 ' + bytes + ' 字节。已排除开发工具私有配置，编译体积需在微信开发者工具核对');
  assert.ok(bytes < 2 * 1024 * 1024, '超过本地源码体积预警线 2 MiB');
});

test('正式工程配置、域名检查、云端目标及索引范围', () => {
  assert.equal(project.compileType, 'miniprogram');
  assert.equal(project.miniprogramRoot, './');
  assert.equal(project.appid, 'wxbeb5aa45e6b25ae6');
  assert.equal(project.projectname, 'kaipai-pingpang');
  assert.equal(project.setting.urlCheck, true);
  if (files.has(privateConfig)) assert.notEqual(json(privateConfig).setting?.urlCheck, false);
  assert.deepEqual(project.packOptions, {ignore: [], include: []});
  assert.ok(!app.debug && !app.plugins && !app.subPackages && !app.subpackages);
  assert.equal(app.sitemapLocation, 'sitemap.json');
  assert.deepEqual(json(app.sitemapLocation).rules, [{action:'disallow',page:'*'}]);
  const target = load('target.js');
  assert.deepEqual(Object.keys(target).sort(), ['appId','cloudEnv','cloudService','displayName']);
  assert.equal(target.appId, project.appid);
  assert.equal(target.cloudEnv, 'qtwprod-d1gjhryr711fe7524');
  assert.equal(target.cloudService, 'kaipai-pp-api');
  assert.equal(target.displayName, app.window.navigationBarTitleText);
});

test('客户端无明显密钥、数据库连接、演练配置或直连外部接口', () => {
  // Never print matching lines. Unknown files are rejected by the manifest without reading them.
  const risks = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:MYSQL_PASSWORD|DATABASE_URL|WECHAT_SECRET|APP_SECRET|AppSecret|SecretAccessKey)\b/i,
    /\b(?:password|secret|sessionToken|access_token|privateKey)["']?\s*[:=]\s*["'][^"']+["']/i,
    /\b(?:wx4bcf9477f3b7080c|prod-d1gs40nlv582ec5b7|pingpang-api|localhost|127\.0\.0\.1|qiutai-offline-rehearsal|QT-90000001)\b/,
    /(?:https?|wss?|mysql|postgres(?:ql)?):\/\/|\bwx\.(?:request|connectSocket|downloadFile|uploadFile|navigateToMiniProgram)\s*\(/i,
  ];
  for (const name of manifest) {
    if (name.endsWith('.png')) continue;
    // WXML password="{{true}}" masks input. A hardcoded value in that field is still forbidden.
    const body = name.endsWith('.wxml') ? text(name).replace(/\bpassword="{{true}}"/g, '') : text(name);
    for (const risk of risks) assert.ok(!risk.test(body), name + ' 请核对风险规则 ' + risk);
  }
});

test('底部导航的普通与选中图标均存在，PNG 尺寸和校验码正常', t => {
  const icons = new Set();
  for (const tab of app.tabBar.list) {
    assert.ok(tab.text.trim() && app.pages.includes(tab.pagePath));
    for (const name of [tab.iconPath, tab.selectedIconPath]) {
      const png = read(name);
      assert.ok(!icons.has(name) && png.length < 40 * 1024, name);
      icons.add(name);
      assert.equal(png.subarray(0,8).toString('hex'), '89504e470d0a1a0a', name);
      assert.equal(png.toString('ascii',12,16), 'IHDR', name);
      const width = png.readUInt32BE(16);
      assert.ok(width > 0 && width === png.readUInt32BE(20), name);
      const chunks = [];
      let type;
      for (let pos = 8; pos < png.length;) {
        assert.notEqual(type, 'IEND', name);
        const end = pos + 8 + png.readUInt32BE(pos);
        assert.ok(end + 4 <= png.length, name);
        type = png.toString('ascii', pos + 4, pos + 8);
        assert.equal(crc32(png.subarray(pos + 4, end)), png.readUInt32BE(end), name);
        if (type === 'IDAT') chunks.push(png.subarray(pos + 8, end));
        pos = end + 4;
      }
      assert.equal(type, 'IEND', name);
      assert.ok(inflateSync(Buffer.concat(chunks), {maxOutputLength: 4*1024*1024}).length, name);
    }
  }
  t.diagnostic(icons.size + ' 个图标');
});

// Execute registration only. No real wx object, node dependencies or page lifecycles.
const modules = new Map(), registered = new Map();
function load(name) {
  if (modules.has(name)) return modules.get(name);
  assert.ok(manifest.has(name) && name.endsWith('.js'), '未打包的脚本 ' + name);
  const module = {exports:{}};
  const register = (kind, options) => {
    assert.ok(!registered.has(name), '重复注册 ' + name);
    registered.set(name, {kind, options});
  };
  runInNewContext(text(name), {
    module, wx: Object.freeze({}),
    App: opts => register('App', opts), Page: opts => register('Page', opts),
    Component: opts => register('Component', opts),
    require: path => {
      assert.match(path, /^\.{1,2}\//);
      return load(posix.join(posix.dirname(name), path.endsWith('.js') ? path : path + '.js'));
    }
  }, {filename:name, timeout:1000});
  modules.set(name, module.exports);
  return module.exports;
}
function definition(route, expected = 'Page') {
  const name = route + '.js';
  load(name);
  const registration = registered.get(name);
  assert.equal(registration?.kind, expected, name);
  return registration.options;
}

test('应用、页面和组件正常注册，依赖齐全且启用的下拉刷新有处理函数', t => {
  assert.equal(typeof definition('app','App').onLaunch, 'function');
  for (const route of routes) {
    const settings = json(route + '.json');
    if (components.includes(route)) {
      assert.equal(settings.component, true, route);
      const component = definition(route,'Component');
      for (const property of Object.values(component.properties)) {
        if (typeof property.observer === 'string') assert.equal(typeof component.methods[property.observer], 'function', route);
      }
    } else {
      const page = definition(route);
      assert.ok(settings.navigationBarTitleText?.trim(), route);
      if (settings.enablePullDownRefresh ?? app.window.enablePullDownRefresh) {
        assert.equal(typeof page.onPullDownRefresh, 'function', route);
      }
    }
  }
  for (const name of manifest) if (name.endsWith('.js')) assert.ok(modules.has(name), '未引用脚本 ' + name);
  t.diagnostic(app.pages.length + ' 个页面，' + components.length + ' 个组件');
});

// Tokenize the project's WXML subset, keeping > and < inside quoted expressions intact.
function* tags(name, parents = []) {
  assert.ok(!parents.includes(name) && manifest.has(name), '循环引用或文件缺失 ' + name);
  const body = text(name).replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  for (const [raw, close, tag, content] of body.matchAll(/<(\/?)([\w-]+)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/g)) {
    if (close) {
      assert.equal(stack.pop(), tag, name + ' 标签不匹配 ' + raw);
      continue;
    }
    if (!raw.endsWith('/>')) stack.push(tag);
    const attrs = Object.create(null);
    for (const [, key, , value] of content.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)) {
      assert.ok(!(key in attrs), name + ' 重复属性 ' + key);
      attrs[key] = value;
    }
    if (tag === 'include') yield* tags(posix.join(posix.dirname(name), attrs.src), [...parents, name]);
    else yield {tag, attrs, name};
  }
  assert.deepEqual(stack, [], name + ' 标签未闭合');
}

test('逐页核对模板、共享记分表、图片引用和事件绑定', t => {
  const builtins = new Set('block button checkbox checkbox-group form image input label navigator picker progress scroll-view switch template text view'.split(' '));
  let count = 0;
  for (const route of routes) {
    const methods = components.includes(route) ? definition(route,'Component').methods : definition(route);
    const nodes = [...tags(route + '.wxml')];
    assert.ok(nodes.length, route);
    const templates = nodes.filter(n => n.tag === 'template' && n.attrs.name).map(n => n.attrs.name);
    for (const {tag, attrs, name} of nodes) {
      assert.ok(builtins.has(tag) || Object.hasOwn(app.usingComponents, tag), name + ' 未注册组件 ' + tag);
      if (tag === 'template' && attrs.is) assert.ok(templates.includes(attrs.is), name + ' 引用未知模板 ' + attrs.is);
      if (tag === 'image' || tag === 'public-photo') {
        assert.ok(attrs.src, name + ' 缺少图片路径');
        if (!/^{{.+}}$/.test(attrs.src)) read(attrs.src.startsWith('/') ? attrs.src.slice(1) : posix.join(posix.dirname(name), attrs.src));
      }
      for (const [key, handler] of Object.entries(attrs)) {
        if (!/^(?:capture-)?(?:mut-bind|bind|catch):?[\w-]+$/.test(key)) continue;
        assert.ok(Object.hasOwn(methods, handler) && typeof methods[handler] === 'function', route + ' 引用 ' + name + ' 缺少 ' + key + '=' + handler);
        count++;
      }
      const type = attrs['open-type'];
      if (attrs.name === 'password') {
        assert.equal(attrs.password, '{{true}}', name);
        assert.ok(!attrs.value || /^{{[\w.]+}}$/.test(attrs.value), name + ' 密码框不应填入固定值');
      }
      if (type === 'share') {
        assert.equal(typeof methods.onShareAppMessage, 'function', route);
        assert.equal(attrs['data-id'], '{{item.id}}', route);
      }
      if (type === 'chooseAvatar' || type === 'getPhoneNumber') assert.ok(attrs['bind' + type.toLowerCase()], route);
    }
  }
  for (const file of [...manifest].filter(name => name.endsWith('.wxss'))) {
    for (const [, path] of text(file).matchAll(/(?:@import\s+|url\(\s*)["']?([^"'\s)]+)/g)) {
      if (!path.startsWith('data:')) read(path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(file),path));
    }
  }
  t.diagnostic(count + ' 处事件绑定，按使用共享模板的页面分别计数');
});

test('普通跳转与底部导航分别匹配，所有页面都能从主入口到达', t => {
  assert.equal(app.pages[0], 'pages/events/index');
  assert.deepEqual(tabs, ['events','rankings','clubs','profile'].map(p => 'pages/' + p + '/index'));
  assert.equal(new Set(app.pages).size, app.pages.length);
  const graph = new Map(app.pages.map(page => [page, new Set()]));
  let count = 0;
  function link(from, method, url) {
    assert.match(url, /^\/pages\/[a-z0-9-]+\/index(?:\?|$)/, from);
    const [path, query] = url.substring(1).split('?');
    assert.ok(graph.has(path), from + ' 跳到未注册页面 ' + path);
    if (method === 'switchTab') {
      assert.ok(tabs.includes(path) && query == null, from + ' 无效的底部导航 ' + url);
    } else if (method !== 'reLaunch') {
      assert.ok(['navigate','navigateTo','redirect','redirectTo'].includes(method) && !tabs.includes(path), from + ' 跳转方式错误 ' + url);
    }
    if (/^pages\/(team|draw|official|awards)\//.test(path)) {
      assert.match(query || '', /(?:^|&)eventId=.+/, from + ' 缺少赛事编号');
    }
    graph.get(from)?.add(path);
    count++;
  }
  for (const page of app.pages) {
    for (const {tag, attrs} of tags(page + '.wxml')) {
      if (tag !== 'navigator') continue;
      const url = attrs.url === '{{eventPromotion.url}}' ? definition(page).data.eventPromotion.url : attrs.url;
      link(page, attrs['open-type'] || 'navigate', url);
    }
  }
  for (const name of manifest) {
    if (!name.endsWith('.js')) continue;
    const body = text(name), page = name.slice(0,-3);
    for (const call of body.matchAll(/\bwx\.(navigateTo|redirectTo|switchTab|reLaunch)\s*\(/g)) {
      const expression = body.slice(call.index + call[0].length).match(/^\s*\{\s*url\s*:\s*([^,}]+)/)?.[1]?.trim();
      assert.ok(expression, '需复核跳转 ' + name);
      if (expression === "'/pages/'+s.tab+'/index'") {
        const choices = [...body.matchAll(/\btab:\s*['"]([\w-]+)['"]/g)].map(m => m[1]);
        assert.ok(choices.length, name);
        for (const tab of choices) link(page, call[1], '/pages/' + tab + '/index');
      } else {
        // A dynamic suffix may supply query values only, never the destination.
        const parts = expression.match(/^(['"])([^'"]+)\1(.*)$/);
        assert.ok(parts && (!parts[3] || (parts[2].includes('?') && /^\s*\+/.test(parts[3]))), '未知跳转表达式 ' + name);
        link(page, call[1], parts[2] + (parts[3] ? 'value' : ''));
      }
    }
  }
  const reached = new Set(tabs);
  for (const page of reached) for (const next of graph.get(page)) reached.add(next);
  assert.deepEqual([...reached].sort(), [...app.pages].sort());
  t.diagnostic(count + ' 处跳转或动态分支，' + reached.size + ' 个页面有入口');
});

test('赛事列表、历史赛事及团体赛分享链接可由接收页还原正确赛事', () => {
  const events = definition('pages/events/index');
  const team = definition('pages/team/index');
  const sample = {
    ...events, data:{...events.data, events:[{id:31, title:'本地赛'}], history:[{id:72, title:'历史赛'}]},
  };
  for (const id of [31,72]) {
    const share = sample.onShareAppMessage({target:{dataset:{id:String(id)}}});
    assert.equal(share.path, '/pages/events/index?event=' + id);
    assert.ok(share.title.includes(id === 31 ? '本地赛' : '历史赛'));
    const receiver = {setData(data) { this.data = data; }};
    events.onLoad.call(receiver, Object.fromEntries(new URLSearchParams(share.path.split('?')[1])));
    assert.equal(receiver.invitedId, id);
    assert.equal(receiver.data.expandedEvent, id);
  }
  assert.equal(sample.onShareAppMessage().path, '/pages/events/index');
  assert.equal(sample.onShareAppMessage({target:{dataset:{id:99}}}).path, '/pages/events/index');
  const teamShare = team.onShareAppMessage.call({id:81, data:{event:{title:'本地团体赛'}}});
  assert.equal(teamShare.path, '/pages/team/index?eventId=81');
  const receiver = {};
  team.onLoad.call(receiver, Object.fromEntries(new URLSearchParams(teamShare.path.split('?')[1])));
  assert.equal(receiver.path, 'team/81');
});
