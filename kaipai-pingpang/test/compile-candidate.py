"""Local verification of a specific client and backend pair. Does not launch the IDE."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
client = root / 'wechat'
backend = root / 'cloudrun'
compiler = Path(os.environ.get('WECHAT_COMPILER_HOME',
    '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'))
archive = root / 'output/kaipai-pp-api-2.0.4.zip'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check_files(folder, names):
    js = [name for name in names if name.endswith('.js')]
    for name in js:
        subprocess.run(['node', '--check', name], cwd=folder, check=True)
    print(folder.name, '脚本语法通过', len(js))


def compile_all(name, files):
    process = subprocess.run([str(compiler / name), *files], cwd=client, check=True,
                             stdout=subprocess.PIPE)
    if not process.stdout.strip():
        raise ValueError(name + ' 没有输出')


subprocess.run(['python3', '-B', 'build.py', '--check'], check=True, cwd=root)
subprocess.run(['node', '--test', '--test-reporter=spec', 'test/preflight.test.mjs'], check=True, cwd=root)
inputs = sorted(p.relative_to(client).as_posix() for p in client.rglob('*')
                if p.is_file() and p.name != 'project.private.config.json')
by_file = {name: digest((client / name).read_bytes()) for name in inputs}
print('小程序源码清单 SHA-256', digest(json.dumps(by_file, sort_keys=True).encode()))
for tool, ext in [('wcc', '.wxml'), ('wcsc', '.wxss')]:
    paths = ['./' + name for name in inputs if name.endswith(ext)]
    compile_all(tool, paths)
    if tool == 'wcsc':
        # Without -pc wcsc treats the first file as the root stylesheet.
        for path in paths:
            compile_all(tool, [path])
    print(tool, '本地编译通过', len(paths))
check_files(client, inputs)

expected, filename = archive.with_suffix('.zip.sha256').read_text().split()
if filename != archive.name or digest(archive.read_bytes()) != expected:
    raise ValueError('服务包校验失败')
with ZipFile(archive) as package:
    files = sorted(p.relative_to(backend).as_posix() for p in backend.rglob('*')
                   if p.is_file() and 'node_modules' not in p.relative_to(backend).parts)
    if sorted(package.namelist()) != files:
        raise ValueError('服务包文件清单与本地不一致')
    for name in files:
        if package.read(name) != (backend / name).read_bytes():
            raise ValueError('服务包内容与本地不一致 ' + name)
    check_files(backend, files)
    print('服务包逐文件一致', len(files), 'SHA-256', expected)
print('仅本地校验。未生成微信上传包或测量微信编译包体积。')
