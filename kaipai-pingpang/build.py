"""Build a second app from the existing release allowlist. No uploads or network access."""
from pathlib import Path
import argparse
import json
import re
import runpy
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent
BASE = ROOT.parent / 'club-operations'
SRC = ROOT / 'src'
OLD = ('wx4bcf9477f3b7080c', 'prod-d1gs40nlv582ec5b7', 'pingpang-api')


def read_target():
    target = json.loads((ROOT / 'target.json').read_text())
    fixed = dict(appId='wxbeb5aa45e6b25ae6', cloudEnv='qtwprod-d1gjhryr711fe7524',
                 cloudService='kaipai-pp-api',
                 database='kaipai_pingpang', dbUser='kaipaipp')
    name = target.get('displayName')
    if not isinstance(name, str) or not re.fullmatch(r'[一-鿿]+', name):
        raise SystemExit('请核对中文展示名称')
    if target != dict(fixed, displayName=name):
        raise SystemExit('请核对正式小程序的 AppID、云环境、服务和专用库配置')
    return target


def encoded(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode()


def prepare(stage, target):
    bundles = RELEASE['collect']()
    for folder, name in [('wechat', 'pingpang-wechat-2.0.4.zip'),
                         ('cloudrun', 'pingpang-cloudrun-2.0.3.zip')]:
        for path, data in bundles[name].items():
            file = stage / folder / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)

    # Apply only to the temporary copy. Stop if the shared login or startup code has changed.
    subprocess.run(['git', 'apply', '--no-index', str(SRC / 'independent.patch')],
                   cwd=stage, check=True)
    client, server = stage / 'wechat', stage / 'cloudrun'
    project = client / 'project.config.json'
    settings = json.loads(project.read_bytes())
    settings.update(appid=target['appId'], projectname='kaipai-pingpang')
    # Match the format saved on import by WeChat DevTools.
    project.write_bytes(encoded(settings).rstrip(b'\n'))
    for name in ['config.js', 'app.js']:
        (client / name).write_bytes((SRC / name).read_bytes())
    public = {k: target[k] for k in ['appId', 'cloudEnv', 'cloudService', 'displayName']}
    (client / 'target.js').write_bytes(b'module.exports = ' + encoded(public).rstrip() + b';\n')
    (server / 'target.json').write_bytes(encoded(target))
    (server / 'guard.js').write_bytes((SRC / 'guard.js').read_bytes())
    docker = server / 'Dockerfile'
    docker.write_text(docker.read_text().replace('COPY server.js', 'COPY guard.js target.json server.js'))
    if 'COPY guard.js target.json server.js' not in docker.read_text():
        raise SystemExit('请重新核对 Dockerfile')
    (server / '.dockerignore').write_text('node_modules\n.env*\n*.log\n')

    # Rename the product only, preserving the word 球台 for physical tables.
    for path in [*client.rglob('*'), server / 'server.js']:
        if path.suffix not in ['.js', '.json', '.wxml']:
            continue
        text = path.read_text()
        for phrase in ('球台 · ', '"球台"', "'球台'", '>球台<', '登录球台', '【球台战绩】', '球台 V2'):
            text = text.replace(phrase, phrase.replace('球台', target['displayName']))
        path.write_text(text)

    # Apply the independent changes in order, without changing the shared release.
    for patch in ['privacy.patch', 'content.patch', 'review-page.patch', 'share.patch',
                  'error-privacy.patch', 'phone-validation.patch', 'moderation.patch', 'registration.patch',
                  'decline-response.patch', 'media-owner.patch', 'appeal-isolation.patch',
                  'poster-cache.patch', 'public-metadata.patch', 'nickname-review.patch',
                  'nickname-hints.patch', 'admin-eligibility.patch', 'admin-client.patch',
                  'waitlist-resume.patch', 'registration-concurrency.patch', 'event-scope.patch',
                  'score-mode-hint.patch', 'connection-recovery.patch', 'business-flow.patch', 'prelaunch.patch']:
        subprocess.run(['git', 'apply', '--no-index', str(SRC / patch)],
                       cwd=stage, check=True)
    (client / 'assets/share.png').write_bytes((SRC / 'share.png').read_bytes())
    (server / 'features/public-image.js').write_bytes((SRC / 'public-image.js').read_bytes())
    (server / 'features/wechat-api.js').write_bytes((SRC / 'wechat-api.js').read_bytes())
    for file in stage.rglob('*'):
        if file.is_file() and any(x.encode() in file.read_bytes() for x in OLD):
            raise SystemExit('发现旧账号配置，停止生成 ' + file.name)


def backend_archive(outputs):
    # Only allowlisted build inputs. Exclude any local dependencies, private IDE files and secrets.
    package = {str(path.relative_to('cloudrun')): data
               for path, data in outputs.items() if path.parts[0] == 'cloudrun'}
    out = ROOT / 'output'
    if out.is_symlink():
        raise SystemExit('输出目录不能是链接')
    out.mkdir(exist_ok=True)
    name = 'kaipai-pp-api-2.0.4.zip'
    with TemporaryDirectory(dir=out) as tmp:
        temp = Path(tmp)
        digest = RELEASE['archive'](temp / name, package)
        checksum = name + '.sha256'
        (temp / checksum).write_text(f'{digest}  {name}\n')
        for file in (name, checksum):
            (temp / file).replace(out / file)


def main():
    args = argparse.ArgumentParser()
    args.add_argument('--check', action='store_true', help='只核对，不写入工程')
    args.add_argument('--pack-server', action='store_true', help='校验后只生成新服务部署包')
    options = args.parse_args()
    check = options.check or options.pack_server
    target = read_target()
    with TemporaryDirectory() as tmp:
        stage = Path(tmp)
        prepare(stage, target)
        outputs = {f.relative_to(stage): f.read_bytes() for f in stage.rglob('*') if f.is_file()}
        for folder in ('cloudrun', 'wechat'):
            base = ROOT / folder
            if base.is_symlink():
                raise SystemExit('拒绝写入链接目录')
            for file in base.rglob('*'):
                rel = file.relative_to(ROOT)
                if rel.parts[1] == 'node_modules' or str(rel) == 'wechat/project.private.config.json':
                    continue
                if file.is_symlink() or (file.is_file() and rel not in outputs):
                    raise SystemExit('请先核对额外文件 ' + str(rel))
        for path, data in outputs.items():
            dest = ROOT / path
            if dest.is_file() and dest.read_bytes() == data:
                continue
            if check:
                raise SystemExit('缺少文件或与配置不一致 ' + str(path))
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists() and dest.stat().st_nlink > 1:
                raise SystemExit('拒绝覆盖硬链接 ' + str(path))
            dest.write_bytes(data)
        if options.pack_server:
            backend_archive(outputs)
        print(target['displayName'], target['appId'], len(outputs), '个文件',
              target['cloudEnv'] or '未配置独立云环境，小程序暂停联网')


if __name__ == '__main__':
    RELEASE = runpy.run_path(str(BASE / 'tools/package-release.py'))
    main()
