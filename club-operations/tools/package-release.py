#!/usr/bin/env python3
"""Build and verify local release archives without deploying or accessing a database."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
# A client-only release can keep the existing server and consent versions.
WECHAT_VERSION = "2.0.4"
OUTPUT = ROOT / "output/release" / WECHAT_VERSION
DOCKER = "deploy/Dockerfile"
BACKEND = {
    DOCKER, "package.json", "package-lock.json", "server.js", "database.js", "rules.js", "schema.sql",
    "features/event-identity.js", "features/privacy.js", "features/privacy.sql", "features/moderation.js", "features/awards.js", "features/club-penalties.js", "features/club-scores.js",
    "features/community.js", "features/core.sql", "features/directory.js", "features/draw-engine.js",
    "features/draw.js", "features/draw.sql", "features/event.js", "features/event.sql",
    "features/identity.js", "features/identity.sql", "features/official.js", "features/public.js",
    "features/rankings.js", "features/team.js", "features/team.sql",
    "scripts/audit-release.js", "scripts/grant-admin.js", "scripts/verify-upgrade.js",
}
WECHAT = {
    "api.js", "app.js", "app.json", "app.wxss", "config.js", "media.js", "project.config.json",
    "score.wxml", "sitemap.json", "theme.js", "utils.js",
}


def git_files(*options):
    output = subprocess.check_output(["git", "ls-files", "-z", *options], cwd=ROOT)
    return set(output.decode().split("\0")) - {""}


def read_source(path, tracked):
    file = ROOT / path
    if path not in tracked or file.resolve() != file or not file.is_file():
        raise SystemExit(f"文件未跟踪、缺失或为链接，停止打包 {path}")
    return file.read_bytes()


def wechat_manifest(app):
    files = WECHAT.copy()
    routes = app["pages"] + [p.lstrip("/") for p in app["usingComponents"].values()]
    for route in routes:
        if not re.fullmatch(r"(pages|components)/[a-z0-9-]+/index", route):
            raise SystemExit(f"请核对小程序路径 {route}")
        files.update(f"{route}.{ext}" for ext in ("js", "json", "wxml", "wxss"))
    for tab in app["tabBar"]["list"]:
        for key in ("iconPath", "selectedIconPath"):
            icon = tab[key]
            if not re.fullmatch(r"assets/tabs/[a-z0-9-]+\.png", icon):
                raise SystemExit(f"请核对标签页图标路径 {icon}")
            files.add(icon)
    return {"wechat/" + file for file in files}


def collect():
    tracked = git_files("--cached")
    client = wechat_manifest(json.loads(read_source("wechat/app.json", tracked)))
    expected = BACKEND | client
    candidates = tracked | git_files("--others", "--exclude-standard")
    extra = sorted(path for path in candidates - expected
                   if path.startswith(("features/", "scripts/", "wechat/"))
                   or ("/" not in path and path.endswith((".js", ".mjs", ".cjs", ".sql"))))
    if extra:
        raise SystemExit("存在未列入打包清单的文件，请先核对 " + ", ".join(extra))
    files = {path: read_source(path, tracked) for path in sorted(expected)}
    version = json.loads(files["package.json"])["version"]
    lock = json.loads(files["package-lock.json"])
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not (
            version == lock["version"] == lock["packages"][""]["version"]):
        raise SystemExit("请核对 package.json 与 package-lock.json 版本")
    cloud = {("Dockerfile" if p == DOCKER else p): files[p] for p in BACKEND}
    wechat = {p[len("wechat/"):]: files[p] for p in client}
    if not re.fullmatch(r"\d+\.\d+\.\d+", WECHAT_VERSION) or (
            f"小程序 {WECHAT_VERSION} ·".encode() not in wechat["pages/privacy/index.wxml"]):
        raise SystemExit("请核对隐私中心显示的小程序版本号")
    marker = b"ENV NODE_ENV=production\n"
    docker = cloud["Dockerfile"]
    if docker.count(marker) != 1 or b"PINGPANG_VERIFY_UPGRADE" in docker:
        raise SystemExit("Dockerfile 已变化，请核对新装与升级配置")
    verified = dict(cloud, Dockerfile=docker.replace(marker, marker + b"ENV PINGPANG_VERIFY_UPGRADE=1\n"))
    return {
        f"pingpang-cloudrun-{version}.zip": cloud,
        f"pingpang-cloudrun-{version}-verified.zip": verified,
        f"pingpang-wechat-{WECHAT_VERSION}.zip": wechat,
    }


def archive(path, files):
    # Fixed file order, timestamps and permissions keep host metadata out of the archives.
    with ZipFile(path, "w") as bundle:
        for name in sorted(files):
            info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, files[name], compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(path) as bundle:
        if bundle.namelist() != sorted(files) or any(bundle.read(k) != v for k, v in files.items()):
            raise SystemExit(f"压缩包回读校验失败 {path.name}")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    bundles = collect()
    if OUTPUT.resolve() != OUTPUT:
        raise SystemExit("输出目录不能为链接")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=OUTPUT) as temp:
        stage = Path(temp)
        checks = [f"{archive(stage / name, files)}  {name}\n" for name, files in bundles.items()]
        (stage / "SHA256SUMS").write_text("".join(checks), encoding="ascii")
        for name in [*bundles, "SHA256SUMS"]:
            (stage / name).replace(OUTPUT / name)
            print(OUTPUT / name)


if __name__ == "__main__":
    main()
