"""Freeze and verify the locally accepted 2.0.4 pair. No installation or network."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import warnings
from zipfile import BadZipFile, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'output'
BASE = OUT / '验收-并发登记-20261218' / '恢复基线'
SERVER = 'kaipai-pp-api-2.0.4.zip'
CLIENT = 'wechat-source-2.0.4.zip'
# Local reference digests from 验收-并发登记-20261218/完整工程本地编译.txt.
# The client hash is the JSON file-list digest produced by compile-candidate.py.
SERVER_SHA = '9c97bab9612fdb093353be9d5c8f44aba2114cc6065c14deaf1c81e30e498aa1'
CLIENT_SHA = 'a92dbc33b1b8d64d6477f1a14d2b372c1a8d9953543b37487c13f68ff8a6d310'
LIMIT = 8 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_size <= LIMIT, '拒绝链接、特殊文件或超限文件')
    return path.read_bytes()


def safe_name(name):
    if name == '.dockerignore':
        return
    parts = name.split('/')
    require(all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', x) and
                not x.endswith('.') and x.lower() not in ('node_modules', 'project.private.config.json')
                for x in parts), '拒绝非规范路径、依赖或私有配置')


def unpack(raw, count):
    files, seen = {}, set()
    with ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        require(len(entries) == count and sum(e.file_size for e in entries) <= LIMIT, '文件数或解压体积异常')
        for entry in entries:
            name = entry.filename
            safe_name(name)
            require(name == entry.orig_filename and name.lower() not in seen, '拒绝重复或截断的文件名')
            require(stat.S_ISREG(entry.external_attr >> 16) and not entry.is_dir(), '仅允许普通文件')
            seen.add(name.lower())
            files[name] = archive.read(entry)
    return files


def client_archive(files):
    # Fixed ordering, timestamps and attributes. Reject even extra archive metadata.
    out = io.BytesIO()
    with ZipFile(out, 'w') as archive:
        for name, data in sorted(files.items()):
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o600) << 16
            archive.writestr(entry, data)
    return out.getvalue()


def verify(server, client):
    require(digest(server) == SERVER_SHA, '服务包与验收摘要不符')
    backend = unpack(server, 39)
    frontend = unpack(client, 81)
    by_file = {name: digest(data) for name, data in frontend.items()}
    require(digest(json.dumps(by_file, sort_keys=True).encode()) == CLIENT_SHA, '小程序与验收清单不符')
    require(client == client_archive(frontend), '小程序归档格式或额外数据异常')
    require(json.loads(backend['package.json'])['version'] == '2.0.4' and
            json.loads(backend['package-lock.json'])['version'] == '2.0.4' and
            all(b"const policy='2.0.4'" in code for code in
                (backend['features/public.js'], frontend['api.js'])), '服务或协议版本错误')
    return backend, frontend


def sources():
    # Only the initial freeze uses the working tree. Never read IDE private settings.
    src = ROOT / 'wechat'
    require(src.is_dir() and not src.is_symlink() and not OUT.is_symlink(), '源目录无效')
    files = {}
    for path in src.rglob('*'):
        require(not path.is_symlink(), '小程序源码不能包含链接')
        name = path.relative_to(src).as_posix()
        if name == 'project.private.config.json' and path.is_file():
            continue
        safe_name(name)
        if not path.is_dir():
            files[name] = read(path)
    return read(OUT / SERVER), client_archive(files)


def frozen():
    require(BASE.resolve(strict=True) == BASE and BASE.is_dir(), '基线目录不能是链接')
    require({p.name for p in BASE.iterdir()} == {SERVER, CLIENT}, '恢复基线缺少文件或混入其他内容')
    return read(BASE / SERVER), read(BASE / CLIENT)


def write(folder, name, data):
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('xb') as dest:
        dest.write(data)


def freeze():
    archives = sources()
    verify(*archives)
    BASE.parent.mkdir(mode=0o700, exist_ok=True)
    require(BASE.parent.resolve(strict=True) == BASE.parent, '基线上级目录不能是链接')
    BASE.mkdir(mode=0o700)  # Exclusive creation, even when an empty directory exists.
    for name, raw in zip((SERVER, CLIENT), archives):
        write(BASE, name, raw)


def stage(folder, backend, frontend):
    # Resolve the parent only. A symlink in the final component must fail mkdir.
    dest = folder.parent.resolve(strict=True) / folder.name
    require(folder.name not in ('', '.', '..') and BASE not in dest.parents, '请指定基线之外的新目录')
    modules = {}
    for key, meta in json.loads(backend['package-lock.json'])['packages'].items():
        if not key:
            continue
        require(re.fullmatch(r'node_modules/(?:@[\w-]+/)?[\w-][\w.-]*', key), '依赖层级需要复核')
        module = ROOT / 'cloudrun' / key
        require(module.resolve(strict=True) == module, '本机依赖目录不能是链接')
        local = json.loads(read(module / 'package.json'))
        require('node_modules/' + local['name'] == key and local['version'] == meta['version'],
                '本机依赖名称或版本不符 ' + key)
        modules[key] = module
    dest.mkdir(mode=0o700)
    for part, files in [('cloudrun', backend), ('wechat', frontend)]:
        for name, raw in files.items():
            write(dest / part, name, raw)
    for key, module in modules.items():
        target = dest / 'cloudrun' / key
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(module, target_is_directory=True)
    print('隔离副本已提取，本机依赖名称和版本核对通过', len(modules), '项')


def self_test():
    # Before first freeze use the candidate in memory. Never write test bytes to disk.
    server, client = frozen() if BASE.exists() or BASE.is_symlink() else sources()
    _, frontend = verify(server, client)
    bad = []
    for name in ('../api.js', '/api.js', 'pages/../api.js', 'pages\\api.js',
                 'project.private.config.json', '.env', 'API.js'):
        files = dict(frontend)
        files[name] = files.pop('theme.js')
        bad.append((server, client_archive(files)))
    for name in ('app.js', 'api.js'):
        files = dict(frontend)
        files[name] = files[name].replace(b'2.0.4', b'2.0.3') if name == 'api.js' else b'changed'
        bad.append((server, client_archive(files)))
    with warnings.catch_warnings(), io.BytesIO(client) as data:
        warnings.simplefilter('ignore', UserWarning)
        with ZipFile(data, 'a') as archive:
            archive.writestr('api.js', frontend['api.js'])
        bad.append((server, data.getvalue()))
    bad.extend([(server + b'changed', client), (server, client + b'changed')])
    for pair in bad:
        try:
            verify(*pair)
        except (ValueError, BadZipFile):
            continue
        raise ValueError('负向测试未能拒绝异常归档')
    print('内存负向测试通过', len(bad), '项，未写入基线')


def main():
    parser = argparse.ArgumentParser(description='离线核验 2.0.4 服务包和小程序源码')
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--freeze', action='store_true', help='首次冻结验收包，不覆盖已有基线')
    action.add_argument('--stage', type=Path, metavar='新目录', help='验证冻结副本后提取供隔离测试')
    action.add_argument('--self-test', action='store_true', help='在内存中测试错误版本和篡改归档')
    args = parser.parse_args()
    os.umask(0o077)
    if args.self_test:
        return self_test()
    if args.freeze:
        freeze()
    backend, frontend = verify(*frozen())
    if args.stage:
        stage(args.stage, backend, frontend)
    print('2.0.4 服务包', len(backend), '个文件 SHA-256', SERVER_SHA)
    print('2.0.4 小程序源码清单', len(frontend), '个文件 SHA-256', CLIENT_SHA)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, BadZipFile, KeyError, OSError) as exc:
        raise SystemExit('恢复基线操作失败，' + str(exc))
