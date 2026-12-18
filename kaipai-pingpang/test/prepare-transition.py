"""Unpack the two reviewed service builds into a new private test directory only."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
stage = Path(sys.argv[1]).resolve()
stage.mkdir(mode=0o700)
out = root / 'output'
candidate = 'kaipai-pp-api-2.0.4.zip'
digest, filename = (out / (candidate + '.sha256')).read_text().split()
if filename != candidate:
    raise ValueError('待验包校验文件与版本不符')

for version, filename, expected in [
    ('2.0.3', 'kaipai-pp-api-2.0.3-r2.zip', 'a0a370d77e3992a0d552de5d5aa458e2d61ed386d45a23c3f8cce19619992a4f'),
    ('2.0.4', candidate, digest)
]:
    archive = out / filename
    actual = hashlib.sha256(archive.read_bytes()).hexdigest()
    if actual != expected:
        raise ValueError('服务包与校验值不一致 ' + filename)
    dest = stage / version
    dest.mkdir()
    with ZipFile(archive) as package:
        entries = package.namelist()
        for name in entries:
            path = Path(name)
            if path.is_absolute() or '..' in path.parts or path.parts[0] == 'node_modules' or path.name.startswith('.env'):
                raise ValueError('包内路径不符')
            data = package.read(name)
            if version == '2.0.4' and data != (root / 'cloudrun' / path).read_bytes():
                raise ValueError('候选包与工作区不同，请重新打包 ' + name)
            target = dest / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as f:
                f.write(data)
    if json.loads((dest / 'package.json').read_bytes())['version'] != version:
        raise ValueError('包内版本不符')
    # No install scripts and no downloads. Use exactly the versioned local modules.
    for key, meta in json.loads((dest / 'package-lock.json').read_bytes())['packages'].items():
        if not key:
            continue
        if not key.startswith('node_modules/') or '..' in Path(key).parts or key.count('node_modules/') != 1:
            raise ValueError('需重新核对依赖层级')
        module = root / 'cloudrun' / key
        if json.loads((module / 'package.json').read_bytes())['version'] != meta['version']:
            raise ValueError('本机依赖版本不符 ' + key)
        (dest / key).parent.mkdir(exist_ok=True, parents=True)
        (dest / key).symlink_to(module, target_is_directory=True)
    print(filename, len(entries), 'files', actual)

# Reconstruct only the former API adapter. Never run the sibling app or use its target.
client = stage / 'wechat'
client.mkdir()
(client / 'api.js').write_bytes((root.parent / 'club-operations/wechat/api.js').read_bytes())
subprocess.run(['git', 'apply', '--no-index', '--include=wechat/api.js',
                str(root / 'src/independent.patch')], cwd=stage, check=True)
if "const policy='2.0.3'" not in (client / 'api.js').read_text():
    raise ValueError('旧客户端接口版本不符')
