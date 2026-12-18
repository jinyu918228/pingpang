"""Build a Shanghai preview or trial pair locally. No cloud calls."""
from pathlib import Path
from tempfile import TemporaryDirectory
import argparse
import os
import runpy
import subprocess
import sys

if not __debug__:
    raise SystemExit('须启用断言')
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--trial', action='store_true', help='仅用于微信体验版，拒绝开发版与正式版')
parser.add_argument('--cold-probe', action='store_true', help='仅限上海体验版，显示首次协议核对的脱敏诊断')
args = parser.parse_args()
trial = args.trial
if args.cold_probe and not trial:
    parser.error('--cold-probe 须与 --trial 同用')
here = Path(__file__).resolve().parent
fixture = runpy.run_path(str(here / 'check-environment.py'))
build = fixture['build']
root = build.ROOT
build.RELEASE = runpy.run_path(str(build.BASE / 'tools/package-release.py'))
compiler = Path(os.environ.get('WECHAT_COMPILER_HOME',
    '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'))
subprocess.run([sys.executable, '-B', 'build.py', '--check'], cwd=root, check=True)
out = root / 'output'
if out.is_symlink():
    raise SystemExit('输出目录不可为链接')
out.mkdir(exist_ok=True)
with TemporaryDirectory() as tmp:
    stage = Path(tmp)
    fixture['prepare_test_copy'](stage, build.read_target(), shanghai=True)
    client = stage / 'wechat'
    mode = '--shanghai'
    if trial:
        # Separate artifacts, each accepting exactly one WeChat runtime.
        rewrite = fixture['rewrite']
        rewrite(client / 'config.js', "envVersion !== 'develop'", "envVersion !== 'trial'")
        rewrite(client / 'config.js', '仅允许上海联测开发版演练', '仅允许上海联测体验版演练')
        rewrite(client / 'project.config.json', '"qtw-test-only"', '"qtw-trial-only"')
        mode = '--shanghai-trial'
    if args.cold_probe:
        subprocess.run(['git', 'apply', '--no-index', str(here / 'cold-probe.patch')],
                       cwd=stage, check=True)
    subprocess.run(['node', here / 'check-environment.mjs', stage, mode],
                   check=True, cwd=root, env={'PATH': os.environ['PATH']})
    for tool, ext in [('wcc', '*.wxml'), ('wcsc', '*.wxss')]:
        files = sorted('./' + str(p.relative_to(client)) for p in client.rglob(ext))
        for inputs in ([files] if tool=='wcc' else [[p] for p in files]):
            if not subprocess.check_output([compiler / tool, *inputs], cwd=client).strip():
                raise SystemExit('编译无输出')
        print(tool, len(files), '通过')
    env = build.json.loads((root / 'cloudrun-env.example.json').read_bytes())
    target = build.json.loads((stage / 'cloudrun/target.json').read_bytes())
    env.update(MYSQL_DATABASE=target['database'], MYSQL_USERNAME=target['dbUser'])
    if set(env) != {'NODE_ENV','HOST','PORT','WECHAT_APPID','COOKIE_SECURE','DEV_WECHAT_LOGIN',
                    'WECHAT_TRUST_CLOUD_IDENTITY','MYSQL_DATABASE','MYSQL_USERNAME'} or env['WECHAT_APPID']!=target['appId']:
        raise SystemExit('核对环境模板')
    bundle = stage / 'pair'
    bundle.mkdir()
    (bundle / 'env.example.json').write_bytes(build.encoded(env))
    checks = []
    client_name = 'qtw-test-trial' if trial else 'qtw-test-preview'
    for folder, name in [('wechat',client_name), ('cloudrun','qtw-test-api')]:
        base = stage / folder
        files = {}
        for p in base.rglob('*'):
            rel = p.relative_to(base)
            if rel.parts[0]=='node_modules' or p.is_dir():
                continue
            if p.is_symlink() or b'qtwtest.invalid' in p.read_bytes():
                raise SystemExit('发现链接或占位配置')
            if p.suffix=='.js':
                subprocess.run(['node','--check',p],check=True)
            files[str(rel)] = p.read_bytes()
        archive = bundle / (name+'-2.0.4.zip')
        digest = build.RELEASE['archive'](archive, files)
        if archive.stat().st_size > 2*1024*1024:
            raise SystemExit('包体超过 2 MiB')
        checks.append(digest+'  '+archive.name)
        print(name, len(files), '文件', archive.stat().st_size, '字节', digest)
    (bundle/'SHA256SUMS').write_text('\n'.join(checks)+'\n')
    dest = out / ('qtwtest-' + checks[0][:8] + '-' + checks[1][:8])
    if dest.is_symlink():
        raise SystemExit('目标不可为链接')
    if dest.exists():
        if any((dest/p.name).read_bytes()!=p.read_bytes() for p in bundle.iterdir()):
            raise SystemExit('已有包内容不同')
    else:
        bundle.rename(dest)
    print(dest)
