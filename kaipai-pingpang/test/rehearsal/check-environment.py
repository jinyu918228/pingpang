"""Offline cross-environment check. No upload, network, persistent build or real IDs for test resources."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import os
import re
import runpy
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import build


def rewrite(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        raise ValueError(f"请重新核对演练副本 {path.name}: {old[:32]}")
    path.write_text(text.replace(old, new))


def restrict_rehearsal(stage):
    """Exercise candidate restrictions in the throwaway fixture only, not the release."""
    client, server = stage / "wechat", stage / "cloudrun"
    # Neither a release build nor a mixed target must even reach cloud.init.
    rewrite(client / 'config.js', 'function checkAccount() {', """function checkAccount() {
  if (wx.getAccountInfoSync?.().miniProgram?.envVersion !== 'develop' ||
      target.cloudEnv !== 'qtwtest.invalid' || target.cloudService !== 'qtw-test-api') {
    throw Error('仅允许本机演练副本');
  }""")
    rewrite(server / 'guard.js', 'function checkEnvironment(env) {', """function checkEnvironment(env) {
  if (env.CBR_ENV_ID !== 'qtwtest.invalid' || env.WECHAT_SECRET ||
      env.MYSQL_ADDRESS !== 'mysql.qtwtest.invalid:3306') throw Error('演练云环境或连接配置不符');""")
    # A second service could have the same AppID and policy version. Use an
    # anonymous routing check before login. This marker is not authentication.
    rewrite(client / 'api.js', "'X-WX-SERVICE':cloudService",
            "'X-WX-SERVICE':cloudService,'X-QT-Rehearsal':cloudEnv")
    rewrite(server / 'guard.js', 'function checkGateway(headers, path, token, fail) {',
            """function checkGateway(headers, path, token, fail) {
  if (headers['x-qt-rehearsal'] !== target.cloudEnv) fail(403, '请从演练副本访问');""")
    rewrite(server / 'features/privacy.js', "path==='/api/privacy/version'&&method==='GET')return {policy};",
            "path==='/api/privacy/version'&&method==='GET')return {policy,rehearsal:'qtwtest.invalid'};")
    rewrite(client / 'api.js', 'if (!version?.policy)',
            "if (version?.rehearsal!==cloudEnv) throw Error('演练服务不匹配');\n      if (!version?.policy)")

    # Do not let a matching event number cross between copies of the same AppID.
    for name in ['events', 'team']:
        page = client / 'pages' / name / 'index.js'
        body, count = re.subn(r'^  onShareAppMessage\(.*?^  },\n', '', page.read_text(), flags=re.M | re.S)
        if count != 1:
            raise ValueError('请重新核对分享入口 ' + name)
        page.write_text(body)
    events = client / 'pages/events/index.js'
    rewrite(events, 'const id=Number(options.event);', 'wx.hideShareMenu();\n    const id=Number(options.rehearsalEvent);')
    template = events.with_suffix('.wxml')
    body, count = re.subn(r'^ *<button [^\n]*open-type="share"[^\n]*</button>\n', '', template.read_text(), flags=re.M)
    if count != 2:
        raise ValueError('请重新核对演练分享按钮')
    template.write_text(body)
    rewrite(template, '/pages/team/index?eventId=', '/pages/team/index?rehearsalEventId=')
    team = client / 'pages/team/index.js'
    rewrite(team, 'this.id = Number(options.eventId);', """wx.hideShareMenu();
    this.id = Number(options.rehearsalEventId);
    if (!Number.isSafeInteger(this.id) || this.id <= 0)
      return this.setData({loading:false,error:'请从演练赛事进入'});""")
    for method in ['onShow()', 'async refresh()']:
        rewrite(team, method + ' {', method + ' {\n    if (!this.path) return;')
    profile = client / 'pages/profile/index.wxml'
    rows = [line for line in profile.read_text().splitlines() if 'bindtap="copyBattleCard"' in line]
    if len(rows) != 1:
        raise ValueError('请重新核对战绩分享入口')
    rewrite(profile, rows[0], '')


def prepare_test_copy(stage, production, *, shanghai=False):
    # This placeholder cannot resolve to a real cloud environment.
    test = dict(production, cloudEnv="qtwtest.invalid", cloudService="qtw-test-api",
                database="qt_acceptance", dbUser="qt_test_user")
    if shanghai:
        test["cloudEnv"] = "qtwtest-d0g01s0jma94e8225"
    build.prepare(stage, test)
    client = stage / "wechat"
    keys = ["draw-focus-event", "publish-club-id", "my-clubs", "my-events",
            "ranking-range-v1-", "pingpang-font"]
    found = set()
    for path in client.rglob("*.js"):
        source = path.read_text()
        for key in keys:
            before = "'" + key + "'"
            if before in source:
                found.add(key)
                source = source.replace(before, "'qtwtest:" + key + "'")
        source = source.replace("'/event-cover.jpg'", "'/qtwtest-event-cover.jpg'")
        path.write_text(source)
    assert found == set(keys)
    assert "'/qtwtest-event-cover.jpg'" in (client / "pages/events/index.js").read_text()
    restrict_rehearsal(stage)
    if shanghai:
        guard = stage / "cloudrun/guard.js"
        rewrite(guard, "env.MYSQL_ADDRESS !== 'mysql.qtwtest.invalid:3306'", """!validAddress(env.MYSQL_ADDRESS) || env.MYSQL_ADDRESS !== env.QT_TEST_DB_ADDRESS""")
        rewrite(guard, "function checkEnvironment(env) {", """function validAddress(value) {
  if (typeof value !== 'string') return false;
  const [host,port,...extra] = value.split(':');
  const octets = host.split('.');
  if (extra.length || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port)>65535 ||
      octets.length!==4 || !octets.every(x=>/^(0|[1-9][0-9]{0,2})$/.test(x) && Number(x)<=255)) return false;
  const [a,b] = octets.map(Number);
  return a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168);
}

function checkEnvironment(env) {""")
        for file in [guard, client / "config.js", stage / "cloudrun/features/privacy.js"]:
            rewrite(file, "qtwtest.invalid", test["cloudEnv"])
        rewrite(client / "config.js", "仅允许本机演练副本", "仅允许上海联测开发版演练")
        rewrite(client / "project.config.json", '"kaipai-pingpang"', '"qtw-test-only"')
        pages = json.loads((client / "app.json").read_bytes())["pages"]
        for page in pages:
            path = client / (page + ".json")
            config = json.loads(path.read_bytes())
            config["navigationBarTitleText"] = "【联测】" + config["navigationBarTitleText"]
            config["navigationBarBackgroundColor"] = "#92400E"
            path.write_bytes(build.encoded(config))
    for path in stage.rglob("*"):
        if path.is_file():
            raw = path.read_bytes()
            for key in ["cloudEnv", "cloudService", "database", "dbUser"]:
                assert production[key].encode() not in raw, (path.name, key)
            if client in path.parents and path.suffix in ('.wxml', '.js'):
                if re.search(r"""onShare(AppMessage|Timeline)|showShareMenu|open-type\s*=\s*['"]share""", raw.decode()):
                    raise ValueError('演练副本仍含分享入口 ' + str(path.relative_to(stage)))
    assert json.loads((stage / "cloudrun/target.json").read_text()) == test
    # Import privacy and moderation functions locally. Do not install packages
    # or make the MySQL driver or any real service configuration available.
    server = stage / 'cloudrun'
    packages = json.loads((server / 'package-lock.json').read_bytes())['packages']
    (server / 'node_modules').mkdir()
    for name in ['jpeg-js', 'pngjs']:
        key = 'node_modules/' + name
        module = ROOT / 'cloudrun' / key
        if json.loads((module / 'package.json').read_bytes())['version'] != packages[key]['version']:
            raise ValueError('本机依赖版本不符 ' + name)
        (server / key).symlink_to(module, target_is_directory=True)


if __name__ == "__main__":
    build.RELEASE = runpy.run_path(str(build.BASE / "tools/package-release.py"))
    with TemporaryDirectory(prefix="qt-offline-env-") as directory:
        root = Path(directory)
        prepare_test_copy(root, build.read_target())
        subprocess.run(["node", Path(__file__).with_name("check-environment.mjs"), root],
                       check=True, cwd=ROOT, env={"PATH": os.environ['PATH']})
