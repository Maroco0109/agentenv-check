#!/usr/bin/env python3
"""Install an AgentEnv Check release using an independently trusted gh and Bun."""
import argparse
from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid

ENTRY = "agentenv-check.js"
MAX_ARCHIVE = 4 * 1024 * 1024
MAX_EXPANDED = 8 * 1024 * 1024
TAG = re.compile(r"v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)")
HEX = re.compile(r"[a-f0-9]{64}")
TOKEN = re.compile(r"[a-f0-9]{32}")
REPO = re.compile(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+")
WORKFLOW = re.compile(r"\.github/workflows/[A-Za-z0-9_-]+\.ya?ml")


class InstallError(Exception):
    pass


def need(condition, reason):
    if not condition:
        raise InstallError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def parse_json(raw):
    def no_duplicates(pairs):
        result = dict(pairs)
        need(len(result) == len(pairs), "Duplicate JSON fields")
        return result

    return json.loads(raw, object_pairs_hook=no_duplicates)


def record_valid(value, fields):
    return isinstance(value, dict) and set(value) == set(fields.split())


def read_file(path, limit, mode=None):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), "rb") as stream:
        pre = os.fstat(stream.fileno())
        need(stat.S_ISREG(pre.st_mode) and pre.st_nlink == 1 and pre.st_size <= limit,
             "Expected a bounded regular file")
        if mode is not None:
            need(stat.S_IMODE(pre.st_mode) == mode and pre.st_uid == os.getuid(),
                 "Unexpected local file permissions or owner")
        result = stream.read(limit + 1)
        post = os.fstat(stream.fileno())
        need(len(result) == pre.st_size and pre.st_mtime_ns == post.st_mtime_ns
             and pre.st_ctime_ns == post.st_ctime_ns and pre.st_size == post.st_size,
             "File changed while reading")
        return result


def private_directory(path, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
         and stat.S_IMODE(info.st_mode) == 0o700, "Unsafe installation directory")
    return path


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def store_root(create):
    home = Path.home().resolve(strict=True)
    path = home
    for part in (".local", "share"):
        path = path / part
        if create:
            path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
             and not (stat.S_IMODE(info.st_mode) & 0o022), "Unsafe installation path")
    return private_directory(path / "agentenv-check-strict", create)


@contextmanager
def lock(root):
    path = root / ".lock"
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
             and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600,
             "Unsafe installation lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = path.lstat()
        need((current.st_dev, current.st_ino) == (info.st_dev, info.st_ino),
             "Installation lock was replaced")
        yield
    finally:
        os.close(fd)


def run_checked(command, reason, *, env=None, cwd=None):
    result = subprocess.run(command, check=False, capture_output=True, timeout=90,
                            env=env, cwd=cwd)
    need(result.returncode == 0, reason)
    return result.stdout


def trusted_cli(path):
    candidate = Path(path)
    need(candidate.is_absolute(), "Supply a trusted executable by absolute path")
    candidate = candidate.resolve(strict=True)
    need(candidate.is_file() and os.access(candidate, os.X_OK), "Trusted executable unavailable")
    return str(candidate)


def unpack(archive):
    with gzip.GzipFile(fileobj=io.BytesIO(archive)) as stream:
        raw = stream.read(MAX_EXPANDED + 1)
    need(len(raw) <= MAX_EXPANDED and len(raw) % 512 == 0, "Archive exceeds limits or is incomplete")
    result = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as stream:
        end = 0
        for member in stream:
            mode = {ENTRY: 0o755, "manifest.json": 0o644}.get(member.name)
            need(mode is not None and member.name not in result and member.isfile()
                 and not member.issparse() and member.mode == mode
                 and 0 < member.size <= MAX_ARCHIVE, "Archive contains an unexpected file or mode")
            with stream.extractfile(member) as entry:
                payload = entry.read(MAX_ARCHIVE + 1)
            need(len(payload) == member.size, "Archive member has an invalid size")
            result[member.name] = payload
            end = max(end, member.offset_data + member.size)
    need(set(result) == {ENTRY, "manifest.json"} and not any(raw[end:]),
         "Archive contents or trailing data mismatch")
    return result


def validate_payload(payload, manifest_raw, version):
    manifest = parse_json(manifest_raw)
    expected = [{"path": ENTRY, "size": len(payload), "mode": 0o755,
                 "sha256": digest(payload)}]
    need(record_valid(manifest, "schemaVersion version files")
         and type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1
         and manifest["version"] == version and manifest["files"] == expected,
         "Manifest does not match version, bytes or listed permissions")
    need(payload.startswith(b"#!/usr/bin/env bun\n"), "Unexpected executable format")


def write_file(path, data, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as stream:
        os.fchmod(stream.fileno(), mode)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def write_json(path, data):
    write_file(path, json.dumps(data, sort_keys=True).encode("utf-8"), 0o600)


def healthy_release(root, name):
    need(isinstance(name, str) and HEX.fullmatch(name), "Invalid release pointer")
    directory = private_directory(private_directory(root / "releases") / name)
    need({item.name for item in directory.iterdir()} == {"dist", "receipt.json"},
         "Installed release files do not match")
    receipt = parse_json(read_file(directory / "receipt.json", 8192, 0o600))
    need(record_valid(receipt, "archiveSha version repo tag workflow payloadSha manifestSha")
         and receipt["archiveSha"] == name, "Invalid installed release receipt")
    dist = private_directory(directory / "dist")
    need({item.name for item in dist.iterdir()} == {ENTRY, "manifest.json"},
         "Installed payload files do not match")
    payload = read_file(dist / ENTRY, MAX_ARCHIVE, 0o755)
    manifest = read_file(dist / "manifest.json", 8192, 0o644)
    need(receipt["payloadSha"] == digest(payload) and receipt["manifestSha"] == digest(manifest),
         "Installed release differs from verified receipt")
    validate_payload(payload, manifest, receipt["version"])
    return directory, receipt


def current(root):
    selected = root / "current"
    if not os.path.lexists(selected):
        return None
    need(selected.is_symlink(), "Activation pointer is not owned")
    target = selected.readlink()
    need(len(target.parts) == 2 and target.parts[0] == "activations"
         and TOKEN.fullmatch(target.parts[1]), "Activation pointer is not owned")
    directory = private_directory(private_directory(root / "activations") / target.parts[1])
    metadata = parse_json(read_file(directory / "activation.json", 8192, 0o600))
    need(record_valid(metadata, "active previous")
         and isinstance(metadata["active"], str) and HEX.fullmatch(metadata["active"])
         and (metadata["previous"] is None or
              isinstance(metadata["previous"], str) and HEX.fullmatch(metadata["previous"])),
         "Activation does not have a valid record")
    executable = directory / "agentenv-check"
    expected = Path("../../releases") / metadata["active"] / "dist" / ENTRY
    need(executable.is_symlink() and executable.readlink() == expected, "Activation link does not match")
    return metadata


def activate(root, release, previous, expected):
    activations = private_directory(root / "activations", True)
    token = uuid.uuid4().hex
    directory = private_directory(activations / token, True)
    write_json(directory / "activation.json", {"active": release, "previous": previous})
    (directory / "agentenv-check").symlink_to(Path("../../releases") / release / "dist" / ENTRY)
    sync_dir(directory)
    sync_dir(activations)
    pending = root / (".pointer-" + token)
    pending.symlink_to(Path("activations") / token)
    try:
        need(current(root) == expected, "Activation pointer changed during installation")
        os.replace(pending, root / "current")
        sync_dir(root)
    finally:
        pending.unlink(missing_ok=True)


def install(args):
    match = TAG.fullmatch(args.tag)
    need(match and REPO.fullmatch(args.repo) and WORKFLOW.fullmatch(args.workflow),
         "Expected a repository, release tag and complete workflow path")
    version = match[1]
    gh = trusted_cli(args.gh)
    bun = trusted_cli(args.bun)
    source = Path(args.archive)
    need(source.name == f"agentenv-check-{version}.tar.gz", "Unexpected release asset name")
    raw = read_file(source, MAX_ARCHIVE)
    archive_sha = digest(raw)
    with tempfile.TemporaryDirectory(prefix="agentenv-check-verify-") as tmp:
        directory = Path(tmp)
        staged = directory / source.name
        write_file(staged, raw, 0o600)
        run_checked([gh, "release", "verify-asset", args.tag, str(staged), "-R", args.repo],
                    "Release asset verification failed")
        run_checked([gh, "attestation", "verify", str(staged), "-R", args.repo,
                     "--signer-workflow", f"{args.repo}/{args.workflow}",
                     "--source-ref", "refs/tags/" + args.tag, "--deny-self-hosted-runners"],
                    "Build attestation verification failed")
        need(digest(read_file(staged, MAX_ARCHIVE, 0o600)) == archive_sha,
             "Verified archive changed during verification")
        files = unpack(raw)
        payload = files[ENTRY]
        manifest = files["manifest.json"]
        validate_payload(payload, manifest, version)
        smoke = directory / ENTRY
        write_file(smoke, payload, 0o755)
        env = {"HOME": tmp, "PATH": "/usr/bin:/bin", "BUN_RUNTIME_TRANSPILER_CACHE_PATH": "0"}
        output = run_checked([bun, str(smoke), "--version"], "Release readiness check failed",
                             env=env, cwd=directory)
        need(output.strip() == version.encode(), "Release executable version does not match")
    root = store_root(True)
    receipt = {"archiveSha": archive_sha, "version": version, "repo": args.repo, "tag": args.tag,
               "workflow": args.workflow, "payloadSha": digest(payload), "manifestSha": digest(manifest)}
    with lock(root):
        active = current(root)
        if active and active["active"] == archive_sha:
            _, existing = healthy_release(root, archive_sha)
            need(existing == receipt, "Installed receipt uses different release expectations")
            return {"status": "unchanged", "version": version}
        if active:
            healthy_release(root, active["active"])
        releases = private_directory(root / "releases", True)
        installed = releases / archive_sha
        if installed.exists():
            _, existing = healthy_release(root, archive_sha)
            need(existing == receipt, "Installed receipt uses different release expectations")
        else:
            with tempfile.TemporaryDirectory(prefix=".staged-", dir=releases) as tmp:
                staged = Path(tmp)
                dist = private_directory(staged / "dist", True)
                write_file(dist / ENTRY, payload, 0o755)
                write_file(dist / "manifest.json", manifest, 0o644)
                sync_dir(dist)
                write_json(staged / "receipt.json", receipt)
                sync_dir(staged)
                staged.rename(installed)
                sync_dir(releases)
            healthy_release(root, archive_sha)
        activate(root, archive_sha, active["active"] if active else None, active)
    return {"status": "installed", "version": version, "path": str(root / "current/agentenv-check")}


def recover(command):
    try:
        root = store_root(False)
    except FileNotFoundError:
        return {"status": "not-installed"}
    with lock(root):
        active = current(root)
        if not active:
            return {"status": "not-installed"}
        if command == "uninstall":
            need(current(root) == active, "Activation pointer changed")
            (root / "current").unlink()
            sync_dir(root)
            return {"status": "uninstalled", "verified_assets_retained": True}
        previous = active["previous"]
        need(previous, "No previous verified release is recorded")
        _, receipt = healthy_release(root, previous)
        activate(root, previous, active["active"], active)
        return {"status": "rolled_back", "version": receipt["version"]}


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("install")
    setup.add_argument("archive")
    for option in ("repo", "tag", "workflow", "gh", "bun"):
        setup.add_argument("--" + option, required=True)
    commands.add_parser("rollback")
    commands.add_parser("uninstall")
    args = parser.parse_args()
    try:
        report = install(args) if args.command == "install" else recover(args.command)
        print(json.dumps(report))
        return 0
    except (InstallError, OSError, EOFError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(str(error) if isinstance(error, InstallError) else "Installation path, archive or tool unavailable.",
              file=sys.stderr)
        return 4


if __name__ == "__main__":
    sys.exit(main())
