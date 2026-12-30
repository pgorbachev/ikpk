#!/usr/bin/env python3
"""Bounded Linux host operations for the staging193 CMS/static rehearsal.

The installed command reads a root-owned JSON policy. It never accepts arbitrary
unit names, executable paths, or filesystem destinations from an SSH caller.
"""

from __future__ import annotations

import argparse
import array
import base64
import secrets
import io
import hashlib
import json
import errno
import fcntl
from html.parser import HTMLParser
import importlib.util
import os
import pwd
import re
import shutil
import shlex
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from html.parser import HTMLParser
import time
import uuid
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import quote, urlsplit

try:
    from .private_document_files import LIVE_DIRECTORY, copy_private_pdfs, restore_private_pdfs, verify_private_pdf_backup
    from .rehearsal_state import RehearsalRefusal, RehearsalState, durable_json
except ImportError:  # Installed wrapper places both files in one private module directory.
    from private_document_files import LIVE_DIRECTORY, copy_private_pdfs, restore_private_pdfs, verify_private_pdf_backup
    from rehearsal_state import RehearsalRefusal, RehearsalState, durable_json


CONFIG_PATH = Path("/etc/ikpk/rehearsal.json")
INITIAL_PROD_CONFIG_PATH = Path("/etc/ikpk/rehearsal-initial-prod.json")
PRODUCTION_STATIC_CONFIG_PATH = Path("/etc/ikpk/rehearsal-production-static.json")
PRODUCTION_PAIRED_CONFIG_PATH = Path("/etc/ikpk/rehearsal-production-paired.json")
TARGET_HOST = "194.226.99.10"
INITIAL_PROD_HOST = "89.111.184.196"
INITIAL_PROD_PAYMENT_ENDPOINT = "https://ikpk.su/api"
INITIAL_PROD_CHAT_LOADER_SRC = "https://cdn-ru.bitrix24.ru/b35315886/crm/site_button/loader_2_siutnh.js"
STAGING194_CHAT_LOADER_SRC = INITIAL_PROD_CHAT_LOADER_SRC
INITIAL_PROD_CMS_ENV_FILE = Path("/etc/ikpk-cms/trial.env")
STAGING194_CMS_ENV_FILE = Path("/etc/ikpk-cms/site-build-current194.env")
PRODUCTION_PUBLICATION_LOCK = Path("/var/www/ikpk/.publication.lock")
STAGING194_TEMPORARY_ROOT = Path("/var/tmp/ikpk-staging194")
STAGING194_PAIRED_WORKSPACE_ROOT = Path("/var/lib/ikpk-site-build/staging194-paired")
PRODUCTION_OPERATION_STATE_ROOT = Path("/var/lib/ikpk-rehearsal")
PRODUCTION_PAIRED_WORKSPACE_ROOT = Path("/var/lib/ikpk-site-build/production-paired")
SITE_PUBLICATION_MARKER = "host-publication.json"
SITE_PUBLICATION_MARKER_DIR = Path("/var/lib/ikpk-rehearsal/site-publication")
INITIAL_PROD_OPERATION_ID = "initial-prod-20261019-A-01"
REQUIRED_CONFIG = {
    "stateDir", "maintenanceFlag", "releaseRoot", "currentCms", "currentStatic",
    "staticReleaseRoot", "cmsUnit", "writerUnits", "cmsUser", "cmsDatabase", "mediaRoots",
    "backupRoot", "nginxBinary", "nginxService", "nginxMapFile",
    "nginxServerGateFile", "writerPrefixes", "preservePrefixes",
    "cmsHealthUrl", "siteHealthUrl", "siteBaseUrl", "siteReleaseUrl", "siteProbeUrls", "paymentStatusProbeUrl",
    "writerProbeUrls", "preserveProbeUrl", "allowedSourceRef", "targetHost", "siteRefreshState",
    "sitePublicationMarker", "publicationLock",
}
SHA_RE = re.compile(r"[a-f0-9]{40}\Z")
SHA256_RE = re.compile(r"[a-f0-9]{64}\Z")
# Covers one 50,000,000-byte review after base64 plus its bounded control envelope.
MIGRATION_REVIEW_TRANSPORT_LIMIT = 64 * 1024 * 1024
STAGING194_PAIRED_HELPER_IDENTITY_CAPABILITY = "paired-helper-identity-v1"
HOST_HELPER_RUNTIME_MODULES = ("rehearsal_host.py", "rehearsal_state.py", "housekeeping_journal.py",
                              "publication-remote.py", "private_document_files.py")
DESTINATION_LOCKED_ACTIONS = frozenset({
    "cms-update", "static-publish", "static-main", "static-main-recover",
    "recover", "restore", "finalize-recover", "cleanup-site",
    "export-backup", "export-static", "export-static-main", "export-migration-pause",
})
CONTENT_FINGERPRINT_RE = re.compile(r"sha256:[a-f0-9]{64}\Z")
PREFIX_RE = re.compile(r"/[A-Za-z0-9_./*?=-]+\Z")
UNIT_RE = re.compile(r"[A-Za-z0-9_.@:-]+\.service\Z")


def _uses_staging194_temp(config: dict[str, Any]) -> bool:
    return config.get("profile") == "staging194" and "temporaryRoot" in config or (
        "profile" not in config and "temporaryRoot" in config)


def _configure_profile_temp(config: dict[str, Any]) -> None:
    if _uses_staging194_temp(config):
        tempfile.tempdir = str(_validate_staging194_temporary_root(config))


class HostFailure(RuntimeError):
    pass


def run(argv: list[str], *, timeout: int = 120, check: bool = True) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(argv, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               timeout=timeout, check=False, env={**os.environ, "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})
    except (OSError, subprocess.TimeoutExpired) as error:
        raise HostFailure(f"command failed to run: {argv[0]}: {error}") from error
    if check and result.returncode:
        raise HostFailure(f"{argv[0]} exited {result.returncode}: {result.stderr.strip()}")
    return result


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _host_helper_runtime_identity() -> str:
    module_dir = Path(__file__).resolve().parent
    hashes = {f"scripts/lib/{name}": sha256_file(module_dir / name)
              for name in HOST_HELPER_RUNTIME_MODULES}
    encoded = json.dumps(hashes, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _maintenance_banner(config: dict[str, Any]) -> str:
    value = config.get("maintenanceBanner", "off")
    if value not in ("on", "off"):
        raise HostFailure("maintenanceBanner must be on or off")
    return value


def _filesystem_bytes(path: Path, *, required: bool = False, strict_tree: bool = False) -> int:
    path = Path(path)
    if path.is_symlink():
        raise HostFailure(f"cannot estimate free-space requirement through symlink: {path}")
    if required and not path.exists():
        raise HostFailure(f"required space-estimate source is unavailable: {path}")
    if path.is_file():
        return path.stat().st_size
    if not path.is_dir():
        if required:
            raise HostFailure(f"required space-estimate source is unavailable: {path}")
        return 0
    total = 0
    for item in path.rglob("*"):
        if item.is_symlink():
            if strict_tree:
                raise HostFailure(f"cannot estimate required free space through symlink: {item}")
            continue
        try:
            if item.is_file():
                total += item.stat().st_size
            elif strict_tree and not item.is_dir():
                raise HostFailure(f"required space-estimate tree contains a non-regular object: {item}")
        except OSError as error:
            raise HostFailure(f"cannot estimate required free space under {path}: {error}") from error
    return total


def _installed_paired_cms_source_sha(config: dict[str, Any]) -> Optional[str]:
    """Trust only the service-bound operation workspace and its existing identity marker."""
    if config.get("profile") != "production-paired":
        return None
    try:
        installed_env = _paired_cms_source_env(config)
        candidate_sha = installed_env.get("IKPK_INSTALLED_COMMIT")
        workspace_text = installed_env.get("IKPK_BUILD_WORKSPACE")
        trusted_root = Path(config.get("siteBuildWorkspaceRoot", ""))
        workspace = Path(workspace_text) if isinstance(workspace_text, str) else Path("/")
        if (not isinstance(candidate_sha, str) or not SHA_RE.fullmatch(candidate_sha)
                or trusted_root != PRODUCTION_PAIRED_WORKSPACE_ROOT
                or trusted_root.is_symlink() or workspace.is_symlink()
                or workspace.parent != trusted_root):
            return None
        match = re.fullmatch(rf"{re.escape(candidate_sha)}-([A-Za-z0-9][A-Za-z0-9._-]{{0,127}})",
                             workspace.name)
        if not match:
            return None
        operation_id = match.group(1)
        if workspace.resolve(strict=True).parent != trusted_root.resolve(strict=True):
            return None
        marker = workspace / ".ikpk-workspace-identity.json"
        info = marker.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return None
        identity = json.loads(marker.read_text(encoding="utf-8"))
        if identity == {"sourceSha": candidate_sha, "operationId": operation_id}:
            release_root = Path(config["releaseRoot"]).resolve(strict=True)
            source_root = _candidate_root(config, candidate_sha, operation_id)
            if (source_root.is_symlink() or not source_root.is_dir()
                    or source_root.resolve(strict=True) != source_root
                    or source_root.parent != release_root):
                return None
            artifact = _cms_artifact_path(source_root, operation_id)
            current_cms = _current_target(Path(config["currentCms"]))
            artifact_resolved = artifact.resolve(strict=True)
            if (artifact.is_symlink() or not artifact.is_dir()
                    or not artifact_resolved.is_relative_to(source_root)
                    or current_cms != artifact_resolved):
                return None
            return candidate_sha
    except (HostFailure, OSError, ValueError, UnicodeError, KeyError):
        return None
    return None


def _required_static_capture_tree_bytes(root: Path) -> int:
    """Measure an entire capture source or refuse when any tree member is ambiguous."""
    total = 0
    pending = [root]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode):
                        pending.append(Path(entry.path))
                    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                        total += info.st_size
                    else:
                        raise HostFailure(f"required media tree contains an unsafe object: {entry.path}")
        except OSError as error:
            raise HostFailure(f"cannot completely estimate required media tree under {root}: {error}") from error
    return total


def _space_preflight(config: dict[str, Any], operation_id: str, operation_kind: str) -> dict[str, Any]:
    """Estimate each affected filesystem from current releases, backup inputs, and a stated reserve."""
    needed = ("currentCms", "currentStatic", "releaseRoot", "staticReleaseRoot", "stateDir")
    if operation_kind == "cms-update":
        needed += ("cmsDatabase", "mediaRoots", "backupRoot")
    production_static_capture_bytes = 0
    production_static_capture = (operation_kind == "static-main"
                                 and config.get("profile") in ("production-static", "production-paired"))
    if production_static_capture:
        needed += ("cmsDatabase", "mediaRoots")
    if not all(key in config for key in needed):
        raise HostFailure("host configuration is incomplete for read-only space preflight")
    current_cms = _current_target(Path(config["currentCms"]))
    current_static = _current_target(Path(config["currentStatic"]))
    cms_bytes = _filesystem_bytes(current_cms) if operation_kind == "cms-update" else 0
    static_bytes = _filesystem_bytes(current_static)
    backup_bytes = 0
    backup_archive_bytes = 0
    database_bytes = 0
    live_database_bytes = 0
    backup_members = 0
    if operation_kind == "cms-update":
        database = Path(config["cmsDatabase"])
        database_info = database.lstat()
        if not stat.S_ISREG(database_info.st_mode):
            raise HostFailure(f"required live database is not a regular file: {database}")
        database_bytes = _filesystem_bytes(database, required=True)
        live_database_bytes = database_bytes
        backup_archive = Path(config["backupRoot"]) / operation_id / "backup.tar"
        if backup_archive.is_file() and not backup_archive.is_symlink():
            backup_archive_bytes = backup_archive.stat().st_size
            backup_bytes = backup_archive_bytes
        else:
            capture_bytes = database_bytes
            backup_members = 4  # database.sqlite, media directory, and the two manifests
            for sidecar in (Path(str(database) + "-wal"), Path(str(database) + "-shm")):
                sidecar_bytes = _filesystem_bytes(sidecar)
                capture_bytes += sidecar_bytes
                live_database_bytes += sidecar_bytes
                backup_members += int(sidecar_bytes > 0)
            for media in config["mediaRoots"]:
                media_path = Path(media["path"])
                if media_path.is_symlink() or not media_path.is_dir():
                    raise HostFailure(f"required media source is unavailable or unsafe: {media_path}")
                capture_bytes += _filesystem_bytes(media_path, required=True, strict_tree=True)
                backup_members += sum(1 for item in media_path.rglob("*"))
            # _backup keeps the captured database/media and a second tar containing those bytes.
            # Per-member tar headers and padding can add up to 1 KiB per entry.
            tar_overhead = 1024 * (backup_members + 1)
            backup_archive_bytes = capture_bytes + tar_overhead
            backup_bytes = capture_bytes + backup_archive_bytes
    elif production_static_capture:
        # Production static-main keeps the live CMS in place. Preparation writes a
        # read-only SQLite backup snapshot, copies that snapshot into the sealed
        # capture, and copies every configured media tree into the same source root.
        # The first two files coexist throughout the build; the source DB/WAL remain
        # live and are inputs only, not a CMS backup archive.
        database = Path(config["cmsDatabase"])
        database_info = database.lstat()
        if not stat.S_ISREG(database_info.st_mode) or database_info.st_nlink != 1:
            raise HostFailure(f"required live database is not a safe regular file: {database}")
        database_bytes = _filesystem_bytes(database, required=True)
        wal = Path(str(database) + "-wal")
        wal_bytes = 0
        if os.path.lexists(wal):
            wal_info = wal.lstat()
            if not stat.S_ISREG(wal_info.st_mode) or wal_info.st_nlink != 1:
                raise HostFailure(f"required SQLite WAL is not a safe regular file: {wal}")
            wal_bytes = wal_info.st_size
        media_roots = config["mediaRoots"]
        if not isinstance(media_roots, list) or not media_roots:
            raise HostFailure("production-static mediaRoots must be a non-empty list")
        media_bytes = 0
        for item in media_roots:
            if (not isinstance(item, dict) or not isinstance(item.get("path"), str)
                    or not isinstance(item.get("prefix"), str)
                    or not PREFIX_RE.fullmatch(item["prefix"])):
                raise HostFailure("production-static mediaRoots contains an incomplete entry")
            media_path = Path(item["path"])
            if media_path.is_symlink() or not media_path.is_dir():
                raise HostFailure(f"required media source is unavailable or unsafe: {media_path}")
            media_bytes += _required_static_capture_tree_bytes(media_path)
        # SQLite's read-only backup may materialize WAL pages into the snapshot.
        # Bound each of the two simultaneously present DB copies by DB + WAL.
        production_static_capture_bytes = 2 * (database_bytes + wal_bytes) + media_bytes
    configured_reserve = config.get("spaceReserveBytes", 0)
    if type(configured_reserve) is not int or configured_reserve < 0:
        raise HostFailure("spaceReserveBytes must be a non-negative integer")
    base_needed: dict[int, dict[str, Any]] = {}
    temporary_root = (_validate_staging194_temporary_root(config)
                      if _uses_staging194_temp(config)
                      else Path(tempfile.gettempdir()))
    candidates = [("temporary data", temporary_root, cms_bytes + static_bytes)]
    if operation_kind == "cms-update":
        candidates.append(("CMS releases", Path(config["releaseRoot"]), cms_bytes + static_bytes))
    else:
        candidates.append(("static source releases", Path(config["releaseRoot"]),
                           static_bytes + production_static_capture_bytes))
    candidates.extend((
        ("static releases", Path(config["staticReleaseRoot"]), static_bytes),
        ("operation state", Path(config["stateDir"]), 4096),
    ))
    if operation_kind == "cms-update":
        candidates.append(("backups", Path(config["backupRoot"]), backup_bytes))
        candidates.append(("live database replacement", Path(config["cmsDatabase"]).parent,
                           live_database_bytes))
        cms_home = Path(pwd.getpwnam(config["cmsUser"]).pw_dir)
        candidates.append(("CMS npm cache", cms_home / ".npm", 0))
    if operation_kind == "cms-update" and config.get("siteBuildWorkspaceRoot"):
        candidates.append(("site build workspace", Path(config["siteBuildWorkspaceRoot"]), cms_bytes + static_bytes))
    for label, path, required in candidates:
        while not path.exists():
            path = path.parent
        usage = shutil.disk_usage(path)
        device = path.stat().st_dev
        current = base_needed.get(device)
        if current is None:
            base_needed[device] = {"path": str(path), "labels": [label], "freeBytes": usage.free,
                                   "estimatedBytes": required}
        else:
            current["labels"].append(label)
            current["estimatedBytes"] += required
    for item in base_needed.values():
        proportional_reserve = (item["estimatedBytes"] + 3) // 4
        item["reserveBytes"] = max(1_073_741_824, configured_reserve, proportional_reserve)
        item["requiredBytes"] = item["estimatedBytes"] + item["reserveBytes"]
    if config.get("profile", "staging194") == "staging194":
        installed_source_sha = None
        try:
            state = RehearsalState(Path(config["stateDir"]))
            installed_source_sha = _staging194_current_cms_source_sha(config, state)
        except (HostFailure, RehearsalRefusal, OSError, ValueError, KeyError, TypeError):
            installed_source_sha = None
    else:
        installed_source_sha = _installed_paired_cms_source_sha(config)
    report: dict[str, Any] = {"filesystems": list(base_needed.values()),
                              "reservePolicy": "max(1 GiB, configured reserve, 25% of estimate)",
                              "configuredReserveBytes": configured_reserve,
                              "backupBytes": backup_archive_bytes,
                              "installedSourceSha": installed_source_sha,
                              "installedSourceShaStatus": "known" if installed_source_sha else "unknown"}
    if config.get("profile", "staging194") == "staging194" and operation_kind == "cms-update":
        rows = RehearsalState(Path(config["stateDir"])).read_journal_for_cleanup()
        relevant = [row for row in rows if row.get("operationId") == operation_id]
        starts = [row for row in relevant if row.get("record") == "start"]
        if len(starts) > 1:
            raise HostFailure("operation has duplicate backup policy records")
        if not relevant or (starts and starts[0].get("backupPolicy") == "staging-local-v1"):
            report["backupPolicy"] = "staging-local-v1"
    if production_static_capture:
        report["staticCaptureBytes"] = production_static_capture_bytes
        if config.get("profile") == "production-static":
            # browser_check exports the current static tree and proof JSON, not
            # the source database, WAL, or capture media. This is an estimate;
            # the current tree does not bound the next build's dist size.
            report["staticExportEstimateBytes"] = static_bytes
    if operation_kind == "cms-update":
        backup_device = Path(config["backupRoot"])
        while not backup_device.exists():
            backup_device = backup_device.parent
        device_item = base_needed[backup_device.stat().st_dev]
        report["backupReserveBytes"] = device_item["reserveBytes"]
        if _uses_staging194_temp(config):
            report["spaceNotes"] = [
                "default npm cache location is shown, but cache growth and npmrc/environment overrides are not separately estimated; filesystem reserve is the only growth allowance"
            ]
    return report


def _staging194_current_cms_source_sha(config: dict[str, Any], state: RehearsalState) -> Optional[str]:
    """Return the source SHA only when journal, artifact contents, and current pointer agree."""
    if config.get("profile", "staging194") != "staging194":
        return None
    try:
        rows = state.read_journal_for_cleanup()
        current_link = Path(config["currentCms"])
        current_link_info = current_link.lstat()
        initial_current = _current_target(current_link)
        uploads = [Path(item["path"]) for item in config["mediaRoots"]
                   if isinstance(item, dict) and item.get("prefix") == "/uploads/"
                   and isinstance(item.get("path"), str)]
        if len(uploads) != 1:
            return None
        matches = []
        release_root = Path(config["releaseRoot"]).resolve(strict=True)
        for bundle in rows:
            if bundle.get("record") != "new-bundle":
                continue
            operation_id = bundle.get("operationId")
            source_sha = bundle.get("sourceSha")
            pair = bundle.get("newPair")
            if (not isinstance(operation_id, str) or not isinstance(source_sha, str)
                    or not SHA_RE.fullmatch(source_sha) or not isinstance(pair, dict)
                    or pair.get("sourceSha") != source_sha or pair.get("cmsSha") != source_sha
                    or not isinstance(pair.get("cmsPayloadSha256"), str)
                    or not SHA256_RE.fullmatch(pair["cmsPayloadSha256"])):
                continue
            operation_rows = [row for row in rows if row.get("operationId") == operation_id]
            commits = [row for row in operation_rows if row.get("record") == "committed"]
            starts = [row for row in rows if row.get("record") == "start"
                      and row.get("operationId") == operation_id and row.get("sourceSha") == source_sha]
            if (len(commits) != 1 or commits[0].get("sourceSha") != source_sha or len(starts) != 1
                    or any(row.get("record") == "recovered" for row in operation_rows)):
                continue
            # Require exactly one bundle and one terminal commit for this identity.
            if sum(row.get("record") == "new-bundle" and row.get("operationId") == operation_id
                   for row in rows) != 1:
                continue
            start_index, bundle_index, commit_index = (rows.index(starts[0]), rows.index(bundle), rows.index(commits[0]))
            if not start_index < bundle_index < commit_index:
                continue
            try:
                source_root = _candidate_root(config, source_sha, operation_id)
                if source_root.is_symlink() or not source_root.is_dir() or source_root.parent != release_root:
                    continue
                artifact = _cms_artifact_path(source_root, operation_id)
                if artifact.is_symlink() or not artifact.is_dir():
                    continue
                artifact_target = artifact.resolve(strict=True)
                if (artifact_target != initial_current
                        or not artifact_target.is_relative_to(source_root.resolve(strict=True))):
                    continue
            except (HostFailure, OSError, ValueError):
                continue
            matches.append((source_sha, operation_id, pair["cmsPayloadSha256"], artifact_target))
        if len(matches) != 1:
            return None
        source_sha, operation_id, expected_payload, artifact_target = matches[0]
        root_before = artifact_target.stat()
        actual_payload = _staging194_stable_cms_payload_sha256(artifact_target, uploads[0])
        root_after = artifact_target.stat()
        final_link_info = current_link.lstat()
        final_current = _current_target(current_link)
        if ((root_before.st_dev, root_before.st_ino, root_before.st_mtime_ns)
                != (root_after.st_dev, root_after.st_ino, root_after.st_mtime_ns)
                or (current_link_info.st_dev, current_link_info.st_ino, current_link_info.st_mtime_ns)
                != (final_link_info.st_dev, final_link_info.st_ino, final_link_info.st_mtime_ns)
                or final_current != initial_current or actual_payload != expected_payload):
            return None
        return source_sha
    except (HostFailure, RehearsalRefusal, OSError, ValueError, UnicodeError, KeyError, TypeError):
        return None


def _root_config(path: Path, expected_profile: str = "staging194", *,
                 validate_temporary_root: bool = True) -> dict[str, Any]:
    try:
        info = path.lstat()
    except OSError as error:
        raise HostFailure(f"host config unavailable: {path}: {error}") from error
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise HostFailure("host config must be a root-owned regular file not writable by group/other")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("host config is not valid JSON") from error
    if data.get("profile", "staging194") == "staging194":
        # Backward-compatible in-memory default; never rewrite the installed config.
        data.setdefault("cmsEnvironmentFile", str(STAGING194_CMS_ENV_FILE))
        data.setdefault("siteBuildWorkspaceRoot", str(STAGING194_PAIRED_WORKSPACE_ROOT))
    _maintenance_banner(data)
    missing = REQUIRED_CONFIG - data.keys()
    if missing:
        raise HostFailure(f"host config missing fields: {', '.join(sorted(missing))}")
    for name in ("cmsUnit", "nginxService"):
        if not UNIT_RE.fullmatch(data[name]):
            raise HostFailure(f"invalid configured service unit: {name}")
    if not isinstance(data["writerUnits"], list) or not data["writerUnits"]:
        raise HostFailure("writerUnits must name every CMS writer systemd unit")
    if any(not isinstance(unit, str) or not UNIT_RE.fullmatch(unit) for unit in data["writerUnits"]):
        raise HostFailure("writerUnits contains an invalid systemd unit")
    if data["cmsUnit"] not in data["writerUnits"]:
        raise HostFailure("writerUnits must include the CMS service whose database will be replaced")
    for name in ("writerPrefixes", "preservePrefixes"):
        values = data[name]
        if not isinstance(values, list) or not values or any(not isinstance(x, str) or not PREFIX_RE.fullmatch(x) for x in values):
            raise HostFailure(f"{name} must be a non-empty list of literal URI prefixes")
    if not isinstance(data["writerProbeUrls"], list) or len(data["writerProbeUrls"]) != len(data["writerPrefixes"]):
        raise HostFailure("writerProbeUrls must provide one live POST probe for each fenced URI prefix")
    if not isinstance(data["siteProbeUrls"], list) or not data["siteProbeUrls"]:
        raise HostFailure("siteProbeUrls must name the required post-cutover routes")
    if any(a == b or a.startswith(b.rstrip("/") + "/")
           for a in data["writerPrefixes"] for b in data["preservePrefixes"]):
        raise HostFailure("preserved URI prefix is broader than a CMS writer prefix")
    if not isinstance(data["mediaRoots"], list) or not data["mediaRoots"]:
        raise HostFailure("mediaRoots must name the configured media trees")
    for item in data["mediaRoots"]:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not isinstance(item.get("prefix"), str):
            raise HostFailure("mediaRoots entries must have path and URL prefix")
        if item["prefix"] not in ("/uploads/", "/media/"):
            raise HostFailure("mediaRoots prefix must be /uploads/ or /media/")
    for key in ("cmsHealthUrl", "siteHealthUrl", "siteBaseUrl", "siteReleaseUrl", "preserveProbeUrl", "paymentStatusProbeUrl"):
        if not isinstance(data[key], str) or not data[key].startswith(("http://", "https://")):
            raise HostFailure(f"{key} must be an absolute HTTP URL")
    profile = data.get("profile", "staging194")
    path_keys = ["stateDir", "releaseRoot", "staticReleaseRoot", "backupRoot", "maintenanceFlag", "currentCms", "currentStatic",
                 "cmsDatabase", "nginxMapFile", "nginxServerGateFile"]
    if profile in ("staging194", "production-static", "production-paired", "initial-prod"):
        path_keys.append("publicationLock")
    if profile in ("staging194", "production-paired"):
        path_keys.append("cmsEnvironmentFile")
    path_keys.extend(("siteRefreshState", "sitePublicationMarker"))
    for key in path_keys:
        value = Path(data[key])
        if not value.is_absolute() or value == Path("/"):
            raise HostFailure(f"{key} must be an absolute non-root path")
    if profile != expected_profile:
        raise HostFailure("host config does not match the selected fixed profile")
    if profile == "staging194":
        _validate_staging194_temporary_root(data, check_filesystem=validate_temporary_root)
    if profile in ("initial-prod", "production-static", "production-paired"):
        endpoint = data.get("paymentEndpointProd")
        try:
            parsed_endpoint = urlsplit(endpoint)
            valid_endpoint = (parsed_endpoint.scheme == "https" and bool(parsed_endpoint.hostname)
                             and not parsed_endpoint.username and not parsed_endpoint.password)
        except (TypeError, ValueError):
            valid_endpoint = False
        if not valid_endpoint or parsed_endpoint.geturl() != INITIAL_PROD_PAYMENT_ENDPOINT:
            raise HostFailure("production payment endpoint must match the observed production origin")
    _validate_target_binding(data)
    return data


def _validate_staging194_temporary_root(config: dict[str, Any], *, check_filesystem: bool = True) -> Path:
    """Return the fixed shared temp directory only when its ownership is safe."""
    if config.get("temporaryRoot") != str(STAGING194_TEMPORARY_ROOT):
        raise HostFailure("staging194 temporaryRoot must use the fixed host path")
    if not check_filesystem:
        return STAGING194_TEMPORARY_ROOT
    try:
        cms_user = pwd.getpwnam(config["cmsUser"])
        for directory in (Path("/"), Path("/var"), STAGING194_TEMPORARY_ROOT.parent):
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0:
                raise HostFailure("staging194 temporary path parents must be real root-owned directories")
            if directory == STAGING194_TEMPORARY_ROOT.parent:
                if not info.st_mode & stat.S_ISVTX:
                    raise HostFailure("staging194 temporary parent must be sticky")
            elif info.st_mode & 0o022:
                raise HostFailure("staging194 temporary path parent is writable by group or other")
        info = STAGING194_TEMPORARY_ROOT.lstat()
    except OSError as error:
        raise HostFailure(f"staging194 temporary directory is unavailable or unsafe: {error}") from error
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_gid != cms_user.pw_gid
            or stat.S_IMODE(info.st_mode) != 0o1770):
        raise HostFailure("staging194 temporary directory must be root-owned, CMS-grouped, and mode 1770")
    return STAGING194_TEMPORARY_ROOT


def _validate_target_binding(data: dict[str, Any]) -> None:
    profile = data.get("profile", "staging194")
    if profile == "staging194":
        if data["allowedSourceRef"] not in ("refs/heads/main", "refs/heads/dev") or data["targetHost"] != TARGET_HOST:
            raise HostFailure("host config is not bound to the staging194 target/source policy")
        if (data.get("siteRefreshState") != "/var/lib/ikpk-cms-prototype193/staging/site-refresh194/state/state.json"
                or data.get("publicationLock") != str(PRODUCTION_PUBLICATION_LOCK)
                or data.get("sitePublicationMarker") != "/var/lib/ikpk-rehearsal/site-publication/host-publication.json"
                or data.get("cmsEnvironmentFile") != str(STAGING194_CMS_ENV_FILE)
                or data.get("siteBuildWorkspaceRoot", str(STAGING194_PAIRED_WORKSPACE_ROOT)) != str(STAGING194_PAIRED_WORKSPACE_ROOT)):
            raise HostFailure("staging194 site publication coordination paths are not fixed")
        if data["cmsHealthUrl"] != "http://127.0.0.1:1338/_health":
            raise HostFailure("CMS health check must remain bound to the local staging194 service")
        expected_origin = f"https://{TARGET_HOST}"
    elif profile == "initial-prod":
        if (data.get("allowedSourceRef") != "refs/heads/main" or data.get("targetHost") != INITIAL_PROD_HOST
                or data.get("initialOperationId") != INITIAL_PROD_OPERATION_ID):
            raise HostFailure("host config is not bound to the fixed initial-prod operation")
        if data.get("siteBaseUrl") != "https://ikpk.su" or data.get("cmsHealthUrl") != "http://127.0.0.1:1337/_health":
            raise HostFailure("initial-prod origin or local CMS health endpoint is not fixed")
        if (data.get("siteRefreshState") != "/var/www/ikpk/shared/site-refresh/state.json"
                or data.get("publicationLock") != str(PRODUCTION_PUBLICATION_LOCK)
                or data.get("sitePublicationMarker") != "/var/lib/ikpk-rehearsal/site-publication/host-publication.json"):
            raise HostFailure("initial-prod site publication coordination paths are not fixed")
        expected_origin = "https://ikpk.su"
    elif profile == "production-static":
        if data.get("allowedSourceRef") != "refs/heads/main" or data.get("targetHost") != INITIAL_PROD_HOST:
            raise HostFailure("host config is not bound to the production-static main source policy")
        if (data.get("siteBaseUrl") != "https://ikpk.su" or data.get("cmsHealthUrl") != "http://127.0.0.1:1337/_health"
                or data.get("currentCms") != "/opt/ikpk-cms/current"
                or data.get("cmsDatabase") != "/var/lib/ikpk-cms/trial/data/data.db"
                or data.get("currentStatic") != "/var/www/ikpk/current"
                or data.get("siteRefreshState") != "/var/www/ikpk/shared/site-refresh/state.json"
                or data.get("publicationLock") != str(PRODUCTION_PUBLICATION_LOCK)
                or data.get("sitePublicationMarker") != "/var/lib/ikpk-rehearsal/site-publication/host-publication.json"
                or data.get("staticReleaseRoot") != "/var/www/ikpk/releases"
                or data.get("stateDir") != "/var/lib/ikpk-rehearsal/production-static"
                or data.get("backupRoot") != "/var/lib/ikpk-rehearsal/production-static/backups"
                or data.get("releaseRoot") != "/var/lib/ikpk-rehearsal/production-static-sources"
                or data.get("staticMainReleasePolicy") != "ci-only-approved"
                or data.get("mediaRoots") != [
                    {"path": "/opt/ikpk-cms/shared/uploads", "prefix": "/uploads/"},
                    {"path": "/var/www/ikpk/current/media", "prefix": "/media/"}]
                or data.get("cmsUnit") != "ikpk-cms.service"):
            raise HostFailure("production-static config is not bound to current production CMS data")
        expected_origin = "https://ikpk.su"
    elif profile == "production-paired":
        if (data.get("allowedSourceRef") != "refs/heads/main" or data.get("targetHost") != INITIAL_PROD_HOST
                or data.get("siteBaseUrl") != "https://ikpk.su"
                or data.get("cmsHealthUrl") != "http://127.0.0.1:1337/_health"
                or data.get("currentCms") != "/opt/ikpk-cms/current"
                or data.get("cmsDatabase") != "/var/lib/ikpk-cms/trial/data/data.db"
                or data.get("currentStatic") != "/var/www/ikpk/current"
                or data.get("siteRefreshState") != "/var/www/ikpk/shared/site-refresh/state.json"
                or data.get("sitePublicationMarker") != "/var/lib/ikpk-rehearsal/site-publication/host-publication.json"
                or data.get("staticReleaseRoot") != "/var/www/ikpk/releases"
                or data.get("stateDir") != "/var/lib/ikpk-rehearsal/production-paired"
                or data.get("backupRoot") != "/var/lib/ikpk-rehearsal/production-paired/backups"
                or data.get("releaseRoot") != "/opt/ikpk-cms/releases"
                or data.get("maintenanceFlag") != "/var/lib/ikpk-rehearsal/production-paired/fenced"
                or data.get("publicationLock") != str(PRODUCTION_PUBLICATION_LOCK)
                or data.get("siteBuildWorkspaceRoot") != str(PRODUCTION_PAIRED_WORKSPACE_ROOT)
                or data.get("cmsEnvironmentFile") != "/etc/ikpk-cms/trial.env"
                or data.get("siteRefreshState") != "/var/www/ikpk/shared/site-refresh/state.json"
                or data.get("cmsUnit") != "ikpk-cms.service"
                or data.get("mediaRoots") != [
                    {"path": "/opt/ikpk-cms/shared/uploads", "prefix": "/uploads/"},
                    {"path": "/var/www/ikpk/current/media", "prefix": "/media/"}]
                or data.get("paymentEndpointProd") != INITIAL_PROD_PAYMENT_ENDPOINT
                or data.get("chatLoaderSrc") != INITIAL_PROD_CHAT_LOADER_SRC):
            raise HostFailure("production-paired config is not bound to current production CMS data and publication lock")
        expected_origin = "https://ikpk.su"
    else:
        raise HostFailure("unknown rehearsal profile")
    urls = [data[key] for key in ("siteHealthUrl", "siteBaseUrl", "siteReleaseUrl",
                                  "preserveProbeUrl", "paymentStatusProbeUrl")]
    for key in ("siteProbeUrls", "writerProbeUrls"):
        if not isinstance(data[key], list):
            raise HostFailure(f"{key} must be a list of staging194 URLs")
        urls.extend(data[key])
    for value in urls:
        try:
            parsed = urlsplit(value)
            valid = (parsed.scheme == "https" and parsed.hostname == urlsplit(expected_origin).hostname
                     and parsed.port is None and not parsed.username and not parsed.password)
        except (TypeError, ValueError):
            valid = False
        if not valid:
            raise HostFailure("host config probe URLs must use the fixed staging194 HTTPS origin")


@contextmanager
def _destination_publication_lock(config: dict[str, Any], *, wait: bool = False,
                                  prelocked_fd: Optional[int] = None):
    """Serialize host work with publication-remote on the fixed destination inode."""
    path = Path(config.get("publicationLock", PRODUCTION_PUBLICATION_LOCK))
    if path != PRODUCTION_PUBLICATION_LOCK:
        raise HostFailure("shared publication lock path is not fixed")
    try:
        before = path.lstat()
    except FileNotFoundError as error:
        raise HostFailure("shared publication lock is missing; writers cannot be serialized") from error
    try:
        expected_uid = pwd.getpwnam(config["cmsUser"]).pw_uid
    except (KeyError, OSError) as error:
        raise HostFailure("configured publication lock owner is unknown") from error
    try:
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != expected_uid
                or stat.S_IMODE(before.st_mode) != 0o600):
            raise HostFailure("shared publication lock must be a 0600 regular file owned by the configured CMS user")
        fd = (prelocked_fd if prelocked_fd is not None
              else os.open(path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)))
    except OSError as error:
        raise HostFailure("shared publication lock is unavailable") from error
    try:
        info = os.fstat(fd)
        if ((info.st_dev, info.st_ino) != (before.st_dev, before.st_ino) or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or info.st_uid != expected_uid or stat.S_IMODE(info.st_mode) != 0o600):
            raise HostFailure("shared publication lock changed or has unsafe owner/permissions")
        try:
            # The opt-in launcher acquires this same open-file-description
            # before importing helper modules; reassert that lock here.
            fcntl.flock(fd, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise HostFailure("another publisher holds the destination lock") from error
        opened = os.fstat(fd)
        try:
            named = path.lstat()
        except OSError as error:
            raise HostFailure("shared publication lock changed while waiting") from error
        if ((opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)
                or not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(named.st_mode)
                or opened.st_nlink != 1 or named.st_nlink != 1
                or opened.st_uid != expected_uid or named.st_uid != expected_uid
                or stat.S_IMODE(opened.st_mode) != 0o600 or stat.S_IMODE(named.st_mode) != 0o600):
            raise HostFailure("shared publication lock changed or has unsafe owner/permissions")
        yield
    finally:
        if prelocked_fd is None:
            os.close(fd)


def _site_marker_path(config: dict[str, Any]) -> Path:
    expected = SITE_PUBLICATION_MARKER_DIR / SITE_PUBLICATION_MARKER
    if config.get("sitePublicationMarker") != str(expected):
        raise HostFailure("site-publication marker path is not the fixed protected path")
    return expected


def _config_path_for_profile(profile: str) -> Path:
    paths = {
        "staging194": CONFIG_PATH,
        "initial-prod": INITIAL_PROD_CONFIG_PATH,
        "production-static": PRODUCTION_STATIC_CONFIG_PATH,
        "production-paired": PRODUCTION_PAIRED_CONFIG_PATH,
    }
    try:
        return paths[profile]
    except KeyError as error:
        raise HostFailure("site-publication marker names an unsupported cleanup profile") from error


def _select_cleanup_profile(config: dict[str, Any], profile: str) -> tuple[dict[str, Any], str, Optional[dict[str, Any]]]:
    """Use the marker's fixed profile config so cleanup reads its owning journal."""
    marker = _read_site_publication_marker(config)
    if marker is None:
        return config, profile, None
    marker_profile = marker["profile"]
    config_path = _config_path_for_profile(marker_profile)
    if marker_profile == profile:
        return config, profile, marker
    selected = _root_config(config_path, expected_profile=marker_profile)
    if (selected.get("sitePublicationMarker") != config.get("sitePublicationMarker")
            or selected.get("staticReleaseRoot") != config.get("staticReleaseRoot")
            or selected.get("currentStatic") != config.get("currentStatic")):
        raise HostFailure("site-publication profile does not match the fixed cleanup target")
    return selected, marker_profile, marker


def _read_site_publication_marker(config: dict[str, Any]) -> Optional[dict[str, Any]]:
    path = _site_marker_path(config)
    try:
        parent = path.parent.lstat()
        cms_gid = pwd.getpwnam(config["cmsUser"]).pw_gid
    except (OSError, KeyError) as error:
        raise HostFailure("site-publication marker directory is unavailable; coordination is unknown") from error
    if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_gid != cms_gid
            or stat.S_IMODE(parent.st_mode) != 0o750):
        raise HostFailure("site-publication marker directory is unsafe; coordination is unknown")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
            or info.st_gid != cms_gid or stat.S_IMODE(info.st_mode) != 0o640):
        raise HostFailure("site-publication marker is unsafe; operator recovery is required")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("site-publication marker is unreadable; operator recovery is required") from error
    if (not isinstance(value, dict) or value.get("version") != 1
            or not isinstance(value.get("operationId"), str)
            or not isinstance(value.get("profile"), str)
            or value.get("phase") not in ("active", "cleanup-pending")
            or (value.get("lastError") is not None and not isinstance(value.get("lastError"), str))):
        raise HostFailure("site-publication marker is invalid; operator recovery is required")
    return value


def _write_site_publication_marker(config: dict[str, Any], operation_id: str, phase: str = "active",
                                   last_error: Optional[str] = None) -> None:
    path = _site_marker_path(config)
    parent = path.parent.lstat()
    cms_gid = pwd.getpwnam(config["cmsUser"]).pw_gid
    if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_gid != cms_gid
            or stat.S_IMODE(parent.st_mode) != 0o750):
        raise HostFailure("site-publication marker directory must be root-owned 0750 and readable by CMS group")
    existing = _read_site_publication_marker(config)
    if existing and existing["operationId"] != operation_id:
        raise HostFailure("another site publication owns the shared marker; recover it first")
    try:
        directory = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
            try:
                os.fchmod(fd, 0o640)
                os.fchown(fd, 0, cms_gid)
                record = {"version": 1, "operationId": operation_id,
                          "profile": config.get("profile", "staging194"), "phase": phase}
                if last_error:
                    record["lastError"] = str(last_error)[:500]
                payload = json.dumps(record,
                                     sort_keys=True, separators=(",", ":")).encode() + b"\n"
                os.write(fd, payload)
                os.fsync(fd)
                os.replace(temporary, path)
                os.fsync(directory)
            finally:
                os.close(fd)
                try:
                    os.unlink(temporary)
                except FileNotFoundError:
                    pass
        finally:
            os.close(directory)
    except OSError as error:
        raise HostFailure("could not durably write site-publication marker") from error


def _clear_site_publication_marker(config: dict[str, Any], operation_id: str) -> None:
    marker = _read_site_publication_marker(config)
    if marker is None:
        return
    if marker["operationId"] != operation_id:
        raise HostFailure("site-publication marker belongs to another operation")
    path = _site_marker_path(config)
    path.unlink()
    directory = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def _assert_site_publication_admission(config: dict[str, Any], profile: str, action: str,
                                      operation_id: Optional[str], unfinished: set[str], *,
                                      allow_cleanup_pending_rollback: bool = False,
                                      allow_cleanup_pending_expiry: bool = False,
                                      allow_cleanup_pending_finalize: bool = False,
                                      allow_marker_recreation: bool = False) -> None:
    if action == "cleanup-site":
        if unfinished:
            raise HostFailure("host publication journal has an unfinished operation; recover it first")
        return
    if unfinished and operation_id not in unfinished:
        raise HostFailure("another host publication is unfinished; recover it first")
    marker = _read_site_publication_marker(config)
    if marker is not None:
        same_operation = marker["profile"] == profile and marker["operationId"] == operation_id
        if same_operation and marker["phase"] == "active":
            return
        if (same_operation and marker["phase"] == "cleanup-pending"
                and action == "static-main-recover" and allow_cleanup_pending_rollback):
            return
        if (same_operation and marker["phase"] == "cleanup-pending"
                and action == "static-main-recover" and allow_cleanup_pending_expiry):
            return
        if (same_operation and marker["phase"] == "cleanup-pending"
                and action == "finalize-recover" and allow_cleanup_pending_finalize):
            return
        if not same_operation or marker["phase"] != "active":
            raise HostFailure("another or unresolved host publication owns the shared marker")
    recovery_actions = {"cms-update", "static-main", "static-main-recover", "static-publish",
                        "recover", "restore", "finalize-recover"}
    if operation_id in unfinished and action in recovery_actions and allow_marker_recreation:
        _write_site_publication_marker(config, operation_id)


def _consume_site_cleanup_request(config: dict[str, Any]) -> None:
    request = Path(config["siteRefreshState"]).parent / "cleanup.request"
    try:
        info = request.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise HostFailure("site cleanup request is unsafe; housekeeping refused")
    try:
        value = json.loads(request.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("site cleanup request is unreadable; housekeeping refused") from error
    if not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("releaseId"), str):
        raise HostFailure("site cleanup request is malformed; housekeeping refused")
    before = request.lstat()
    if (before.st_dev, before.st_ino) != (info.st_dev, info.st_ino):
        raise HostFailure("site cleanup request changed while being read")
    request.unlink()
    directory_fd = os.open(request.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def _mount_points() -> set[Path]:
    try:
        lines = Path("/proc/self/mountinfo").read_text(encoding="utf-8").splitlines()
    except OSError as error:
        raise HostFailure("cannot inspect mount points before release cleanup") from error
    result = set()
    for line in lines:
        fields = line.split()
        if len(fields) < 5:
            raise HostFailure("mount table is malformed; release cleanup refused")
        decoded = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match.group(1), 8)), fields[4])
        result.add(Path(decoded))
    return result


def _remove_release_tree(path: Path, mount_points: set[Path]) -> None:
    if not getattr(shutil.rmtree, "avoids_symlink_attacks", False):
        raise HostFailure("safe symlink-resistant release removal is unavailable")
    before = path.lstat()
    if not stat.S_ISDIR(before.st_mode) or stat.S_ISLNK(before.st_mode):
        raise HostFailure("release cleanup encountered a non-directory candidate")
    if any(point == path or path in point.parents for point in mount_points):
        raise HostFailure("release cleanup candidate contains a mount point")
    shutil.rmtree(path)


def _verified_cleanup_backup(directory: Path, operation_id: str, expected_database: str) -> bool:
    """Validate an existing operation backup without extraction or writes."""
    import sqlite3
    try:
        if directory.is_symlink() or not directory.is_dir():
            return False
        manifest_path = directory / "manifest.json"
        database = directory / "database.sqlite"
        media_path = directory / "media-manifest.json"
        archive = directory / "backup.tar"
        for path in (manifest_path, database, media_path, archive):
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return False
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        media_doc = json.loads(media_path.read_text(encoding="utf-8"))
        if (not isinstance(manifest, dict) or not isinstance(media_doc, dict)
                or manifest.get("operationId") != operation_id
                or manifest.get("database") != expected_database
                or not SHA256_RE.fullmatch(str(manifest.get("databaseSha256", "")))
                or not SHA256_RE.fullmatch(str(manifest.get("mediaManifestSha256", "")))
                or not SHA256_RE.fullmatch(str(manifest.get("archiveSha256", "")))
                or sha256_file(database) != manifest["databaseSha256"]
                or sha256_file(media_path) != manifest["mediaManifestSha256"]
                or sha256_file(archive) != manifest["archiveSha256"]
                or not isinstance(media_doc.get("media"), list)
                or manifest.get("media") != media_doc["media"]):
            return False
        checked = sqlite3.connect(f"file:{quote(str(database))}?mode=ro", uri=True)
        try:
            if checked.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                return False
        finally:
            checked.close()
        _verify_private_pdf_backup(directory, manifest)
        _verify_backup_managed_pdf_state(directory, manifest)
        expected = {"manifest.json", "database.sqlite", "media-manifest.json"}
        for item in manifest.get("privateDocuments", []):
            expected.add(f"private-pdfs/{item['storageKey']}")
        managed_pdf_state = directory / MANAGED_PDF_BACKUP_STATE
        if os.path.lexists(managed_pdf_state):
            expected.add(managed_pdf_state.name)
        registry_path = directory / "historical-registry.json"
        registry_digest = manifest.get("historicalRegistrySha256")
        if registry_digest is not None:
            if not SHA256_RE.fullmatch(str(registry_digest)):
                return False
            registry = _cohort_file(registry_path)
            if sha256_file_bytes(registry) != registry_digest or not isinstance(json.loads(registry), list):
                return False
            expected.add(registry_path.name)
        elif os.path.lexists(registry_path):
            return False
        for item in media_doc["media"]:
            if not isinstance(item, dict):
                return False
            relative = item.get("file")
            digest = item.get("sha256")
            size = item.get("size")
            if (not SHA256_RE.fullmatch(str(digest)) or relative != f"media/sha256:{digest}"
                    or type(size) is not int or size < 0):
                return False
            media_file = directory / relative
            media_info = media_file.lstat()
            if (not stat.S_ISREG(media_info.st_mode) or media_info.st_nlink != 1
                    or media_info.st_size != size or sha256_file(media_file) != digest):
                return False
            expected.add(relative)
        with tarfile.open(archive, "r|") as bundle:
            names = set()
            canonical_names = set()
            files = set()
            for member in bundle:
                name = member.name
                relative = name.removeprefix("./")
                if (name.startswith("/") or ".." in Path(name).parts or not relative
                        or Path(relative).as_posix() != relative or relative in canonical_names or name in names
                        or not (member.isfile() or member.isdir())):
                    return False
                names.add(name)
                canonical_names.add(relative)
                if member.isfile():
                    files.add(relative)
                    source = bundle.extractfile(member)
                    if source is None:
                        return False
                    if relative == "manifest.json":
                        embedded = {key: value for key, value in manifest.items() if key != "archiveSha256"}
                        expected_manifest = (json.dumps(embedded, sort_keys=True, separators=(",", ":")) + "\n").encode()
                        if source.read() != expected_manifest:
                            return False
                        continue
                    digest = hashlib.sha256()
                    while True:
                        block = source.read(1024 * 1024)
                        if not block:
                            break
                        digest.update(block)
                    local = directory / relative
                    if not local.is_file() or digest.hexdigest() != sha256_file(local):
                        return False
            if expected != files:
                return False
        return True
    except (OSError, ValueError, KeyError, TypeError, AttributeError, HostFailure,
            tarfile.TarError, sqlite3.Error):
        return False


def _operation_backup_cleanup_candidates(backup_root: Path, history: list[dict], expected_database: str, *, keep: int = 2
                                        ) -> tuple[list[Path], Optional[str]]:
    starts = {row["operationId"]: row for row in history if row.get("record") == "start"
              and row.get("operationKind") is None}
    terminal_order = []
    for row in history:
        operation_id = row.get("operationId")
        if (row.get("record") in ("committed", "recovered") and operation_id in starts
                and operation_id not in terminal_order):
            terminal_order.append(operation_id)
    verified = []
    for operation_id in terminal_order:
        candidate = backup_root / operation_id
        old_pair = starts[operation_id].get("oldPair")
        database_proof = old_pair.get("cmsDatabaseProof") if isinstance(old_pair, dict) else None
        journal_database = database_proof.get("database") if isinstance(database_proof, dict) else None
        if (journal_database == expected_database
                and _verified_cleanup_backup(candidate, operation_id, expected_database)):
            verified.append(candidate)
    if len(verified) < keep:
        return [], f"found {len(verified)} verified terminal operation backups; retaining all"
    preserve = set(verified[-keep:]) if keep else set()
    return [path for path in verified if path not in preserve], None


def _cleanup_operation_backups(config: dict[str, Any], history: list[dict], marker: Optional[dict],
                               operation_id: Optional[str], mounts: set[Path]) -> list[str]:
    backup_root = Path(config["backupRoot"])
    root_info = backup_root.lstat()
    if not stat.S_ISDIR(root_info.st_mode) or stat.S_ISLNK(root_info.st_mode):
        raise HostFailure("operation backup root is unsafe; cleanup refused")
    try:
        expected_database = str(Path(config["cmsDatabase"]).resolve(strict=True))
    except (OSError, KeyError, ValueError):
        print("IKPK housekeeping: backup cleanup skipped: configured CMS database path is unavailable", file=sys.stderr)
        return []
    backup_candidates, retention_note = _operation_backup_cleanup_candidates(
        backup_root, history, expected_database, keep=2)
    if retention_note:
        print(f"IKPK housekeeping: backup cleanup skipped: {retention_note}", file=sys.stderr)
    protected_ids = {operation_id} if operation_id else set()
    if marker and isinstance(marker.get("operationId"), str):
        protected_ids.add(marker["operationId"])
    removed_backups = []
    for path in backup_candidates:
        if path.name in protected_ids:
            continue
        _remove_release_tree(path, mounts)
        removed_backups.append(str(path))
    return removed_backups


def _expire_site_restore(config: dict[str, Any], current_name: str, *, cleanup_pending: bool) -> None:
    state_path = Path(config["siteRefreshState"])
    try:
        info = state_path.lstat()
    except FileNotFoundError:
        previous = {}
        cms = pwd.getpwnam(config["cmsUser"])
        owner, group, mode = cms.pw_uid, cms.pw_gid, 0o640
    else:
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise HostFailure("site-refresh state is unsafe; release cleanup refused")
        owner, group, mode = info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)
        try:
            previous = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("site-refresh state is unreadable; release cleanup refused") from error
        if (not isinstance(previous, dict) or previous.get("status") not in
                ("idle", "failed", "interrupted", "succeeded", "verification-failed")):
            raise HostFailure("site-refresh state is active or unknown; release cleanup refused")
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    record = {"status": "succeeded", "phase": "done",
              "message": ("Сайт обновлён. Удаляются предыдущие релизы после проверки."
                          if cleanup_pending else "Сайт обновлён. Предыдущий релиз удалён после проверки."),
              "releaseId": current_name, "previousReleaseId": None,
              "cleanupPending": cleanup_pending,
              "buildArtifactsCleanupPending": previous.get("buildArtifactsCleanupPending") is True,
              "siteUrl": config.get("siteBaseUrl"),
              "startedAt": previous.get("startedAt") or now,
              "finishedAt": now, "switched": True}
    started_by_admin_id = previous.get("startedByAdminId")
    if (previous.get("status") == "succeeded" and previous.get("phase") == "done"
            and previous.get("releaseId") == current_name
            and isinstance(started_by_admin_id, int) and not isinstance(started_by_admin_id, bool)
            and 0 < started_by_admin_id <= 9007199254740991):
        record["startedByAdminId"] = started_by_admin_id
    directory = state_path.parent
    if directory.is_symlink() or not directory.is_dir():
        raise HostFailure("site-refresh state directory is unsafe; release cleanup refused")
    fd, temporary = tempfile.mkstemp(prefix=f".{state_path.name}.", dir=directory)
    try:
        os.fchown(fd, owner, group)
        os.fchmod(fd, mode)
        payload = (json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n").encode()
        if os.write(fd, payload) != len(payload):
            raise HostFailure("site-refresh state write was incomplete")
        os.fsync(fd)
        os.replace(temporary, state_path)
        dir_fd = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        os.close(fd)
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def _current_rollback_target(root: Path, current: Path, history: list[dict],
                             site_state: Optional[dict]) -> Optional[Path]:
    """Verify the rollback target of the current static-main release, if one exists."""
    current_digest = _tree_sha256(current)
    release_info = None
    release_file = current / "release.json"
    try:
        release_info_stat = release_file.lstat()
    except FileNotFoundError:
        pass
    except OSError as error:
        raise HostFailure("current static release metadata is unreadable; cleanup refused") from error
    else:
        if not stat.S_ISREG(release_info_stat.st_mode) or release_info_stat.st_nlink != 1:
            raise HostFailure("current static release metadata is unsafe; cleanup refused")
        try:
            release_info = json.loads(release_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("current static release metadata is malformed; cleanup refused") from error
        if not isinstance(release_info, dict):
            raise HostFailure("current static release metadata is malformed; cleanup refused")

    starts: dict[str, dict] = {}
    switches: dict[str, dict] = {}
    for row in history:
        if row.get("operationKind") != "static-main":
            continue
        operation = row.get("operationId")
        if not isinstance(operation, str):
            continue
        if row.get("record") == "static-main-start":
            starts[operation] = row
        elif row.get("record") == "static-main-switch-intent":
            switches[operation] = row

    matches = []
    for row in history:
        if row.get("operationKind") != "static-main" or row.get("record") != "static-main-committed":
            continue
        operation = row.get("operationId")
        start = starts.get(operation) if isinstance(operation, str) else None
        switch = switches.get(operation) if isinstance(operation, str) else None
        if not start or not switch or row.get("sourceSha") != start.get("sourceSha"):
            continue
        if (switch.get("candidateStaticPath") != str(current)
                or row.get("staticTreeSha256") != current_digest):
            continue
        if (release_info is not None and (release_info.get("commit") != row.get("sourceSha")
                or release_info.get("operationId") not in (None, operation))):
            continue
        matches.append(start)

    static_candidate_claimed = any(
        row.get("operationKind") == "static-main" and row.get("record") == "static-main-switch-intent"
        and row.get("candidateStaticPath") == str(current) for row in history)
    if matches:
        start = matches[-1]
        raw_target = start.get("oldStaticPath")
        expected_digest = start.get("oldStaticTreeSha256")
    elif static_candidate_claimed:
        raise HostFailure("current static-main candidate differs from its committed journal identity; cleanup refused")
    else:
        starts = {row.get("operationId"): row for row in history
                  if row.get("record") == "start" and row.get("operationKind") is None
                  and isinstance(row.get("operationId"), str)}
        bundles = {row.get("operationId"): row for row in history
                   if row.get("record") == "new-bundle" and isinstance(row.get("operationId"), str)}
        paired_commit = None
        paired_candidate_claimed = False
        for row in history:
            operation = row.get("operationId")
            start = starts.get(operation) if isinstance(operation, str) else None
            bundle = bundles.get(operation) if isinstance(operation, str) else None
            new_pair = bundle.get("newPair") if isinstance(bundle, dict) else None
            if (row.get("record") != "committed" or not start or not isinstance(new_pair, dict)
                    or row.get("sourceSha") != start.get("sourceSha")
                    or current.name != f"{row.get('sourceSha')}-{operation}"):
                continue
            paired_candidate_claimed = True
            if new_pair.get("staticTreeSha256") != current_digest:
                continue
            if release_info is not None and (release_info.get("commit") != row.get("sourceSha")
                    or release_info.get("operationId") not in (None, operation)):
                continue
            paired_commit = row
        if paired_commit is not None:
            # The paired recovery protocol is closed by its terminal commit.
            return None
        if paired_candidate_claimed:
            raise HostFailure("current paired candidate differs from its committed journal identity; cleanup refused")
        if (isinstance(site_state, dict) and site_state.get("status") == "succeeded"
                and site_state.get("phase") == "done" and site_state.get("switched") is True
                and site_state.get("releaseId") == current.name):
            # The CMS workflow owns and expires its previousReleaseId in state.
            return None
        raise HostFailure("current static release has no matching committed identity; cleanup refused")

    if (not isinstance(raw_target, str) or not Path(raw_target).is_absolute()
            or not isinstance(expected_digest, str) or not re.fullmatch(r"[a-f0-9]{64}", expected_digest)):
        raise HostFailure("static rollback target identity is malformed; cleanup refused")
    target = Path(raw_target)
    if target.parent != root or target == current or target.name in ("", ".", ".."):
        raise HostFailure("static rollback target is outside its release root; cleanup refused")
    operation_id = start.get("operationId")
    expired = [row for row in history
               if row.get("operationKind") == "static-main"
               and row.get("operationId") == operation_id
               and row.get("record") == "static-main-rollback-expired"]
    if expired:
        audit = expired[0]
        if (len(expired) != 1 or audit.get("sourceSha") != start.get("sourceSha")
                or audit.get("oldStaticPath") != raw_target
                or audit.get("oldStaticTreeSha256") != expected_digest
                or audit.get("candidateStaticPath") != str(current)
                or audit.get("candidateStaticTreeSha256") != current_digest
                or audit.get("committedStaticTreeSha256") != current_digest
                or audit.get("snapshotId") != next((row.get("snapshotId") for row in history
                    if row.get("record") == "static-main-committed"
                    and row.get("operationId") == operation_id), None)
                or audit.get("targetState") != "absent"
                or not isinstance(audit.get("operator"), str) or not audit["operator"].strip()
                or not isinstance(audit.get("reason"), str) or not audit["reason"].strip()):
            raise HostFailure("expired rollback evidence differs from the current committed release; cleanup refused")
        try:
            target_info = target.lstat()
        except FileNotFoundError:
            return None
        except OSError as error:
            raise HostFailure("expired rollback target cannot be inspected; cleanup refused") from error
        if stat.S_ISDIR(target_info.st_mode) and not stat.S_ISLNK(target_info.st_mode):
            try:
                if _tree_sha256(target) == expected_digest:
                    return target
            except OSError as error:
                raise HostFailure("expired rollback target cannot be verified; cleanup refused") from error
        raise HostFailure("expired rollback target reappeared with different identity; cleanup refused")
    try:
        target_info = target.lstat()
        if not stat.S_ISDIR(target_info.st_mode) or stat.S_ISLNK(target_info.st_mode):
            raise HostFailure("static rollback target expired or is unsafe; cleanup refused")
        if _tree_sha256(target) != expected_digest:
            raise HostFailure("static rollback target expired or changed; cleanup refused")
    except FileNotFoundError as error:
        raise HostFailure("static rollback target expired or unavailable; cleanup refused") from error
    except OSError as error:
        raise HostFailure("static rollback target cannot be verified; cleanup refused") from error
    return target


def _cleanup_site_releases(config: dict[str, Any], state: RehearsalState,
                           operation_id: Optional[str], *, close_marker: bool = True) -> dict[str, list[Any]]:
    try:
        # This must precede every journal query: the normal reader repairs a
        # torn tail, which could erase an unfinished rollback intent.
        history = state.read_journal_for_cleanup(validate_history=True)
    except RehearsalRefusal as error:
        raise HostFailure(str(error)) from error

    def operation_rows(target: str) -> list[dict]:
        return [row for row in history if row.get("operationId") == target]

    marker = _read_site_publication_marker(config)
    if operation_id is None and marker is not None and marker["phase"] != "cleanup-pending":
        rows = operation_rows(marker["operationId"])
        terminal = any(row.get("record") in ("committed", "recovered", "static-main-committed",
                                                "static-main-recovered", "static-main-rolled-back",
                                                "static-main-rollback-completed") for row in rows)
        if not terminal:
            raise HostFailure("a host publication is active; CMS cleanup must retry after it finishes")
        _write_site_publication_marker(config, marker["operationId"], "cleanup-pending")
        marker = _read_site_publication_marker(config)
    if operation_id is not None and marker is not None and marker["operationId"] != operation_id:
        raise HostFailure("release cleanup marker belongs to another operation")
    if state._unfinished_operation_ids(history):
        raise HostFailure("another publication is unfinished; release cleanup refused")
    configured_root = Path(config["staticReleaseRoot"])
    root_info = configured_root.lstat()
    if not stat.S_ISDIR(root_info.st_mode) or stat.S_ISLNK(root_info.st_mode):
        raise HostFailure("static release root is unsafe; cleanup refused")
    root = configured_root.resolve(strict=True)
    current = _current_target(Path(config["currentStatic"])).resolve(strict=True)
    if current.parent != root.resolve(strict=True):
        raise HostFailure("current static release is not a direct child of its configured root")
    site_state_path = Path(config["siteRefreshState"])
    try:
        site_state = json.loads(site_state_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        site_state = None
    except (OSError, ValueError) as error:
        raise HostFailure("CMS site-refresh state is unreadable; release cleanup refused") from error
    if site_state is not None and (not isinstance(site_state, dict) or site_state.get("status") not in
                                   ("idle", "failed", "succeeded")):
        raise HostFailure("CMS refresh or Restore is active or unresolved; release cleanup refused")
    cms_success = (isinstance(site_state, dict) and site_state.get("status") == "succeeded"
                   and site_state.get("phase") == "done" and site_state.get("switched") is True
                   and site_state.get("releaseId") == current.name)
    if operation_id is None:
        if marker is None:
            if not cms_success or site_state.get("cleanupPending") is not True:
                return {"removedReleases": [], "retainedLegacy": []}
            operation_id = f"cms-{current.name}"
            _write_site_publication_marker(config, operation_id, "cleanup-pending")
            marker = _read_site_publication_marker(config)
        operation_id = marker["operationId"]
        if not cms_success:
            rows = operation_rows(operation_id)
            terminal = any(row.get("record") in ("committed", "recovered", "static-main-committed",
                                                    "static-main-recovered", "static-main-rolled-back",
                                                    "static-main-rollback-completed") for row in rows)
            if not terminal:
                raise HostFailure("pending marker has no durable successful publication record")
    else:
        rows = operation_rows(operation_id)
        terminal = any(row.get("record") in ("committed", "recovered", "static-main-committed",
                                                "static-main-recovered", "static-main-rolled-back",
                                                "static-main-rollback-completed") for row in rows)
        if not terminal:
            raise HostFailure("release cleanup requires a durable terminal publication record")
        _write_site_publication_marker(config, operation_id, "cleanup-pending")
        marker = _read_site_publication_marker(config)
    rollback_target = _current_rollback_target(root, current, history, site_state)
    protected = {current, rollback_target}
    temporary_pointers = []
    for pointer in root.parent.glob(".current-next-*"):
        before = pointer.lstat()
        if not stat.S_ISLNK(before.st_mode):
            raise HostFailure("temporary current pointer is not a symlink; cleanup refused")
        match = re.fullmatch(r"\.current-next-([A-Za-z0-9][A-Za-z0-9._-]{0,127})", pointer.name)
        if not match:
            raise HostFailure("temporary current pointer name is unknown; cleanup refused")
        try:
            target = pointer.resolve(strict=True)
            link_text = os.readlink(pointer)
        except OSError as error:
            raise HostFailure("temporary current pointer is unreadable; cleanup refused") from error
        if (target.parent != root or target.name != match.group(1)
                or link_text != f"releases/{match.group(1)}"):
            raise HostFailure("temporary current pointer target is not the exact release child")
        after = pointer.lstat()
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise HostFailure("temporary current pointer changed during cleanup")
        temporary_pointers.append(pointer)
    for pointer in root.parent.glob(".current.new-*"):
        try:
            if not pointer.is_symlink():
                raise HostFailure("temporary current pointer is not a symlink; cleanup refused")
            target = pointer.resolve(strict=True)
        except OSError as error:
            raise HostFailure("temporary current pointer is unreadable; cleanup refused") from error
        if target.parent != root.resolve(strict=True):
            raise HostFailure("temporary current pointer escapes the release root")
        protected.add(target)
    for key in ("siteBuildWorkspaceRoot", "releaseRoot", "backupRoot"):
        value = config.get(key)
        if not value or (key == "siteBuildWorkspaceRoot" and not os.path.lexists(value)):
            continue
        workspace = Path(value).resolve(strict=True)
        if workspace.parent == root.resolve(strict=True):
            protected.add(workspace)
        elif root.resolve(strict=True) in workspace.parents:
            protected.add(root.resolve(strict=True) / workspace.relative_to(root.resolve(strict=True)).parts[0])
    mounts = _mount_points()
    candidates = []
    retained_legacy = []
    for candidate in sorted(root.iterdir()):
        if candidate.name.startswith("."):
            continue
        info = candidate.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise HostFailure("unexpected symlink in static release root; cleanup refused")
        if not stat.S_ISDIR(info.st_mode) or candidate in protected:
            continue
        release_file = candidate / "release.json"
        try:
            release_info = release_file.lstat()
            release = json.loads(release_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            retained_legacy.append({"path": str(candidate), "reason": "release metadata is missing or unreadable"})
            continue
        if (not stat.S_ISREG(release_info.st_mode) or release_info.st_nlink != 1
                or not isinstance(release, dict)
                or not re.fullmatch(r"[a-f0-9]{40}", str(release.get("commit", "")))
                or not isinstance(release.get("snapshotId"), str)
                or not release["snapshotId"].startswith("snap:")):
            retained_legacy.append({"path": str(candidate), "reason": "release metadata is not verifiable"})
            continue
        if any(point == candidate or candidate in point.parents for point in mounts):
            raise HostFailure("release cleanup candidate contains a mount point; cleanup refused")
        candidates.append(candidate)

    # Validate every candidate before the first destructive action. An unknown
    # legacy tree must not leave a partially pruned release set.
    _expire_site_restore(config, current.name, cleanup_pending=True)
    removed = []
    for pointer in temporary_pointers:
        pointer.unlink()
        dir_fd = os.open(root.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    for candidate in candidates:
        _remove_release_tree(candidate, mounts)
        removed.append(str(candidate))
    if "backupRoot" in config:
        removed.extend(_cleanup_operation_backups(config, history, marker, operation_id, mounts))
    _expire_site_restore(config, current.name, cleanup_pending=False)
    if close_marker and marker is not None and operation_id is not None:
        _clear_site_publication_marker(config, operation_id)
    return {"removedReleases": removed, "retainedLegacy": retained_legacy}


def _release_dirs_mentioned(text: str, root: Path) -> set[Path]:
    found = set()
    prefix = str(root) + "/"
    start = 0
    while True:
        index = text.find(prefix, start)
        if index < 0:
            return found
        end = index + len(prefix)
        while end < len(text) and text[end] not in " \t\n\r\"'":
            end += 1
        mentioned = Path(text[index:end])
        try:
            relative = mentioned.relative_to(root)
        except ValueError:
            start = end
            continue
        if relative.parts and (root / relative.parts[0]).exists():
            found.add(root / relative.parts[0])
        start = end


def _restart_cms_releases(config: dict[str, Any], root: Path) -> set[Path]:
    """Protect the workspace a restart would use, not only the running process."""
    protected = set()
    env_files = []
    configured = config.get("cmsEnvironmentFile")
    if isinstance(configured, str) and configured:
        env_files.append(Path(configured))
    unit = config.get("cmsUnit")
    if isinstance(unit, str) and unit:
        if not re.fullmatch(r"[A-Za-z0-9@:.\\_-]+", unit):
            raise HostFailure("CMS unit name is unsafe; cleanup refused")
        try:
            listing = subprocess.check_output(["systemctl", "cat", unit], text=True, stderr=subprocess.DEVNULL)
            pid_text = subprocess.check_output(
                ["systemctl", "show", "-p", "MainPID", "--value", unit], text=True, stderr=subprocess.DEVNULL).strip()
        except (OSError, subprocess.CalledProcessError) as error:
            raise HostFailure("CMS unit environment is unreadable; cleanup refused") from error
        for line in listing.splitlines():
            stripped = line.strip()
            if not stripped.startswith("EnvironmentFile="):
                continue
            value = stripped.split("=", 1)[1].strip()
            if value.startswith("-"):
                value = value[1:]
            env_files.append(Path(value))
        if pid_text not in ("", "0"):
            if not pid_text.isdigit():
                raise HostFailure("CMS service pid is unreadable; cleanup refused")
            try:
                live = Path(os.readlink(f"/proc/{pid_text}/cwd")).resolve()
            except OSError as error:
                raise HostFailure("live CMS workspace is unreadable; cleanup refused") from error
            if root in live.parents:
                protected.add(_cms_release_dir(root, live))
    for env_file in env_files:
        try:
            text = env_file.read_text(encoding="utf-8", errors="replace")
        except OSError as error:
            raise HostFailure("CMS environment file is unreadable; cleanup refused") from error
        protected.update(_release_dirs_mentioned(text, root))
    return protected


def _cms_release_dir(root: Path, path: Path) -> Path:
    relative = path.resolve().relative_to(root)
    if not relative.parts:
        raise HostFailure("CMS path is the release root; cleanup refused")
    return root / relative.parts[0]


def _workspace_dependency_releases(root: Path, workspace_root: Path) -> set[Path]:
    """Production: CMS releases that workspace dependency links point into, from the filesystem alone.

    A dangling or looping link protects only the release its path names and is not a refusal."""
    result = set()
    try:
        for child in workspace_root.iterdir():
            if child.name.startswith(".workspace-removing-"):
                continue
            for part in ("web/node_modules", "cms/node_modules"):
                link = child / part
                if not os.path.islink(link):
                    continue
                target = Path(os.path.realpath(link))
                if root in target.parents:
                    result.add(root / target.relative_to(root).parts[0])
    except OSError as error:
        raise HostFailure("workspace dependency link cannot be read; CMS release cleanup refused") from error
    return result


def _cleanup_cms_releases(config: dict[str, Any], state: RehearsalState) -> list[str]:
    """Remove finished CMS release directories, keeping the live tree and its rollback."""
    # production-static: releaseRoot holds static-main sources only; CMS releases are cleaned by production-paired.
    if config.get("profile") == "production-static":
        return []
    raw_root = config.get("releaseRoot")
    raw_current = config.get("currentCms")
    if not isinstance(raw_root, str) or not isinstance(raw_current, str):
        return []
    try:
        history = state.read_journal_for_cleanup(validate_history=True)
    except RehearsalRefusal as error:
        raise HostFailure(str(error)) from error
    if state._unfinished_operation_ids(history):
        raise HostFailure("another publication is unfinished; CMS release cleanup refused")
    root = Path(raw_root)
    try:
        root_info = root.lstat()
        if not stat.S_ISDIR(root_info.st_mode) or stat.S_ISLNK(root_info.st_mode):
            raise HostFailure("CMS release root is unsafe; cleanup refused")
        root = root.resolve(strict=True)
        current = Path(raw_current).resolve(strict=True)
        current_release = _cms_release_dir(root, current)
    except (OSError, ValueError) as error:
        raise HostFailure("CMS release cleanup cannot inspect its root; cleanup refused") from error
    committed = [row for row in history if row.get("record") == "committed"]
    if not committed:
        return []
    operation_id = committed[-1].get("operationId")
    start = next((row for row in history
                  if row.get("operationId") == operation_id and row.get("record") == "start"), None)
    old_raw = (start or {}).get("oldPair", {}).get("cmsPath") if isinstance(start, dict) else None
    if not isinstance(old_raw, str):
        return []
    old = Path(old_raw)
    try:
        if not old.exists():
            return []
        protected = {current_release, _cms_release_dir(root, old.resolve())}
        protected.update(_restart_cms_releases(config, root))
        if config.get("profile", "staging194") == "staging194":
            protected.update(_latest_capture_referent(history, root))
        workspace_root = config.get("siteBuildWorkspaceRoot")
        if workspace_root and os.path.lexists(workspace_root):
            if config.get("profile", "staging194") == "staging194":
                for workspace in _protected_paired_workspace_paths(config, state):
                    for part in ("web/node_modules", "cms/node_modules"):
                        dependency = (workspace / part).resolve(strict=True)
                        if root in dependency.parents:
                            protected.add(_cms_release_dir(root, dependency))
            else:
                protected.update(_workspace_dependency_releases(root, Path(workspace_root)))
    except (OSError, ValueError) as error:
        raise HostFailure("CMS rollback target is outside its release root; cleanup refused") from error
    mounts = _mount_points()
    removed = []
    for candidate in sorted(root.iterdir()):
        if candidate.name.startswith(".") or candidate in protected:
            continue
        info = candidate.lstat()
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise HostFailure("unexpected entry in CMS release root; cleanup refused")
        _remove_release_tree(candidate, mounts)
        removed.append(str(candidate.resolve()))
    directory = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    return removed


def _cms_process_workspace_references(control_group: str, main_pid: int, *,
                                      cgroups: Path = Path("/sys/fs/cgroup"),
                                      processes: Path = Path("/proc")) -> set[str]:
    if not re.fullmatch(r"/[A-Za-z0-9_./@-]+", control_group) or ".." in Path(control_group).parts:
        raise HostFailure("CMS control group is unavailable or unsafe")
    group = cgroups / control_group.lstrip("/")
    if not group.is_dir() or group.resolve(strict=True) != group:
        raise HostFailure("CMS control group is not a canonical directory")

    def members() -> set[int]:
        listings = sorted(group.rglob("cgroup.procs"))
        if group / "cgroup.procs" not in listings:
            raise HostFailure("CMS control group process list is unavailable")
        return {int(pid) for listing in listings for pid in listing.read_text().split()}

    refs = set()
    pids = members()
    if main_pid not in pids:
        raise HostFailure("CMS main process is outside the effective service control group")
    for pid in pids:
        process = processes / str(pid)
        environment = process.joinpath("environ").read_bytes().split(b"\0")
        workspaces = [item.split(b"=", 1)[1].decode() for item in environment
                      if item.startswith(b"IKPK_BUILD_WORKSPACE=")]
        if len(workspaces) > 1 or (pid == main_pid and not workspaces):
            raise HostFailure("running CMS workspace is missing or ambiguous")
        refs.update(workspaces)
        refs.add(os.readlink(process / "cwd"))
        refs.add(os.readlink(process / "exe"))
        for fd in process.joinpath("fd").iterdir():
            # Ordinary request handling opens and closes descriptors continuously.
            try:
                target = os.readlink(fd)
            except FileNotFoundError:
                continue
            if target.startswith("/"):
                refs.add(target)
        for line in process.joinpath("maps").read_text().splitlines():
            fields = line.split(maxsplit=5)
            if len(fields) == 6 and fields[5].startswith("/"):
                refs.add(fields[5])
    if pids != members():
        raise HostFailure("CMS process inventory changed during inspection")
    return refs


def _protected_paired_workspace_paths(config: dict[str, Any], state: RehearsalState) -> set[Path]:
    root = Path(config["siteBuildWorkspaceRoot"])
    result = set()

    def remember(value: str, *, process_reference: bool = False) -> None:
        value = value.removesuffix(" (deleted)") if process_reference else value
        path = Path(value)
        if not path.is_absolute() or value != os.path.normpath(value):
            raise HostFailure("noncanonical CMS workspace reference")
        target = path.resolve(strict=not process_reference)
        for named in (path, target):
            if named == root:
                raise HostFailure("CMS workspace reference names the workspace root")
            if root in named.parents:
                result.add(root / named.relative_to(root).parts[0])

    unit = config["cmsUnit"]
    properties = run(["/usr/bin/systemctl", "show", unit, "-p", "MainPID",
                      "-p", "WorkingDirectory", "-p", "Environment", "-p", "EnvironmentFiles",
                      "-p", "ActiveState", "-p", "NeedDaemonReload", "-p", "ControlGroup"]).stdout
    values = dict(line.split("=", 1) for line in properties.splitlines() if "=" in line)
    if values.get("ActiveState") != "active" or values.get("NeedDaemonReload") != "no":
        raise HostFailure("running and next-start CMS references are not stable")
    pid = int(values["MainPID"])
    if pid < 2:
        raise HostFailure("CMS main process is unavailable")
    for reference in _cms_process_workspace_references(values.get("ControlGroup", ""), pid):
        remember(reference, process_reference=True)
    if values["WorkingDirectory"]:
        remember(values["WorkingDirectory"])
    key = "IKPK_BUILD_WORKSPACE="
    for assignment in shlex.split(values["Environment"]):
        if assignment.startswith(key):
            remember(assignment[len(key):])
    pattern = r"(/[A-Za-z0-9_.@/-]+) \(ignore_errors=(?:yes|no)\)"
    files = re.findall(pattern, values["EnvironmentFiles"])
    if re.sub(pattern, "", values["EnvironmentFiles"]).strip() or config["cmsEnvironmentFile"] not in files:
        raise HostFailure("effective CMS environment files are ambiguous")
    for raw in files:
        path = Path(raw)
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
            raise HostFailure("effective CMS environment file is unsafe")
        for line in path.read_text(encoding="utf-8").splitlines():
            if re.match(r"^\s*(?:export\s+)?IKPK_BUILD_WORKSPACE\s*=", line):
                parts = shlex.split(line.split("=", 1)[1], comments=True)
                if len(parts) != 1:
                    raise HostFailure("CMS environment workspace is ambiguous")
                remember(parts[0])
    configured = (_staging194_cms_source_env(config) if config.get("profile", "staging194") == "staging194"
                  else _paired_cms_source_env(config))
    if not configured["IKPK_BUILD_WORKSPACE"]:
        raise HostFailure("next-start CMS workspace is missing")
    remember(configured["IKPK_BUILD_WORKSPACE"])
    if _service_pid(unit) != pid:
        raise HostFailure("CMS restarted while inspecting workspace references")

    history = state.read_journal_for_cleanup(validate_history=True)
    committed = [row for row in history if row["record"] == "committed"]
    if not committed:
        raise HostFailure("no committed CMS release identifies the previous workspace")
    old = _effective_old_pair(state, committed[-1]["operationId"])
    previous = old.get("cmsSourceEnvironment", {}).get("IKPK_BUILD_WORKSPACE")
    if not isinstance(previous, str) or not previous:
        raise HostFailure("previous CMS workspace is unavailable in the operation journal")
    remember(previous)
    return result


def _workspace_identity(candidate: Path, expected: dict[str, str]) -> bool:
    marker = candidate / ".ikpk-workspace-identity.json"
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 4096
                    and json.loads(stream.read(4097)) == expected)
    except (OSError, ValueError):
        return False


def _workspace_allocated_bytes(candidate: Path) -> int:
    pending = [candidate]
    total = 0
    while pending:
        path = pending.pop()
        info = path.lstat()
        # Shared regular-file blocks would not be freed by removing this entry.
        if not stat.S_ISREG(info.st_mode) or info.st_nlink == 1:
            total += info.st_blocks * 512
        if stat.S_ISDIR(info.st_mode):
            pending.extend(path.iterdir())
    return total


def _cleanup_paired_workspaces(config: dict[str, Any], state: RehearsalState, *,
                               preview: bool = False, enabled: bool = True) -> dict[str, Any]:
    root = Path(config["siteBuildWorkspaceRoot"])
    expected = (STAGING194_PAIRED_WORKSPACE_ROOT if config.get("profile", "staging194") == "staging194"
                else PRODUCTION_PAIRED_WORKSPACE_ROOT)
    if root != expected:
        raise HostFailure("workspace cleanup root does not match its environment")
    if not os.path.lexists(root):
        return {"workspaceDecisions": []}
    if root.resolve(strict=True) != root or not root.is_dir():
        raise HostFailure("workspace cleanup root is unsafe")
    history = state.read_journal_for_cleanup(validate_history=True)
    if state._read_marker() is not None or state._unfinished_operation_ids(history):
        raise HostFailure("unfinished CMS publication or recovery protects workspaces")
    try:
        protected = _protected_paired_workspace_paths(config, state)
    except (OSError, ValueError, KeyError, HostFailure) as error:
        raise HostFailure("cannot establish all protected CMS workspace references") from error
    terminal = {}
    for row in history:
        if row["record"] in ("committed", "recovered"):
            terminal[row["operationId"]] = row.get("sourceSha")
    mounts = _mount_points()
    decisions = []
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for candidate in sorted(root.iterdir()):
            info = candidate.lstat()
            if candidate.name.startswith(".workspace-removing-"):
                receipt = state.root / (candidate.name + ".json")
                try:
                    record = json.loads(_cohort_file(receipt, maximum=4096))
                    original = root / record["name"]
                    sha, operation = record["sourceSha"], record["operationId"]
                    valid = (receipt.lstat().st_uid == os.geteuid()
                             and re.fullmatch(r"\.workspace-removing-[a-f0-9]{32}", candidate.name)
                             and record["name"] == f"{sha}-{operation}"
                             and terminal.get(operation) == sha and original not in protected
                             and not os.path.lexists(original) and stat.S_ISDIR(info.st_mode)
                             and [info.st_dev, info.st_ino] == record["inode"]
                             and not any(point == candidate or candidate in point.parents for point in mounts))
                except (OSError, ValueError, KeyError, TypeError, HostFailure):
                    valid = False
                decision, reason = "retain", "interrupted deletion evidence is ambiguous"
                if valid:
                    reason = "verified interrupted deletion"
                    if preview:
                        decision = "delete"
                    elif enabled:
                        _remove_quarantined_workspace(candidate.name, directory, info)
                        print(json.dumps({"workspaceRemoved": str(candidate), "reason": reason}), file=sys.stderr, flush=True)
                        receipt.unlink()
                        decision = "removed"
                decisions.append({"path": str(candidate), "decision": decision, "reason": reason,
                                  "estimatedAllocatedBytes": _workspace_allocated_bytes(candidate) if decision == "delete" else 0})
                continue
            match = re.fullmatch(r"([a-f0-9]{40})-([A-Za-z0-9][A-Za-z0-9._-]{0,127})", candidate.name)
            size = 0
            decision, reason = "retain", "unrecognized workspace"
            if candidate in protected:
                reason = "referenced by running, next-start or prior CMS"
            elif not stat.S_ISDIR(info.st_mode) or not match:
                pass
            elif any(point == candidate or candidate in point.parents for point in mounts):
                reason = "mount point in workspace"
            else:
                sha, operation = match.groups()
                identity = {"sourceSha": sha, "operationId": operation}
                if terminal.get(operation) != sha or not _workspace_identity(candidate, identity):
                    reason = "workspace marker and completed journal operation do not match"
                else:
                    size = _workspace_allocated_bytes(candidate)
                    reason = "completed operation with no protected references"
                    if preview:
                        decision = "delete"
                    elif not enabled:
                        reason = "eligible, production workspace cleanup disabled"
                    else:
                        named = os.stat(candidate.name, dir_fd=directory, follow_symlinks=False)
                        if ((named.st_dev, named.st_ino) != (info.st_dev, info.st_ino)
                                or not _workspace_identity(candidate, identity)):
                            raise HostFailure("workspace changed before removal")
                        _assert_workspace_removal_available()
                        tombstone = f".workspace-removing-{uuid.uuid4().hex}"
                        receipt = state.root / (tombstone + ".json")
                        durable_json(receipt, {**identity, "name": candidate.name,
                                               "inode": [info.st_dev, info.st_ino]})
                        os.rename(candidate.name, tombstone, src_dir_fd=directory, dst_dir_fd=directory)
                        os.fsync(directory)
                        _remove_quarantined_workspace(tombstone, directory, info)
                        print(json.dumps({"workspaceRemoved": str(candidate), "reason": reason,
                                          "estimatedAllocatedBytes": size}), file=sys.stderr, flush=True)
                        receipt.unlink()
                        decision = "removed"
            decisions.append({"path": str(candidate), "decision": decision, "reason": reason,
                              "estimatedAllocatedBytes": size})
    finally:
        os.close(directory)
    return {"workspaceDecisions": decisions}


def _assert_workspace_removal_available() -> None:
    if not shutil.rmtree.avoids_symlink_attacks or sys.version_info < (3, 11):
        raise HostFailure("descriptor-relative symlink-resistant removal is unavailable")


def _remove_quarantined_workspace(name: str, directory: int, expected: os.stat_result) -> None:
    _assert_workspace_removal_available()
    current = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != (expected.st_dev, expected.st_ino):
        raise HostFailure("quarantined workspace identity changed during cleanup")
    shutil.rmtree(name, dir_fd=directory)
    os.fsync(directory)


def _assert_production_journal_config(path: Path, expected: Path) -> None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise HostFailure("production journal configuration is unavailable") from error
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
            raise HostFailure("production journal configuration is unsafe")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = json.loads(stream.read(65537))
        if (not isinstance(data, dict) or data.get("stateDir") != str(expected)
                or data.get("profile") != expected.name
                or data.get("publicationLock", str(PRODUCTION_PUBLICATION_LOCK)) != str(PRODUCTION_PUBLICATION_LOCK)):
            raise HostFailure("production journal location differs from the fixed policy")
    except (OSError, ValueError) as error:
        raise HostFailure("cannot validate production journal location") from error
    finally:
        os.close(fd)


def _cleanup_workspace_scope(config: dict[str, Any], state: RehearsalState, *,
                             preview: bool = False) -> dict[str, Any]:
    profile = config.get("profile", "staging194")
    if profile == "staging194":
        if "siteBuildWorkspaceRoot" in config and (preview or os.path.lexists(config["siteBuildWorkspaceRoot"])):
            return _cleanup_paired_workspaces(config, state, preview=preview)
        return {}
    paired = config if profile == "production-paired" else None
    paired_state = state
    with ExitStack() as stack:
        for other in ("initial-prod", "production-paired", "production-static"):
            if other == profile:
                continue
            path = _config_path_for_profile(other)
            journal_root = PRODUCTION_OPERATION_STATE_ROOT / other
            if not os.path.lexists(journal_root) and not os.path.lexists(path):
                continue
            other_config = None
            if other == "production-paired":
                other_config = _root_config(path, expected_profile=other, validate_temporary_root=False)
            else:
                _assert_production_journal_config(path, journal_root)
            info = journal_root.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077
                    or journal_root.resolve(strict=True) != journal_root):
                raise HostFailure("production operation journal directory is unsafe")
            other_state = RehearsalState(journal_root)
            if other_state.root.resolve(strict=True) == state.root.resolve(strict=True):
                other_state = state
            else:
                stack.enter_context(other_state.lock(timeout=2, create=not preview))
            rows = other_state.read_journal_for_cleanup(validate_history=True)
            if other_state._read_marker() is not None or other_state._unfinished_operation_ids(rows):
                raise HostFailure("another production profile has unfinished maintenance")
            if other == "production-paired":
                paired, paired_state = other_config, other_state
        if paired is None:
            if os.path.lexists(PRODUCTION_PAIRED_WORKSPACE_ROOT):
                raise HostFailure("paired workspace root exists without a trusted production configuration")
            return {}
        gate = paired_state.root / "workspace-cleanup.enabled"
        enabled, marker_reason = False, None
        if os.path.lexists(gate):
            try:
                info = gate.lstat()
                problems = []
                if not stat.S_ISREG(info.st_mode):
                    problems.append("not a regular file")
                if info.st_uid != 0:
                    problems.append("not root-owned")
                if info.st_nlink != 1:
                    problems.append("hard-linked")
                if stat.S_IMODE(info.st_mode) != 0o600:
                    problems.append(f"mode {stat.S_IMODE(info.st_mode):04o}, expected 0600")
                if info.st_size != 0:
                    problems.append("not empty")
                if problems:
                    marker_reason = "activation marker unsafe: " + "; ".join(problems)
                else:
                    enabled = True
            except OSError as error:
                marker_reason = f"activation marker unsafe: {error}"
        result = _cleanup_paired_workspaces(paired, paired_state, preview=preview, enabled=enabled)
        result["deletionEnabled"] = enabled
        if marker_reason is not None:
            result["activationMarkerReason"] = marker_reason
        return result


def _workspace_step(config: dict[str, Any], state: RehearsalState) -> tuple[dict[str, Any], Optional[str]]:
    """Production workspace failures are returned so CMS release cleanup still runs; staging194 raises as before."""
    try:
        return _cleanup_workspace_scope(config, state), None
    except (HostFailure, RehearsalRefusal, OSError, ValueError) as error:
        if config.get("profile", "staging194") == "staging194":
            raise
        cause = f": {error.__cause__}" if error.__cause__ is not None else ""
        return {}, f"workspace step failed: {error}{cause}"


def _record_workspace_run(config: dict[str, Any], state: RehearsalState, path: str,
                          result: dict[str, Any], error: Optional[str]) -> None:
    """Rewrite the production-paired status file and log refusals and removals. Never changes the outcome."""
    if config.get("profile", "staging194") == "staging194":
        return
    root = state.root if config.get("profile") == "production-paired" else PRODUCTION_OPERATION_STATE_ROOT / "production-paired"
    reason = error or result.get("activationMarkerReason") or "succeeded"
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    removed = {key: result.get(key) or [] for key in ("removedReleases", "removedCmsReleases",
                                                       "removedStaticSources", "retainedUnknownStaticSources")}
    decisions = result.get("workspaceDecisions", [])
    try:
        if reason != "succeeded" or any(removed.values()) or any(d.get("decision") == "removed" for d in decisions):
            log = root / "workspace-cleanup.log.jsonl"
            if os.path.lexists(log) and log.stat().st_size > 1 << 20:
                os.replace(log, log.with_name(log.name + ".1"))
            entry = {"at": now, "path": path, "profile": config.get("profile"), "reason": reason,
                     "workspaceDecisions": decisions, **removed}
            with log.open("a", encoding="utf-8") as output:
                output.write(json.dumps(entry, sort_keys=True) + "\n")
        if config.get("profile") == "production-static":
            return  # static publications are operator-driven: the client reports their cleanup, the status tracks the timer
        status_path = root / "workspace-cleanup-status.json"
        try:
            previous = json.loads(status_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            previous = {}
        if not isinstance(previous, dict):
            previous = {}
        failures = previous.get("consecutiveFailures")
        status = {"lastRunAt": now, "lastReason": reason,
                  "deletionEnabled": result.get("deletionEnabled", previous.get("deletionEnabled")),
                  "lastSucceededAt": now if error is None else previous.get("lastSucceededAt"),
                  "consecutiveFailures": 0 if error is None else (failures if isinstance(failures, int) else 0) + 1}
        durable_json(status_path, status)
    except (OSError, ValueError, TypeError, RehearsalRefusal) as failure:
        print(f"warning: workspace cleanup log or status not written: {failure}", file=sys.stderr)


def _mark_cleanup_pending(config: dict[str, Any], operation_id: str, message: str) -> None:
    try:
        marker = _read_site_publication_marker(config)
        if marker is not None and marker["operationId"] == operation_id:
            _write_site_publication_marker(config, operation_id, "cleanup-pending", message)
    except (HostFailure, OSError, ValueError):
        pass


def _cleanup_after_commit(config: dict[str, Any], state: RehearsalState, operation_id: str) -> dict[str, Any]:
    result: dict[str, Any] = {}
    workspace_error = None
    try:
        result = _cleanup_site_releases(config, state, operation_id)
        workspace, workspace_error = _workspace_step(config, state)
        result.update(workspace)
        result["removedCmsReleases"] = _cleanup_cms_releases(config, state)
        result.update(_cleanup_static_sources(config, state))
    except (HostFailure, RehearsalRefusal, OSError, ValueError) as error:
        message = "; ".join(filter(None, (workspace_error, str(error))))
        _record_workspace_run(config, state, "post-commit", result, message)
        _mark_cleanup_pending(config, operation_id, message)
        return {"cleanupPending": True, "cleanupError": message[:500]}
    _record_workspace_run(config, state, "post-commit", result, workspace_error)
    if workspace_error is None:
        return result
    _mark_cleanup_pending(config, operation_id, workspace_error)
    return {**result, "cleanupPending": True, "cleanupError": workspace_error[:500]}


def _finish_recovery_terminal(config: dict[str, Any], state: RehearsalState,
                              operation_id: str, result: dict[str, Any]) -> dict[str, Any]:
    if result.get("phase") == "recovered":
        marker = _read_site_publication_marker(config)
        if marker and marker["operationId"] == operation_id:
            _clear_site_publication_marker(config, operation_id)
    elif (result.get("phase") == "committed"
          and result.get("recoveryOutcome") == "verified-forward-commit"):
        result.update(_cleanup_after_commit(config, state, operation_id))
        if not result.get("cleanupPending"):
            marker = _read_site_publication_marker(config)
            if marker and marker["operationId"] == operation_id:
                _clear_site_publication_marker(config, operation_id)
    return result


def _save_bytes(path: Path, payload: bytes, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.parent.is_symlink():
        raise HostFailure(f"refusing symlink parent: {path.parent}")
    temporary = path.with_name(f".{path.name}.new-{os.getpid()}")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _nginx_worker_pids(config: dict[str, Any]) -> set[int]:
    master = run(["/usr/bin/systemctl", "show", config["nginxService"], "-p", "MainPID", "--value"],
                 timeout=15).stdout.strip()
    if not master.isdecimal() or int(master) < 2:
        raise HostFailure("nginx master PID is unavailable; refusing production request drain")
    result: set[int] = set()
    try:
        for entry in Path("/proc").iterdir():
            if not entry.name.isdecimal():
                continue
            try:
                stat_fields = (entry / "stat").read_text(encoding="ascii").rsplit(")", 1)[1].split()
                command = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
            except (OSError, IndexError):
                continue
            if len(stat_fields) > 1 and stat_fields[1] == master and command.startswith("nginx: worker process"):
                result.add(int(entry.name))
    except OSError as error:
        raise HostFailure("cannot inspect nginx workers before production request drain") from error
    if not result:
        raise HostFailure("nginx has no inspectable workers; refusing production request drain")
    return result


def _wait_nginx_workers_exit(pids: set[int], timeout: int = 3600) -> None:
    deadline = time.monotonic() + timeout
    while any(Path("/proc", str(pid)).exists() for pid in pids):
        if time.monotonic() >= deadline:
            raise HostFailure("old nginx workers did not drain; CMS remains running and gated")
        time.sleep(1)


def _write_gate(config: dict[str, Any], enabled: bool) -> None:
    production_drain = enabled and config.get("profile") == "production-paired"
    old_workers: set[int] = set()
    if production_drain:
        old_workers = _nginx_worker_pids(config)
        current = run([config["nginxBinary"], "-T"], timeout=30)
        active_config = current.stdout + current.stderr
        for line in active_config.splitlines():
            match = re.match(r"^\s*worker_shutdown_timeout\s+(\S+)\s*;", line)
            if match and not re.fullmatch(r"0(?:s|m|h)?", match.group(1)):
                raise HostFailure("nginx worker_shutdown_timeout can terminate accepted requests; refusing production drain")
    expressions = [re.escape(prefix.rstrip("/")) for prefix in config["writerPrefixes"]]
    exceptions = [re.escape(prefix.rstrip("/")) for prefix in config["preservePrefixes"]]
    lines = ["# managed by ikpk-rehearsal; included from nginx http context",
             'map "$request_method:$uri" $ikpk_rehearsal_write_block {', "    default 0;"]
    for prefix in exceptions:
        lines.append(f"    ~*^(POST|PUT|PATCH|DELETE):{prefix}(?:/|$) 0;")
    if enabled:
        for prefix in expressions:
            lines.append(f"    ~*^(POST|PUT|PATCH|DELETE):{prefix}(?:/|$) 1;")
    lines.extend(["}", ""])
    map_bytes = "\n".join(lines).encode()
    # The fixed setup binds this server-level include to every CMS-proxy vhost; no locations are added.
    server_bytes = ("# managed by ikpk-rehearsal; included from each configured CMS-proxy vhost\n"
                    "if ($ikpk_rehearsal_write_block) { return 503; }\n").encode()
    if config.get("sitePublicationMarker"):
        managed_locations = Path(config["sitePublicationMarker"]).with_name("managed-pdf-locations.conf")
        if managed_locations.exists():
            server_bytes += f"include {managed_locations};\n".encode()
    map_path = Path(config["nginxMapFile"])
    server_path = Path(config["nginxServerGateFile"])
    old_map = map_path.read_bytes() if map_path.exists() else None
    old_server = server_path.read_bytes() if server_path.exists() else None
    try:
        _save_bytes(map_path, map_bytes, 0o644)
        _save_bytes(server_path, server_bytes, 0o644)
        probe = run([config["nginxBinary"], "-T"], timeout=30)
        active = probe.stdout + probe.stderr
        for required in (str(map_path), str(server_path), "ikpk_rehearsal_write_block"):
            if required not in active:
                raise HostFailure(f"nginx effective config does not include expected gate: {required}")
        run([config["nginxBinary"], "-t"], timeout=30)
        run(["/usr/bin/systemctl", "reload", config["nginxService"]], timeout=30)
        if production_drain:
            _wait_nginx_workers_exit(old_workers)
    except Exception:
        if old_map is None:
            map_path.unlink(missing_ok=True)
        else:
            _save_bytes(map_path, old_map, 0o644)
        if old_server is None:
            server_path.unlink(missing_ok=True)
        else:
            _save_bytes(server_path, old_server, 0o644)
        # Keep the durable maintenance flag on failures. Restore the previous Nginx files,
        # check the restored configuration, and leave the writer gate closed at systemd level.
        run([config["nginxBinary"], "-t"], timeout=30, check=False)
        raise


def _set_flag(config: dict[str, Any], enabled: bool) -> None:
    flag = Path(config["maintenanceFlag"])
    if enabled:
        _save_bytes(flag, b"fenced\n", 0o600)
    else:
        flag.unlink(missing_ok=True)
        fd = os.open(flag.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _stop_writers(config: dict[str, Any]) -> None:
    # Stop every named writer and verify inactive after each unit transition.
    for unit in config["writerUnits"]:
        run(["/usr/bin/systemctl", "stop", unit], timeout=60)
    active = [unit for unit in config["writerUnits"] if run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode == 0]
    if active:
        raise HostFailure(f"writer units remain active: {', '.join(active)}")


def _assert_no_database_handles(database: Path) -> None:
    expected = set()
    for path in (database, Path(str(database) + "-wal"), Path(str(database) + "-shm")):
        try:
            info = path.resolve(strict=True).stat()
        except FileNotFoundError:
            continue
        expected.add((info.st_dev, info.st_ino))
    matches = []
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        fd_root = proc / "fd"
        try:
            descriptors = tuple(fd_root.iterdir())
        except OSError:
            continue
        for descriptor in descriptors:
            try:
                info = descriptor.stat()
            except OSError:
                continue
            if (info.st_dev, info.st_ino) in expected:
                matches.append(proc.name)
                break
    if matches:
        raise HostFailure(f"SQLite database still has open process handles: {', '.join(matches)}")


def _service_pid(unit: str) -> int:
    result = run(["/usr/bin/systemctl", "show", "--property=MainPID", "--value", unit])
    try:
        pid = int(result.stdout.strip())
    except ValueError as error:
        raise HostFailure("systemd returned an invalid CMS MainPID") from error
    if pid <= 1:
        raise HostFailure("CMS service has no live MainPID")
    return pid


def _initial_prod_baseline_db_reference(config: dict[str, Any], database: Path) -> dict[str, Any]:
    """Describe the verified inactive baseline without inventing a process/FD proof."""
    unit = config["cmsUnit"]
    active = run(["/usr/bin/systemctl", "show", "--property=ActiveState", "--value", unit]).stdout.strip()
    pid_raw = run(["/usr/bin/systemctl", "show", "--property=MainPID", "--value", unit]).stdout.strip()
    if active != "inactive" or pid_raw != "0":
        raise HostFailure("initial-prod baseline must remain inactive with MainPID=0 before acquisition")
    resolved = database.resolve(strict=True)
    env_files = run(["/usr/bin/systemctl", "show", "--property=EnvironmentFiles", "--value", unit]).stdout
    env_file_pattern = r"(?<!\S)(-?/[^\s]+) \(ignore_errors=(?:yes|no)\)"
    named = {path.removeprefix("-") for path in re.findall(env_file_pattern, env_files)}
    unparsed = re.sub(env_file_pattern, "", env_files).strip()
    if unparsed or named != {str(INITIAL_PROD_CMS_ENV_FILE)}:
        raise HostFailure("initial-prod inactive baseline has an unreviewed CMS environment-file set")
    try:
        lines = INITIAL_PROD_CMS_ENV_FILE.read_text(encoding="utf-8").splitlines()
    except OSError as error:
        raise HostFailure("cannot read the inventoried initial-prod CMS environment file") from error
    effective = {}
    unit_environment = run(["/usr/bin/systemctl", "show", "--property=Environment", "--value", unit]).stdout
    for assignment in shlex.split(unit_environment):
        key, separator, value = assignment.partition("=")
        if separator and key in ("DATABASE_CLIENT", "DATABASE_FILENAME"):
            effective[key] = value
    values: dict[str, str] = {}
    for line in lines:
        try:
            assignments = shlex.split(line, comments=True)
        except ValueError as error:
            raise HostFailure("initial-prod CMS environment file cannot be parsed safely") from error
        for assignment in assignments:
            key, separator, value = assignment.partition("=")
            if separator and key in ("DATABASE_CLIENT", "DATABASE_FILENAME"):
                if key in values:
                    raise HostFailure("initial-prod CMS environment repeats a database setting")
                values[key] = value
    effective.update(values)
    selected = effective.get("DATABASE_FILENAME")
    try:
        effective_database = Path(selected).resolve(strict=True) if selected else None
    except OSError as error:
        raise HostFailure("initial-prod inactive CMS environment names an unavailable database") from error
    if effective.get("DATABASE_CLIENT") != "sqlite" or effective_database != resolved:
        raise HostFailure("initial-prod inactive CMS environment does not identify the configured SQLite database")
    return {"kind": "inactive-configured-db", "activeState": active, "mainPid": 0,
            "database": str(resolved), "configSha256": _config_sha256(config),
            "environmentFile": str(INITIAL_PROD_CMS_ENV_FILE), "databaseClient": "sqlite"}


def _database_process_proof(pid: int, database: Path) -> dict[str, Any]:
    expected = database.resolve(strict=True)
    try:
        environ = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
        env = dict(item.split(b"=", 1) for item in environ if b"=" in item)
        configured = env.get(b"DATABASE_FILENAME") or env.get(b"DATABASE_PATH")
        if configured is None or Path(os.fsdecode(configured)).resolve(strict=True) != expected:
            raise HostFailure("CMS process environment does not name the configured SQLite database")
        wanted = expected.stat()
        found = False
        for fd_path in Path(f"/proc/{pid}/fd").iterdir():
            try:
                fd_stat = fd_path.stat()
            except OSError:
                continue
            if (fd_stat.st_dev, fd_stat.st_ino) == (wanted.st_dev, wanted.st_ino):
                found = True
                break
        if not found:
            raise HostFailure("CMS process has no open fd for the configured SQLite database")
    except OSError as error:
        raise HostFailure(f"cannot verify CMS process database through /proc: {error}") from error
    return {"pid": pid, "database": str(expected), "device": wanted.st_dev, "inode": wanted.st_ino}


def _wait_health(url: str, seconds: int = 1200) -> None:
    deadline = time.monotonic() + seconds
    last = "no response"
    while time.monotonic() < deadline:
        result = run(["/usr/bin/curl", "--fail", "--silent", "--show-error", "--max-time", "10", url], timeout=12, check=False)
        if result.returncode == 0:
            return
        last = result.stderr.strip() or f"curl exit {result.returncode}"
        time.sleep(5)
    raise HostFailure(f"health did not recover within {seconds}s: {last}")


def _media_inventory(config: dict[str, Any]) -> list[dict[str, Any]]:
    inventory: list[dict[str, Any]] = []
    for entry in config["mediaRoots"]:
        declared_root = Path(entry["path"])
        if declared_root.is_symlink():
            declared_root = declared_root.resolve(strict=True)
        root = declared_root.resolve(strict=True)
        if not root.is_dir():
            raise HostFailure(f"media root is not a directory: {root}")
        for item in sorted(root.rglob("*")):
            if item.is_symlink():
                raise HostFailure(f"media tree contains an unsupported symlink: {item}")
            elif item.is_file():
                relative = item.relative_to(root).as_posix()
                if not relative or any(part in (".", "..") for part in Path(relative).parts):
                    raise HostFailure(f"media path is unsupported: {relative}")
                info = item.stat()
                inventory.append({"url": entry["prefix"] + relative, "sha256": sha256_file(item),
                                  "size": info.st_size,
                                  "originalName": relative, "mode": stat.S_IMODE(item.stat().st_mode),
                                  "uid": info.st_uid, "gid": info.st_gid})
            elif not item.is_dir():
                raise HostFailure(f"media tree contains a non-regular object: {item}")
    inventory.sort(key=lambda item: item["url"])
    return inventory


def _media_state_sha256(inventory: list[dict[str, Any]]) -> str:
    state = [{key: item[key] for key in ("url", "sha256", "size", "mode", "uid", "gid")}
             for item in sorted(inventory, key=lambda value: value.get("url", ""))]
    return hashlib.sha256(json.dumps(state, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _capture_media(config: dict[str, Any], destination: Path) -> list[dict[str, Any]]:
    inventory = _media_inventory(config)
    media_dir = destination / "media"
    media_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    copied: set[str] = set()
    for item in inventory:
        source = next(Path(root["path"]).resolve(strict=True) for root in config["mediaRoots"]
                      if item["url"].startswith(root["prefix"])) / item["originalName"]
        target_name = f"sha256:{item['sha256']}"
        target = media_dir / target_name
        if target_name not in copied:
            shutil.copy2(source, target)
            copied.add(target_name)
        item["file"] = f"media/{target_name}"
    return inventory


MANAGED_PDF_BACKUP_STATE = ".managed-pdf-state.json"


def _capture_backup_managed_pdf_state(config: dict[str, Any], destination: Path) -> Optional[str]:
    if not {"staticReleaseRoot", "currentStatic"}.issubset(config):
        return None
    current = Path(config["currentStatic"])
    state_path = Path(config["staticReleaseRoot"]).parent / MANAGED_PDF_BACKUP_STATE
    if not os.path.lexists(current) and not os.path.lexists(state_path):
        return None
    session = _static_main_managed_pdf_session(config)
    publisher = _PUBLICATION_REMOTE_MODULE
    try:
        state = session.managed_pdf_state_value()
        release = _current_target(current) if os.path.lexists(current) else None
        manifest = session.managed_pdf_manifest(str(release)) if release is not None else None
        if state is None:
            if manifest is not None:
                raise HostFailure("managed PDF backup history is missing for the active release")
            return None
        if state["intent"] is not None:
            raise HostFailure("managed PDF backup has an unfinished activation")
        committed = state["committed"]
        if committed["generation"] > 0:
            if (manifest is None or session.current_release_path() != str(release)
                    or publisher.tree_digest(str(release)) != committed["digest"]
                    or manifest["active"] != committed["active"]
                    or any(os.path.lexists(release / route.lstrip("/")) for route in committed["retired"])):
                raise HostFailure("managed PDF backup history does not match the active release")
        elif manifest is not None:
            raise HostFailure("managed PDF backup has no committed history for the active release")
        raw = _cohort_file(state_path, maximum=publisher.MAX_MANAGED_PDF_STATE_BYTES)
        if json.loads(raw) != state:
            raise HostFailure("managed PDF backup history changed during capture")
        _save_bytes(destination / MANAGED_PDF_BACKUP_STATE, raw)
        return sha256_file_bytes(raw)
    except (OSError, ValueError, publisher.Refusal) as error:
        raise HostFailure(f"managed PDF backup history could not be captured: {error}") from error


def _verify_backup_managed_pdf_state(directory: Path, manifest: dict[str, Any]) -> None:
    path = directory / MANAGED_PDF_BACKUP_STATE
    digest = manifest.get("managedPdfStateSha256")
    if "managedPdfStateSha256" not in manifest and not os.path.lexists(path):
        return
    failure = "managed PDF backup history differs from its manifest digest"
    if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest):
        raise HostFailure(failure)
    try:
        raw = _cohort_file(path, maximum=4 * 1024 * 1024)
    except (OSError, HostFailure) as error:
        raise HostFailure(failure) from error
    if sha256_file_bytes(raw) != digest:
        raise HostFailure(failure)


def _backup(config: dict[str, Any], operation_id: str) -> dict[str, Any]:
    import sqlite3
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    backup_root = Path(config["backupRoot"])
    backup_dir = backup_root / operation_id
    if backup_dir.exists():
        raise HostFailure("backup already exists; inspect the operation before retrying capture")
    for abandoned in backup_root.glob(f".{operation_id}.capture-*"):
        if abandoned.is_symlink() or not abandoned.is_dir():
            raise HostFailure("abandoned backup staging path is not a regular directory")
        shutil.rmtree(abandoned)
    temporary = backup_root / f".{operation_id}.capture-{os.getpid()}"
    temporary.mkdir(mode=0o700, parents=False, exist_ok=False)
    backup_dir = temporary
    database_copy = backup_dir / "database.sqlite"
    _assert_no_database_handles(live)
    # The service is stopped and no process owns the file, so checkpoint through a
    # writable SQLite handle before making the immutable final backup.
    source = sqlite3.connect(str(live), timeout=10)
    try:
        checkpoint = source.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if checkpoint is None or checkpoint[0] != 0 or (checkpoint[1] >= 0 and checkpoint[1] != checkpoint[2]):
            raise HostFailure("WAL checkpoint is busy or incomplete")
        post_checkpoint_live_sha = sha256_file(live)
        target = sqlite3.connect(database_copy)
        try:
            source.backup(target)
        finally:
            target.close()
    finally:
        source.close()
    checked = sqlite3.connect(f"file:{database_copy}?mode=ro", uri=True)
    try:
        integrity = checked.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise HostFailure(f"SQLite backup integrity failed: {integrity}")
    finally:
        checked.close()
    media = _capture_media(config, backup_dir)
    durable_json(backup_dir / "media-manifest.json", {"media": media})
    manifest = {"version": 1, "operationId": operation_id, "database": str(live),
                "postCheckpointLiveSha256": post_checkpoint_live_sha,
                "databaseSha256": sha256_file(database_copy), "mediaManifestSha256": sha256_file(backup_dir / "media-manifest.json"),
                "media": media}
    private_documents = _capture_private_documents(config, database_copy, backup_dir)
    if private_documents:
        manifest["privateDocuments"] = private_documents
    managed_state_digest = _capture_backup_managed_pdf_state(config, backup_dir)
    if managed_state_digest is not None:
        manifest["managedPdfStateSha256"] = managed_state_digest
    if config.get("profile") == "production-paired":
        prior = _current_historical_manifest(config)
        if prior is not None:
            registry_sha = prior["registrySha256"]
            registry = _cohort_file(HISTORICAL_REGISTRY_DIRECTORY / f"registry-{registry_sha}.json")
            if sha256_file_bytes(registry) != registry_sha:
                raise HostFailure("production backup historical registry differs from the active cohort")
            (backup_dir / "historical-registry.json").write_bytes(registry)
            manifest["historicalRegistrySha256"] = registry_sha
    durable_json(backup_dir / "manifest.json", manifest)
    archive = backup_dir / "backup.tar"
    with tarfile.open(archive, "w") as output:
        for path in sorted(backup_dir.rglob("*")):
            if path == archive:
                continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise HostFailure(f"backup contains an unsupported object: {path}")
            output.add(path, arcname=str(path.relative_to(backup_dir)), recursive=False)
    manifest["archiveSha256"] = sha256_file(archive)
    durable_json(backup_dir / "manifest.json", manifest)
    os.replace(temporary, backup_root / operation_id)
    fd = os.open(backup_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return manifest


def _current_target(link: Path) -> Path:
    try:
        info = link.lstat()
        target = link.resolve(strict=True)
    except OSError as error:
        raise HostFailure(f"release pointer is not installed: {link}: {error}") from error
    if not stat.S_ISLNK(info.st_mode) or not target.is_dir():
        raise HostFailure(f"release pointer must be a symlink to a real directory: {link}")
    return target


def _tree_sha256(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        info = path.lstat()
        if path.relative_to(root).as_posix() == "release.json":
            continue
        if stat.S_ISLNK(info.st_mode):
            raise HostFailure(f"release tree contains a symlink: {path}")
        if stat.S_ISDIR(info.st_mode):
            continue
        if not stat.S_ISREG(info.st_mode):
            raise HostFailure(f"release tree contains a non-regular object: {path}")
        relative = path.relative_to(root).as_posix().encode()
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


_PUBLICATION_REMOTE_MODULE = None


def _publication_remote():
    """Load the trusted shared managed-PDF journal/parser from the installed helper set."""
    global _PUBLICATION_REMOTE_MODULE
    if _PUBLICATION_REMOTE_MODULE is None:
        module_path = Path(__file__).resolve().with_name("publication-remote.py")
        if module_path.is_symlink() or not module_path.is_file():
            raise HostFailure("shared managed-PDF publication helper is unavailable")
        spec = importlib.util.spec_from_file_location("ikpk_publication_remote", module_path)
        if spec is None or spec.loader is None:
            raise HostFailure("shared managed-PDF publication helper could not be loaded")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _PUBLICATION_REMOTE_MODULE = module
    return _PUBLICATION_REMOTE_MODULE


def _static_main_managed_pdf_session(config: dict[str, Any]):
    remote = _publication_remote()
    profile = config.get("profile", "staging194")
    destination = "prod" if profile in ("production-static", "production-paired") else "stand"
    root = Path(config["staticReleaseRoot"]).parent
    allow_payment_disabled_offer = (
        profile == "staging194"
        and config.get("siteBaseUrl") == "https://194.226.99.10"
        and config.get("staticMainReleasePolicy") == "ci-only-approved")
    try:
        return remote.PublicationSession(
            str(root), destination, allow_payment_disabled_offer=allow_payment_disabled_offer,
            managed_upload_locations=True)
    except (OSError, _PUBLICATION_REMOTE_MODULE.Refusal) as error:
        raise HostFailure(f"shared managed-PDF journal is unavailable: {error}") from error


def _activate_cms_pdf_release(config: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
    session = _static_main_managed_pdf_session(config)
    publisher = _PUBLICATION_REMOTE_MODULE
    keys = set(request) if isinstance(request, dict) else set()
    if keys == {"recoverPending"} and request["recoverPending"] is True:
        return _recover_cms_pdf_release(config, session, publisher)
    verifying = keys == {"verifyActiveReleaseId", "expectedCurrent"}
    if verifying:
        return _verify_active_cms_pdf_release(config, session, publisher, request)
    restoring = keys == {"restoreReleaseId", "expectedCurrent"}
    if not restoring and keys != {"releaseId", "expectedCurrent", "treeDigest"}:
        raise HostFailure("invalid CMS managed PDF activation request")
    release_id = request["restoreReleaseId" if restoring else "releaseId"]
    if not isinstance(release_id, str) or not re.fullmatch(r"(?:content-\d{1,20}|[a-f0-9]{40}-[A-Za-z0-9][A-Za-z0-9._-]{0,80})", release_id):
        raise HostFailure("invalid CMS managed PDF release identifier")
    root = Path(session.root)
    release_root = Path(session.releases)
    if Path(config["currentStatic"]) != Path(session.current):
        raise HostFailure("CMS managed PDF publication paths are inconsistent")
    target = release_root / release_id
    source = target if restoring else root / ".cms-publication-candidates" / release_id
    try:
        previous = session.current_identity()
        if (previous or {}).get("target") != request["expectedCurrent"]:
            raise HostFailure("current release changed before CMS managed PDF activation")
        session.no_pending()
        if not restoring:
            inbox = source.parent
            info = inbox.lstat()
            if (inbox.resolve(strict=True) != inbox or not stat.S_ISDIR(info.st_mode)
                    or info.st_uid != pwd.getpwnam(config["cmsUser"]).pw_uid or stat.S_IMODE(info.st_mode) != 0o700):
                raise HostFailure("CMS managed PDF publication inbox is unsafe")
            if os.path.lexists(target):
                raise HostFailure("CMS managed PDF staged release already exists")
            digest = publisher.valid_digest(request["treeDigest"])
            # Validate an independent protected copy before changing the serving policy.
            scratch_parent = Path(config["sitePublicationMarker"]).parent if config.get("sitePublicationMarker") else None
            with tempfile.TemporaryDirectory(prefix="ikpk-cms-activation-", dir=scratch_parent) as scratch:
                sealed = Path(scratch) / release_id
                session.copy_sealed_tree(str(source), str(sealed), digest)
                _validate_managed_payment_tree(session, sealed)
                _retain_payment_terms(sealed, inbox / (release_id + ".terms"), root / ".payment-terms", release_id)
                meta = publisher.read_json(str(sealed / "release.json"))
                if (not isinstance(meta, dict) or not re.fullmatch(r"[a-f0-9]{40}", str(meta.get("commit")))
                        or not re.fullmatch(r"snap:[a-f0-9]{64}", str(meta.get("snapshotId")))):
                    raise HostFailure("CMS managed PDF release identity is invalid")
                for path in (root, release_root):
                    info = path.lstat()
                    if path.resolve(strict=True) != path or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
                        raise HostFailure("CMS managed PDF serving directory is not protected")
                    path.chmod(stat.S_IMODE(info.st_mode) & ~0o022)
                try:
                    os.rename(sealed, target)
                except OSError as error:
                    if error.errno != errno.EXDEV:
                        raise
                    session.copy_sealed_tree(str(sealed), str(target), digest)
                publisher.sync_dir(session.releases)
                session.mark_candidate(release_id)
        else:
            digest = publisher.tree_digest(str(target))
            _validate_managed_payment_tree(session, target)
            _retain_payment_terms(target, root / ".payment-terms" / release_id, root / ".payment-terms", release_id)
        meta = publisher.read_json(str(target / "release.json"))
        operation = session.operation({
            "publicationId": "cms-pdf-" + uuid.uuid4().hex,
            "destinationId": session.destination,
            "commit": meta.get("commit"), "snapshotId": meta.get("snapshotId"),
            "releaseId": release_id, "treeDigest": digest,
        })
        session.staged[release_id] = digest
        session.prepare({"operation": operation, "releaseId": release_id,
                         "expectedDigest": digest, "rollback": restoring})
        intent = session.managed_pdf_state_value()["intent"]
        _prepare_managed_upload_locations(config, {"active": intent["nextActive"], "retired": intent["nextRetired"]})
        session.activate({"operation": operation})
        session.complete_recovery({"operation": operation})
        if config.get("siteBaseUrl"):
            _verify_managed_pdf_serving(config, session.managed_pdf_state_value()["committed"])
        session.clear_pending()
        return {"releaseId": release_id, "commit": operation["commit"], "snapshotId": operation["snapshotId"]}
    except (OSError, ValueError, publisher.Refusal) as error:
        raise HostFailure(f"CMS managed PDF activation refused: {error}") from error


def _verify_active_cms_pdf_release(config, session, publisher, request):
    release_id = request["verifyActiveReleaseId"]
    try:
        session.no_pending()
        proof = session.current_release_proof()
        if (proof is None or proof["identity"]["target"] != request["expectedCurrent"]
                or proof["releaseId"] != release_id
                or Path(config["currentStatic"]) != Path(session.current)):
            raise HostFailure("current release changed before CMS managed PDF verification")
        release = Path(session.release(release_id))
        state = session.managed_pdf_state_value()
        committed = state["committed"] if state and state["intent"] is None else None
        if not committed or not committed["generation"]:
            raise HostFailure("current release is missing a protected, committed managed PDF state")
        for directory in (Path(session.root), Path(session.releases), release):
            info = directory.lstat()
            if (directory.resolve(strict=True) != directory or not stat.S_ISDIR(info.st_mode)
                    or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o022):
                raise HostFailure("current release directory is not protected")
        if publisher.tree_digest(str(release)) != committed["digest"]:
            raise HostFailure("current release digest differs from the committed managed PDF state")
        _validate_managed_payment_tree(session, release)
        if session.managed_pdf_manifest(str(release))["active"] != committed["active"]:
            raise HostFailure("current release changes the active managed PDF inventory")
        if not config.get("siteBaseUrl"):
            raise HostFailure("current release cannot be verified without a site URL")
        _verify_managed_pdf_serving(config, committed)
        meta = publisher.read_json(str(release / "release.json"))
        if (not isinstance(meta, dict) or not re.fullmatch(r"[a-f0-9]{40}", str(meta.get("commit")))
                or not re.fullmatch(r"snap:[a-f0-9]{64}", str(meta.get("snapshotId")))):
            raise HostFailure("current release identity is invalid")
        served = _read_served_release(config)
        if served.get("commit") != meta["commit"] or served.get("snapshotId") != meta["snapshotId"]:
            raise HostFailure("served /release.json does not identify the current CMS release")
        return {"releaseId": release_id, "commit": meta["commit"], "snapshotId": meta["snapshotId"]}
    except (OSError, ValueError, publisher.Refusal) as error:
        raise HostFailure(f"CMS managed PDF verification refused: {error}") from error


def _validate_managed_payment_tree(session, release: Path) -> None:
    manifest = session.managed_pdf_manifest(str(release))
    if manifest is None:
        raise HostFailure("managed PDF activation requires an admitted release manifest")
    for entry in manifest["active"]:
        for alias in entry["aliases"]:
            file = release / alias.removeprefix("/")
            if not file.is_file() or file.is_symlink() or sha256_file(file) != entry["sha256"]:
                raise HostFailure(f"managed PDF alias differs from the admitted bytes: {alias}")
    payment = release / "oplata/index.html"
    if not payment.is_file() or payment.is_symlink():
        raise HostFailure("managed PDF release is missing the payment dialog page")
    signed_route = manifest["offerUrl"]
    if session.allow_payment_disabled_offer and signed_route is not None:
        raise HostFailure("payment-disabled staging release unexpectedly contains a signed offer")

    class PaymentConsent(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.consent = False
            self.links = []

        def handle_starttag(self, tag, attrs):
            fields = dict(attrs)
            if tag == "label":
                self.consent = fields.get("for") == "payment-offer"
            if tag == "a" and self.consent:
                self.links.append(fields.get("href"))

        def handle_endtag(self, tag):
            if tag == "label":
                self.consent = False

    parser = PaymentConsent()
    parser.feed(payment.read_text(encoding="utf-8"))
    if parser.links != ([signed_route] if signed_route else []):
        raise HostFailure("managed PDF link in the payment dialog differs from the admitted offer")


def _recover_cms_pdf_release(config: dict[str, Any], session, publisher) -> dict[str, Any]:
    try:
        if not os.path.lexists(session.pending):
            if os.path.lexists(session.preparation):
                raise HostFailure("CMS managed PDF activation has incomplete preparation evidence")
            return {"status": "idle"}
        operation = session.read_pending()
        if not operation["publicationId"].startswith("cms-pdf-"):
            raise HostFailure("pending publication is not a CMS managed PDF activation")
        preparation = session.read_preparation(operation)
        operation_data = {"operation": operation}
        state = session.managed_pdf_state_value()
        intent = state["intent"] if state else None
        old_pointer = preparation and session.current_identity() == preparation["previousCurrent"]
        old_intent_pointer = intent and intent["op"] == operation and session.current_release_proof() == intent["old"]
        if old_pointer or old_intent_pointer:
            session.cancel_recovery(operation_data)
            return {"status": "cancelled", "releaseId": operation["releaseId"]}
        session.complete_recovery(operation_data)
        if config.get("siteBaseUrl"):
            _verify_managed_pdf_serving(config, session.managed_pdf_state_value()["committed"])
        session.clear_pending()
        return {"status": "completed", "releaseId": operation["releaseId"]}
    except (OSError, ValueError, publisher.Refusal) as error:
        raise HostFailure(f"CMS managed PDF recovery refused: {error}") from error


def _managed_upload_locations(config: dict[str, Any], manifest: dict[str, Any],
                              retained_routes: set[str] | None = None) -> bytes:
    current = config["currentStatic"]
    if current != "/var/www/ikpk/current":
        raise HostFailure("managed raw PDF routes require the fixed static pointer")
    routes = set(manifest["retired"]) | (retained_routes or set())
    for item in manifest["active"]:
        routes.update([item["url"], *item["aliases"]])
    uploads = sorted(route for route in routes if route.startswith("/uploads/"))
    lines = ["# Managed legacy upload PDFs follow the same active release pointer as pages."]
    if uploads:
        roots = [item["path"] for item in config["mediaRoots"] if item.get("prefix") == "/uploads/"]
        if len(roots) != 1 or not re.fullmatch(r"/[A-Za-z0-9._/-]+", roots[0]):
            raise HostFailure("managed raw PDF routes require one literal legacy upload directory")
        legacy = roots[0].rstrip("/")
        for route in uploads:
            if any(not (char.isalnum() or char in "/._~-") for char in route):
                raise HostFailure("invalid legacy upload PDF route in committed history")
            relative = route.removeprefix("/uploads/")
            lines.extend([
                f'location = "{route}" {{',
                "    open_file_cache off;",
                f"    set $ikpk_managed_pdf_base {current}/uploads;",
                f"    if (!-f {current}/.ikpk-managed-pdfs.json) {{",
                f"        set $ikpk_managed_pdf_base {legacy};",
                "    }",
                f'    alias "$ikpk_managed_pdf_base/{relative}";',
                '    add_header Cache-Control "no-cache" always;',
                '    add_header X-Robots-Tag "noindex, nofollow" always;',
                "}",
            ])
    return ("\n".join(lines) + "\n").encode("utf-8")


def _prepare_managed_upload_locations(config: dict[str, Any], manifest: dict[str, Any]) -> None:
    if "sitePublicationMarker" not in config:
        return
    path = Path(config["sitePublicationMarker"]).with_name("managed-pdf-locations.conf")
    desired = _managed_upload_locations(config, manifest)
    if not os.path.lexists(path) and b'location =' not in desired:
        return
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
            or stat.S_IMODE(info.st_mode) != 0o644):
        raise HostFailure("managed raw PDF locations file is not protected")
    previous = path.read_bytes()
    retained = {route.decode("utf-8") for route in re.findall(rb'^location = "([^"\n]+)"', previous, re.MULTILINE)}
    expected = _managed_upload_locations(config, manifest, retained)
    if b'location =' not in expected:
        return
    old_workers = _nginx_worker_pids(config)
    try:
        if previous != expected:
            _save_bytes(path, expected, 0o644)
        probe = run([config["nginxBinary"], "-T"], timeout=30)
        if f"# configuration file {path}:" not in probe.stdout + probe.stderr:
            raise HostFailure("nginx does not include managed raw PDF locations")
        run([config["nginxBinary"], "-t"], timeout=30)
        # Reapply on retry even if the file is unchanged: a prior process may
        # have died between replacing the include and reloading nginx.
        run(["/usr/bin/systemctl", "reload", config["nginxService"]], timeout=30)
        _wait_nginx_workers_exit(old_workers, timeout=120)
    except Exception:
        if previous != expected:
            _save_bytes(path, previous, 0o644)
        raise


def _verify_managed_pdf_serving(config: dict[str, Any], committed: dict[str, Any]) -> None:
    site = config["siteBaseUrl"].rstrip("/")
    with tempfile.TemporaryDirectory(prefix="ikpk-managed-pdf-probes-") as temporary:
        pdf = Path(temporary) / "response.pdf"
        for document in committed["active"]:
            for route in [document["url"], *document["aliases"]]:
                result = run(["/usr/bin/curl", "--silent", "--show-error", "--max-time", "15",
                              "--max-filesize", str(10 * 1024 * 1024), "--output", str(pdf),
                              "--write-out", "%{http_code} %{content_type}", site + quote(route, safe="/")],
                             check=False, timeout=20)
                if (result.returncode != 0 or result.stdout.split(";", 1)[0].strip() != "200 application/pdf"
                        or not pdf.is_file() or sha256_file(pdf) != document["sha256"]):
                    raise HostFailure(f"active managed PDF bytes are not served: {route}")
                pdf.unlink()
        for route in committed["retired"]:
            result = run(["/usr/bin/curl", "--silent", "--show-error", "--max-time", "15", "--output", "/dev/null",
                          "--write-out", "%{http_code}", site + quote(route, safe="/")], check=False, timeout=20)
            if result.returncode != 0 or result.stdout.strip() not in ("404", "410"):
                raise HostFailure(f"retired managed PDF remains accessible: {route}")


def _read_cms_handoff(peer: socket.socket) -> tuple[dict[str, Any], int]:
    descriptors = array.array("i")
    payload, ancillary, flags, _ = peer.recvmsg(8193, socket.CMSG_SPACE(2 * descriptors.itemsize))
    try:
        for level, kind, value in ancillary:
            if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS:
                raise HostFailure("CMS managed PDF activation received an unknown socket attachment")
            descriptors.frombytes(value[:len(value) - (len(value) % descriptors.itemsize)])
        if flags & socket.MSG_CTRUNC or len(descriptors) != 1:
            raise HostFailure("CMS managed PDF activation must carry one publication lock descriptor")
        while len(payload) <= 8192:
            more = peer.recv(8193 - len(payload))
            if not more:
                break
            payload += more
        if not payload or len(payload) > 8192:
            raise HostFailure("CMS managed PDF activation request has invalid size")
        return json.loads(payload), descriptors.pop()
    finally:
        for fd in descriptors:
            os.close(fd)


def cms_publication_main(profile: str) -> int:
    if sys.argv[1:] == ["serve"] and os.geteuid() == 0:
        with socket.socket(fileno=0) as peer:
            peer.settimeout(30)
            try:
                config = _root_config(_config_path_for_profile(profile), expected_profile=profile)
                credentials = peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
                _, uid, _ = struct.unpack("3i", credentials)
                if uid != pwd.getpwnam(config["cmsUser"]).pw_uid:
                    raise HostFailure("CMS managed PDF publication caller is not the configured CMS user")
                request, lock_fd = _read_cms_handoff(peer)
                try:
                    with _destination_publication_lock(config, prelocked_fd=lock_fd):
                        if _read_site_publication_marker(config) is not None:
                            raise HostFailure("host publication must be recovered before CMS activation")
                        result = _activate_cms_pdf_release(config, request)
                finally:
                    os.close(lock_fd)
            except (OSError, ValueError, HostFailure) as error:
                result = {"error": str(error)}
            peer.sendall(json.dumps(result, sort_keys=True).encode("utf-8"))
            return 0

    try:
        if len(sys.argv) != 1:
            raise HostFailure("CMS managed PDF publication uses a fixed local socket")
        request = sys.stdin.buffer.read(8193)
        if not request or len(request) > 8192:
            raise HostFailure("CMS managed PDF activation request has invalid size")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(50 * 60)
            peer.connect("/run/ikpk-cms-publication.sock")
            credentials = peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            _, uid, _ = struct.unpack("3i", credentials)
            if uid != 0:
                raise HostFailure("CMS managed PDF publication socket is not root-owned")
            sent = peer.sendmsg([request], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [3]))])
            if sent < len(request):
                peer.sendall(request[sent:])
            peer.shutdown(socket.SHUT_WR)
            with peer.makefile("rb") as response:
                payload = response.read(8193)
        if len(payload) > 8192:
            raise HostFailure("CMS managed PDF publication response has invalid size")
        result = json.loads(payload)
        if "error" in result:
            raise HostFailure(result["error"])
        print(json.dumps(result, sort_keys=True))
        return 0
    except (OSError, ValueError, HostFailure) as error:
        print(str(error), file=sys.stderr)
        return 1


def _static_main_managed_pdf_admission(config: dict[str, Any], candidate: Path, *, reconcile: bool = True):
    session = _static_main_managed_pdf_session(config)
    try:
        return session, session.validate_static_main_managed_pdf_admission(
            str(candidate.resolve(strict=True)), reconcile=reconcile)
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error


def _finish_static_main_managed_pdf_commit(config: dict[str, Any], candidate: Path, digest: str):
    session = _static_main_managed_pdf_session(config)
    try:
        return session.finish_static_main_managed_pdf_commit(str(candidate.resolve(strict=True)), digest)
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error


def _assert_static_main_automatic_rollback_pdf_compatible(config: dict[str, Any], candidate: Path,
                                                          old: Path) -> None:
    session, admission = _static_main_managed_pdf_admission(config, candidate, reconcile=False)
    if not admission or not admission.get("managed"):
        return
    old_manifest = session.managed_pdf_manifest(str(old))
    if old_manifest is None:
        raise HostFailure("static-main rollback refused because the previous release has no managed PDF proof")
    old_routes = session.managed_pdf_route_set(old_manifest["active"])
    incompatible = sorted(old_routes.intersection(admission["retired"]))
    if incompatible:
        raise HostFailure("static-main rollback refused because it would restore retired managed PDF routes: "
                          + ", ".join(incompatible))


def _assert_paired_managed_pdf_release_protected(config: dict[str, Any], candidate: Path,
                                                 digest: str, *, legacy_parents: bool = False) -> None:
    """Require a static release to be immutable to CMS before it seeds PDF history."""
    release_root = Path(config["staticReleaseRoot"])
    try:
        publication_root = release_root.parent
        publication_root_info = publication_root.lstat()
        root_info = release_root.lstat()
        candidate_info = candidate.lstat()
        owner = os.geteuid()
        if (publication_root.resolve(strict=True) != publication_root
                or not stat.S_ISDIR(publication_root_info.st_mode) or publication_root_info.st_uid != owner
                or (not legacy_parents and publication_root_info.st_mode & 0o022)
                or release_root.resolve(strict=True) != release_root or candidate.resolve(strict=True) != candidate
                or not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != owner
                or (not legacy_parents and root_info.st_mode & 0o022)
                or not stat.S_ISDIR(candidate_info.st_mode) or candidate_info.st_uid != owner
                or stat.S_IMODE(candidate_info.st_mode) & 0o022
                or candidate.parent != release_root):
            raise HostFailure("paired managed PDF candidate is not a protected root-owned static release")
        before = _tree_sha256(candidate)
        if before != digest:
            raise HostFailure("paired managed PDF candidate differs from the accepted static tree")
        for path in (candidate, *candidate.rglob("*")):
            info = path.lstat()
            if (info.st_uid != owner or info.st_mode & 0o022
                    or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))):
                raise HostFailure("paired managed PDF candidate contains a writable or unsupported object")
        if _tree_sha256(candidate) != before:
            raise HostFailure("paired managed PDF candidate changed during protection checks")
    except OSError as error:
        raise HostFailure("paired managed PDF candidate could not be protected") from error


def _paired_pdf_directory_modes(config: dict[str, Any]) -> list[dict[str, int]]:
    releases = Path(config["staticReleaseRoot"])
    modes = []
    for path in (releases.parent, releases):
        info = path.lstat()
        if path.resolve(strict=True) != path or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            raise HostFailure("paired PDF publication directories are not controlled by the host helper")
        modes.append({"device": info.st_dev, "inode": info.st_ino, "mode": stat.S_IMODE(info.st_mode)})
    return modes


def _set_paired_pdf_directory_modes(config: dict[str, Any], modes: list[dict[str, int]], *, restore: bool) -> None:
    releases = Path(config["staticReleaseRoot"])
    if len(modes) != 2:
        raise HostFailure("paired PDF publication directory evidence is invalid")
    for path, saved in zip((releases.parent, releases), modes):
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            current = os.fstat(fd)
            original = saved["mode"]
            protected = original & ~0o022
            if ((current.st_dev, current.st_ino) != (saved["device"], saved["inode"])
                    or current.st_uid != os.geteuid()
                    or stat.S_IMODE(current.st_mode) not in (original, protected)):
                raise HostFailure("paired PDF publication directory identity changed")
            os.fchmod(fd, original if restore else protected)
            os.fsync(fd)
        finally:
            os.close(fd)


def _paired_pdf_directory_record(state: RehearsalState, operation_id: str) -> Optional[dict]:
    return next((row for row in state._operation_rows(operation_id)
                 if row.get("record") == "paired-pdf-directory-protection"), None)


def _prepare_paired_pdf_directories(config: dict[str, Any], state: RehearsalState,
                                     operation_id: str, candidate: Path, digest: str) -> None:
    if config.get("profile", "staging194") not in ("staging194", "production-paired"):
        return
    session = _static_main_managed_pdf_session(config)
    if session.managed_pdf_manifest(str(candidate)) is None:
        return
    evidence = _paired_pdf_directory_record(state, operation_id)
    if evidence is not None:
        if evidence.get("candidateDigest") != digest:
            raise HostFailure("paired PDF directory transition names a different candidate")
        _set_paired_pdf_directory_modes(config, evidence["directories"], restore=False)
        return
    modes = _paired_pdf_directory_modes(config)
    if not any(item["mode"] & 0o022 for item in modes):
        return
    _assert_paired_managed_pdf_release_protected(config, candidate, digest, legacy_parents=True)
    _validate_managed_payment_tree(session, candidate)
    history = session.managed_pdf_state_value()
    if history is not None and (history["committed"]["generation"] != 0 or history["intent"] is not None):
        raise HostFailure("existing managed PDF history has unexpectedly writable publication directories")
    state._append({"version": 1, "record": "paired-pdf-directory-protection", "operationKind": "paired",
                   "operationId": operation_id, "candidateDigest": digest, "directories": modes})
    _set_paired_pdf_directory_modes(config, modes, restore=False)


def _restore_paired_pdf_directories(config: dict[str, Any], state: RehearsalState,
                                     operation_id: str, active: Path) -> None:
    evidence = _paired_pdf_directory_record(state, operation_id)
    if evidence is None:
        return
    session = _static_main_managed_pdf_session(config)
    if session.managed_pdf_manifest(str(active)) is not None:
        return
    history = session.managed_pdf_state_value()
    if (history is not None and (history["committed"]["generation"] != 0 or history["intent"] is not None)
            or _current_target(Path(config["currentStatic"])) != active):
        raise HostFailure("cannot restore legacy publication directories after managed PDF activation")
    _set_paired_pdf_directory_modes(config, evidence["directories"], restore=True)


def _paired_managed_pdf_admission(config: dict[str, Any], candidate: Path, *, reconcile: bool = True):
    session = _static_main_managed_pdf_session(config)
    try:
        candidate_manifest = session.managed_pdf_manifest(str(candidate.resolve(strict=True)))
        if candidate_manifest is not None:
            _validate_managed_payment_tree(session, candidate)
        state = session.managed_pdf_state_value()
        if candidate_manifest is None and state is None:
            current = session.current_identity()
            if current is None:
                return session, None
            current_path = os.path.realpath(session.current)
            if session.managed_pdf_manifest(current_path) is None:
                return session, None
        return session, session.validate_managed_pdf_admission(
            str(candidate.resolve(strict=True)), reconcile=reconcile)
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error


def _admit_paired_managed_pdf_candidate(config: dict[str, Any], candidate: Path, digest: str, *, reconcile: bool = True):
    if config.get("profile", "staging194") not in ("staging194", "production-paired"):
        return None, None
    session = _static_main_managed_pdf_session(config)
    try:
        candidate_manifest = session.managed_pdf_manifest(str(candidate.resolve(strict=True)))
        state = session.managed_pdf_state_value()
        if candidate_manifest is None and (state is None or state["committed"]["generation"] == 0):
            current = session.current_identity()
            if current is None or session.managed_pdf_manifest(os.path.realpath(session.current)) is None:
                return session, None
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error
    _assert_paired_managed_pdf_release_protected(config, candidate, digest)
    return _paired_managed_pdf_admission(config, candidate, reconcile=reconcile)


def _assert_paired_automatic_rollback_pdf_compatible(config: dict[str, Any], candidate: Path,
                                                     old: Path) -> None:
    session, admission = _paired_managed_pdf_admission(config, candidate, reconcile=False)
    if not admission or not admission.get("managed"):
        state = session.managed_pdf_state_value()
        old_manifest = session.managed_pdf_manifest(str(old))
        if old_manifest is not None and (state is None or state["committed"]["generation"] == 0):
            raise HostFailure("paired recovery refused because the previous release has managed PDFs but no committed history")
        return
    old_manifest = session.managed_pdf_manifest(str(old))
    if old_manifest is None:
        raise HostFailure("paired recovery refused because the previous release has no managed PDF proof")
    old_routes = session.managed_pdf_route_set(old_manifest["active"])
    incompatible = sorted(old_routes.intersection(admission["retired"]))
    if incompatible:
        raise HostFailure("paired recovery refused because it would restore retired managed PDF routes: "
                          + ", ".join(incompatible))


def _finish_paired_managed_pdf_commit(config: dict[str, Any], candidate: Path, digest: str):
    if (config.get("profile", "staging194") not in ("staging194", "production-paired")
            or not {"staticReleaseRoot", "currentStatic"}.issubset(config)):
        return None
    session = _static_main_managed_pdf_session(config)
    try:
        manifest = session.managed_pdf_manifest(str(candidate))
        state = session.managed_pdf_state_value()
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error
    if manifest is None and (state is None or state["committed"]["generation"] == 0):
        return None
    return _finish_static_main_managed_pdf_commit(config, candidate, digest)


def _reconcile_paired_managed_pdf_state(config: dict[str, Any]) -> None:
    if (config.get("profile", "staging194") not in ("staging194", "production-paired")
            or not {"staticReleaseRoot", "currentStatic"}.issubset(config)):
        return
    session = _static_main_managed_pdf_session(config)
    try:
        state = session.reconcile_managed_pdf_state()
        if state is not None and state["intent"] is not None:
            raise HostFailure("managed PDF activation remains pending; recover it before paired CMS update")
        current = session.current_identity()
        if current is not None:
            current_path = session.current_release_path()
            manifest = session.managed_pdf_manifest(current_path)
            if manifest is not None and (state is None or state["committed"]["generation"] == 0):
                raise HostFailure("current managed PDF release has no committed history; repair it before paired CMS update")
    except (_PUBLICATION_REMOTE_MODULE.Refusal, OSError, ValueError) as error:
        raise HostFailure(str(error)) from error


PAIRED_CMS_ENV_KEYS = ("IKPK_BUILD_WORKSPACE", "IKPK_INSTALLED_COMMIT", "INITIAL_PROD_PROFILE",
                       "DEPLOY_MODE", "PAYMENT_ROLE", "PAYMENT_ENDPOINT_PROD", "DEMO_FORMS",
                       "CHAT_LOADER_SRC", "CHAT_OFFLINE_MESSAGE")
STAGING194_CMS_SOURCE_ENV_KEYS = ("IKPK_BUILD_WORKSPACE", "IKPK_INSTALLED_COMMIT")


def _paired_cms_source_env(config: dict[str, Any]) -> dict[str, Optional[str]]:
    path = Path(config["cmsEnvironmentFile"])
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0:
        raise HostFailure("paired CMS environment file is not a regular unlinked file")
    text = path.read_text(encoding="utf-8")
    values: dict[str, Optional[str]] = {key: None for key in PAIRED_CMS_ENV_KEYS}
    for key in PAIRED_CMS_ENV_KEYS:
        matches = re.findall(rf"^(?:export\s+)?{re.escape(key)}=(.*)$", text, re.MULTILINE)
        if len(matches) > 1:
            raise HostFailure(f"paired CMS environment repeats {key}")
        if matches:
            values[key] = matches[0].strip().strip('"').strip("'")
    return values


def _write_paired_cms_source_env(config: dict[str, Any], values: dict[str, Optional[str]]) -> None:
    if set(values) != set(PAIRED_CMS_ENV_KEYS):
        raise HostFailure("paired CMS environment update may change only the two source-version keys")
    path = Path(config["cmsEnvironmentFile"])
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise HostFailure("paired CMS environment file is not a regular unlinked file")
    text = path.read_text(encoding="utf-8")
    for key, value in values.items():
        if value is not None and ("\n" in value or "\r" in value or not value):
            raise HostFailure(f"invalid paired CMS environment value for {key}")
    output = []
    seen = set()
    for line in text.splitlines(keepends=True):
        matched = next((key for key in PAIRED_CMS_ENV_KEYS
                        if re.match(rf"^(?:export\s+)?{re.escape(key)}=", line)), None)
        if matched is None:
            output.append(line)
            continue
        if matched in seen:
            raise HostFailure(f"paired CMS environment repeats {matched}")
        seen.add(matched)
        if values[matched] is not None:
            ending = "\n" if line.endswith("\n") else ""
            output.append(f"{matched}={values[matched]}{ending}")
    for key, value in values.items():
        if value is not None and key not in seen:
            if output and not output[-1].endswith("\n"):
                output[-1] += "\n"
            output.append(f"{key}={value}\n")
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        os.fchmod(fd, stat.S_IMODE(info.st_mode))
        os.fchown(fd, info.st_uid, info.st_gid)
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as target:
            target.write("".join(output))
            target.flush()
            os.fsync(target.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def _staging194_cms_source_env(config: dict[str, Any]) -> dict[str, Optional[str]]:
    path = Path(config["cmsEnvironmentFile"])
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise HostFailure("staging194 source environment must be a root-owned 0600 regular file")
    try:
        lines = path.read_bytes().splitlines()
    except OSError as error:
        raise HostFailure("staging194 source environment is unreadable") from error
    if len(lines) != len(STAGING194_CMS_SOURCE_ENV_KEYS):
        raise HostFailure("staging194 source environment must contain exactly two assignments")
    values: dict[str, Optional[str]] = {}
    for line in lines:
        match = re.fullmatch(rb"(IKPK_BUILD_WORKSPACE|IKPK_INSTALLED_COMMIT)=([^\s]+)", line)
        if not match:
            raise HostFailure("staging194 source environment has an unsupported assignment layout")
        key = match.group(1).decode("ascii")
        if key in values:
            raise HostFailure("staging194 source environment repeats a source key")
        values[key] = match.group(2).decode("utf-8")
    if set(values) != set(STAGING194_CMS_SOURCE_ENV_KEYS):
        raise HostFailure("staging194 source environment must contain both source keys")
    return values


def _write_staging194_cms_source_env(config: dict[str, Any], values: dict[str, Optional[str]]) -> None:
    if set(values) != set(STAGING194_CMS_SOURCE_ENV_KEYS):
        raise HostFailure("staging194 source environment update must contain exactly two keys")
    for key, value in values.items():
        if not isinstance(value, str) or not value or "\n" in value or "\r" in value:
            raise HostFailure(f"invalid staging194 source environment value for {key}")
    path = Path(config["cmsEnvironmentFile"])
    _staging194_cms_source_env(config)  # Validate owner, mode, inode count, and exact layout before replace.
    info = path.lstat()
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        os.fchown(fd, info.st_uid, info.st_gid)
        with os.fdopen(fd, "wb") as target:
            for key in STAGING194_CMS_SOURCE_ENV_KEYS:
                target.write(key.encode("ascii") + b"=" + values[key].encode("utf-8") + b"\n")
            target.flush()
            os.fsync(target.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def _assert_staging194_source_env_effective(config: dict[str, Any]) -> None:
    expected = str(Path(config["cmsEnvironmentFile"]))
    output = run(["/usr/bin/systemctl", "show", "--property=EnvironmentFiles", "--value",
                  config["cmsUnit"]]).stdout.strip()
    pattern = r"(?<!\S)(-?/[A-Za-z0-9_./-]+) \(ignore_errors=(?:yes|no)\)"
    entries = re.findall(pattern, output)
    if re.sub(pattern, "", output).strip() or len(entries) != 3 or entries[-1].removeprefix("-") != expected:
        raise HostFailure("staging194 source environment is not the last of the three effective unit files")


def _assert_staging194_workspace_ready(config: dict[str, Any], workspace: str | Path) -> None:
    workspace_path = Path(workspace)
    if not workspace_path.is_absolute() or workspace_path.is_symlink() or not workspace_path.is_dir():
        raise HostFailure("staging194 source workspace is unavailable")
    required = (
        "web/node_modules/astro/package.json", "web/node_modules/tsx/package.json",
        "cms/scripts/capture-staging194.py", "scripts/lib/seal-staging193-capture.mjs",
        "scripts/lib/staging193-capture-bundle.mjs", "scripts/lib/server-capture-sqlite.mjs",
    )
    if b"from private_document_files import" in (workspace_path / "cms/scripts/capture-staging194.py").read_bytes():
        required += ("scripts/lib/private_document_files.py",)
    code = ("import os,sys; root=sys.argv[1]; files=sys.argv[2:]; "
            "sys.exit(0 if all(os.path.isfile(os.path.join(root,p)) and "
            "os.access(os.path.join(root,p), os.R_OK) for p in files) else 1)")
    _run_as_cms(config, workspace_path, ["/usr/bin/python3", "-c", code,
                 str(workspace_path), *required], timeout=60, read_only_path=workspace_path)


def _preflight_staging194_source(config: dict[str, Any], workspace: Path,
                                 source_sha: str, operation_id: Optional[str] = None) -> None:
    release_root = Path(config["releaseRoot"]).absolute()
    workspace = workspace.absolute()
    expected_name = (rf"{re.escape(source_sha)}-{re.escape(operation_id)}" if operation_id is not None
                     else rf"{re.escape(source_sha)}-[A-Za-z0-9][A-Za-z0-9._-]{{0,127}}")
    if (workspace.parent not in (release_root, STAGING194_PAIRED_WORKSPACE_ROOT)
            or not re.fullmatch(expected_name, workspace.name)):
        raise HostFailure("staging194 CMS source workspace is not the versioned admitted release")
    if workspace.parent == STAGING194_PAIRED_WORKSPACE_ROOT:
        source_root = release_root / workspace.name
        _validate_paired_workspace(workspace, source_root, source_sha, workspace.name[len(source_sha) + 1:])
    if any(not (workspace / part).is_file() for part in ("cms/package.json", "web/package.json")):
        raise HostFailure("staging194 CMS source workspace is incomplete")
    _assert_staging194_source_env_effective(config)
    _staging194_cms_source_env(config)
    _assert_staging194_workspace_ready(config, workspace)


def _pre_fence_staging194_process(config: dict[str, Any]) -> None:
    _assert_staging194_source_env_effective(config)
    _assert_staging194_process_source_env(config, _staging194_cms_source_env(config))


def _assert_staging194_process_source_env(config: dict[str, Any], expected: dict[str, str]) -> None:
    pid = _service_pid(config["cmsUnit"])
    try:
        entries = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    except OSError as error:
        raise HostFailure("cannot read staging194 CMS process source environment") from error
    found = {}
    for entry in entries:
        for key in STAGING194_CMS_SOURCE_ENV_KEYS:
            prefix = key.encode("ascii") + b"="
            if entry.startswith(prefix):
                if key in found:
                    raise HostFailure("staging194 CMS process repeats a source environment key")
                found[key] = entry[len(prefix):].decode("utf-8", errors="strict")
    if found != expected:
        raise HostFailure("staging194 CMS process source environment differs from the effective file")


def _site_refresh_worker_pids(proc_root: Path = Path("/proc")) -> set[int]:
    """Find legacy refresh workers whose terminal state predates workerPid records."""
    try:
        entries = list(proc_root.iterdir())
    except OSError as error:
        raise HostFailure("cannot inspect processes for legacy site-refresh workers") from error
    result = set()
    for entry in entries:
        if not entry.name.isdecimal():
            continue
        try:
            command = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        if b"site-refresh-worker.js" in command or (b"executeRefresh()" in command and b"site-refresh" in command):
            result.add(int(entry.name))
    return result


def _verify_site_refresh_idle(config: dict[str, Any], *, recovery: bool = False) -> None:
    path = Path(config["siteRefreshState"])
    lock_path = Path(str(path) + ".lock")
    deadline = time.monotonic() + 3600
    ambiguous_attempts = 0

    def retry_ambiguous(message: str) -> None:
        # A lock can be created empty or rewritten during handoff, and a
        # worker can exit between a read and its PID probe. Never regard an
        # ambiguous observation as idle; re-read the entire state and lock.
        nonlocal ambiguous_attempts
        ambiguous_attempts += 1
        if ambiguous_attempts >= 3 or time.monotonic() >= deadline:
            raise HostFailure(message)
        time.sleep(1)

    while True:
        waiting = False
        try:
            info = path.lstat()
        except FileNotFoundError:
            record = None
        else:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise HostFailure("site-refresh state is not a regular unlinked file")
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise HostFailure("site-refresh state is unreadable; refusing to stop CMS") from error
            allowed_statuses = {"idle", "running", "succeeded", "failed", "verification-failed"}
            if recovery:
                allowed_statuses.add("interrupted")
            if not isinstance(record, dict) or record.get("status") not in allowed_statuses:
                raise HostFailure("site-refresh or Restore has unknown state; refusing to stop CMS")
            if record.get("status") == "running":
                pid = record.get("pid")
                if isinstance(pid, bool) or not isinstance(pid, int) or pid < 2:
                    raise HostFailure("active site-refresh/Restore has no trustworthy PID; refusing to stop CMS")
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    retry_ambiguous("site-refresh/Restore state is stale; inspect it instead of stopping CMS")
                    continue
                except PermissionError:
                    pass
                waiting = True
            elif record.get("status") == "interrupted":
                recorded_pids = [record.get(key) for key in ("pid", "workerPid") if record.get(key) is not None]
                for pid in recorded_pids:
                    if isinstance(pid, bool) or not isinstance(pid, int) or pid < 2:
                        raise HostFailure("interrupted site-refresh state has an invalid worker PID")
                    try:
                        os.kill(pid, 0)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        waiting = True
                    else:
                        waiting = True
                if not recorded_pids or record.get("phase"):
                    waiting = waiting or bool(_site_refresh_worker_pids())
            else:
                worker_pid = record.get("workerPid")
                if record.get("phase") and worker_pid is None:
                    waiting = bool(_site_refresh_worker_pids())
                if worker_pid is not None:
                    if isinstance(worker_pid, bool) or not isinstance(worker_pid, int) or worker_pid < 2:
                        raise HostFailure("terminal refresh state has an invalid worker PID")
                    try:
                        os.kill(worker_pid, 0)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        waiting = True
                    else:
                        waiting = True
        try:
            lock_info = lock_path.lstat()
        except FileNotFoundError:
            lock_info = None
        if lock_info is not None:
            if not stat.S_ISREG(lock_info.st_mode) or lock_info.st_nlink != 1:
                raise HostFailure("site-refresh lock is unsafe; refusing to stop CMS")
            try:
                lock_text = lock_path.read_text(encoding="ascii")
            except FileNotFoundError:
                retry_ambiguous("site-refresh lock changed while reading; refusing to stop CMS")
                continue
            except (OSError, UnicodeError) as error:
                raise HostFailure("site-refresh lock is unreadable; refusing to stop CMS") from error
            # Legacy writers use a PID-only file; newer workers append a
            # 32-character lowercase token. Do not treat a partial handoff as idle.
            legacy_lock = re.fullmatch(r"([0-9]+)\n?", lock_text)
            token_lock = re.fullmatch(r"([0-9]+)\n[a-f0-9]{32}\n", lock_text)
            lock_pid_text = legacy_lock.group(1) if legacy_lock else (
                token_lock.group(1) if token_lock else "")
            if not lock_pid_text or len(lock_pid_text) > 10 or not 2 <= int(lock_pid_text) <= 2147483647:
                retry_ambiguous("site-refresh lock PID is unknown; refusing to stop CMS")
                continue
            try:
                os.kill(int(lock_pid_text), 0)
            except ProcessLookupError:
                retry_ambiguous("site-refresh lock is stale; inspect it instead of stopping CMS")
                continue
            except PermissionError:
                pass
            waiting = True
        ambiguous_attempts = 0
        if not waiting:
            return
        if time.monotonic() >= deadline:
            raise HostFailure("site-refresh/Restore did not drain within 60 minutes; CMS remains running")
        time.sleep(1)


def _assert_site_refresh_idle(config: dict[str, Any], *, allow_interrupted: bool = False) -> None:
    """Read-only preflight: active, malformed, or interrupted operations refuse before fencing."""
    path = Path(config["siteRefreshState"])
    try:
        info = path.lstat()
    except FileNotFoundError:
        record = None
    else:
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise HostFailure("site-refresh state is not a regular unlinked file")
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("site-refresh state is unreadable; refusing before fencing") from error
        allowed_statuses = {"idle", "succeeded", "failed"}
        if allow_interrupted:
            allowed_statuses.add("interrupted")
        if not isinstance(record, dict) or record.get("status") not in allowed_statuses:
            raise HostFailure("site-refresh is active or unknown; resolve it before starting paired maintenance")
    lock_path = Path(str(path) + ".lock")
    if lock_path.exists() or lock_path.is_symlink():
        raise HostFailure("site-refresh/Restore lock exists; resolve it before starting paired maintenance")
    if record and record.get("phase") and record.get("workerPid") is None and _site_refresh_worker_pids():
        raise HostFailure("legacy terminal site-refresh worker is still active; resolve it before maintenance")
    if record and record.get("workerPid") is not None:
        worker_pid = record["workerPid"]
        if isinstance(worker_pid, bool) or not isinstance(worker_pid, int) or worker_pid < 2:
            raise HostFailure("terminal refresh state has an invalid worker PID")
        try:
            os.kill(worker_pid, 0)
        except ProcessLookupError:
            pass
        except PermissionError:
            raise HostFailure("terminal refresh worker is still active; resolve it before maintenance")
        else:
            raise HostFailure("terminal refresh worker is still active; resolve it before maintenance")
    if record and record.get("status") == "interrupted":
        owner_pid = record.get("pid")
        if isinstance(owner_pid, bool) or not isinstance(owner_pid, int) or owner_pid < 2:
            raise HostFailure("interrupted refresh state has an invalid owner PID")
        try:
            os.kill(owner_pid, 0)
        except ProcessLookupError:
            pass
        except PermissionError:
            raise HostFailure("interrupted refresh owner is still active; recovery refused")
        else:
            raise HostFailure("interrupted refresh owner is still active; recovery refused")
    site_root = Path(config["staticReleaseRoot"]).parent
    for name in (".publication-pending.json", ".publication-preparation.json"):
        evidence = site_root / name
        if evidence.exists() or evidence.is_symlink():
            raise HostFailure("SSH publication is unfinished; recover it before host publication")


def _production_static_projector(config: dict[str, Any], static: Path, tree_digest: str,
                                 cms_source_environment: dict) -> dict[str, str]:
    """Identify the producer of the selected static snapshot, including CMS refresh releases."""
    raw = _cohort_file(static / "release.json")
    release = json.loads(raw)
    source_sha, snapshot = release.get("commit"), release.get("snapshotId")
    if (not SHA_RE.fullmatch(str(source_sha)) or not re.fullmatch(r"snap:[a-f0-9]{64}", str(snapshot))
            or release.get("reusedCapture") is not None):
        raise HostFailure("selected production release has no exact unreused snapshot projector")
    if re.fullmatch(r"content-[0-9]+", static.name):
        refresh = json.loads(_cohort_file(Path(config["siteRefreshState"])))
        refresh_commit = refresh.get("commit")
        # Historical successful CMS refresh state did not record commit. In
        # that shape require its terminal phase and the exact installed source.
        if (refresh.get("status") != "succeeded" or refresh.get("switched") is not True
                or refresh.get("releaseId") != static.name
                or (refresh_commit is None and refresh.get("phase") != "done")
                or (refresh_commit is not None and refresh_commit != source_sha)
                or cms_source_environment.get("IKPK_INSTALLED_COMMIT") != source_sha):
            raise HostFailure("selected production CMS refresh projector disagrees with its terminal state or installed source")
    else:
        operation = release.get("operationId")
        if (not isinstance(operation, str) or static.name != f"{source_sha}-{operation}"
                or release.get("staticTreeSha256") != tree_digest):
            raise HostFailure("selected production release projector disagrees with its publication identity")
        paired_state = Path(config["stateDir"])
        pair_state = paired_state.parent / "initial-prod" if operation == INITIAL_PROD_OPERATION_ID else paired_state
        rows = [row for row in RehearsalState(pair_state).read_journal_for_cleanup()
                if row.get("operationId") == operation] if pair_state.is_dir() else []
        commits = [row for row in rows if row.get("record") == "committed"]
        bundles = [row for row in rows if row.get("record") == "new-bundle"]
        bundle = bundles[0].get("newPair") if len(bundles) == 1 else None
        paired = (len(commits) == 1 and isinstance(bundle, dict)
                  and commits[0].get("sourceSha") == bundles[0].get("sourceSha") == source_sha
                  and rows.index(bundles[0]) < rows.index(commits[0])
                  and bundle.get("sourceSha") == bundle.get("staticSha") == source_sha
                  and bundle.get("staticTreeSha256") == tree_digest and bundle.get("snapshotId") == snapshot)
        static_state = paired_state.parent / "production-static"
        static_rows = [row for row in RehearsalState(static_state).read_journal_for_cleanup()
                       if row.get("operationId") == operation] if not paired and static_state.is_dir() else []
        static_main = any(row.get("record") == "static-main-committed" and row.get("sourceSha") == source_sha
                          and row.get("staticTreeSha256") == tree_digest and row.get("snapshotId") == snapshot
                          for row in static_rows) and any(
            row.get("record") == "static-main-switch-intent" and row.get("candidateStaticPath") == str(static)
            for row in static_rows)
        if not (paired or static_main):
            raise HostFailure("selected production release projector lacks a matching terminal operation")
    return {"sourceSha": source_sha, "snapshotId": snapshot, "releaseMetadataSha256": sha256_file_bytes(raw)}


def _old_pair(config: dict[str, Any]) -> dict[str, Any]:
    cms = _current_target(Path(config["currentCms"]))
    static = _current_target(Path(config["currentStatic"]))
    database = Path(config["cmsDatabase"]).resolve(strict=True)
    media_uploads = next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                         if item["prefix"] == "/uploads/")
    db_proof = (_initial_prod_baseline_db_reference(config, database)
                if config.get("profile") == "initial-prod"
                else _database_process_proof(_service_pid(config["cmsUnit"]), database))
    history = _current_historical_manifest(config)
    result = {"historicalRegistryManifest": history, "cmsPath": str(cms), "staticPath": str(static), "databasePath": str(database),
            "cmsPayloadSha256": _cms_payload_sha256(cms, media_uploads),
            "databaseSha256": sha256_file(database), "staticTreeSha256": _tree_sha256(static),
            "configSha256": _config_sha256(config),
            "cmsDatabaseProof": db_proof}
    if config.get("profile", "staging194") == "staging194":
        result["cmsSourceEnvironment"] = _staging194_cms_source_env(config)
    elif config.get("profile") == "production-paired":
        result["cmsSourceEnvironment"] = _paired_cms_source_env(config)
        result["staticProjector"] = _production_static_projector(
            config, static, result["staticTreeSha256"], result["cmsSourceEnvironment"])
        result["mediaStateSha256"] = _media_state_sha256(_media_inventory(config))
    return result


def _effective_old_pair(state: RehearsalState, operation_id: str) -> dict[str, Any]:
    rows = state._operation_rows(operation_id)
    baseline = next((row["oldPair"] for row in reversed(rows)
                     if row.get("record") == "fenced-baseline" and isinstance(row.get("oldPair"), dict)), None)
    start = next((row for row in rows if row.get("record") == "start"), None)
    if baseline:
        return baseline
    if start and isinstance(start.get("oldPair"), dict):
        return start["oldPair"]
    raise HostFailure("operation has no journaled old CMS/site pair")


def _record_fenced_baseline(config: dict[str, Any], state: RehearsalState,
                            operation_id: str, source_sha: str, observed: dict[str, Any]) -> None:
    if config.get("profile") != "production-paired":
        return
    rows = state._operation_rows(operation_id)
    if any(row.get("record") == "fenced-baseline" for row in rows):
        return
    backup = Path(config["backupRoot"]) / operation_id / "manifest.json"
    if backup.exists():
        return
    cms = _current_target(Path(config["currentCms"]))
    static = _current_target(Path(config["currentStatic"]))
    if str(cms) != observed.get("cmsPath"):
        raise HostFailure("CMS code changed before backup; refusing to replace the journaled old pair")
    database = Path(config["cmsDatabase"]).resolve(strict=True)
    uploads = next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                   if item["prefix"] == "/uploads/")
    baseline = dict(observed)
    baseline.update({"cmsPath": str(cms), "staticPath": str(static), "databasePath": str(database),
                     "cmsPayloadSha256": _cms_payload_sha256(cms, uploads),
                     "databaseSha256": sha256_file(database), "staticTreeSha256": _tree_sha256(static)})
    baseline["mediaStateSha256"] = _media_state_sha256(_media_inventory(config))
    state._append({"version": 1, "record": "fenced-baseline", "operationId": operation_id,
                   "sourceSha": source_sha, "oldPair": baseline})


def _atomic_switch_pointer(pointer: Path, target: Path, *, owner: Optional[tuple[int, int]],
                           staging: Optional[Path] = None) -> None:
    temporary = (staging / f"{pointer.name}-{uuid.uuid4().hex}" if staging is not None
                 else pointer.with_name(f".{pointer.name}.new-{os.getpid()}-{uuid.uuid4().hex}"))
    temporary_identity = None
    try:
        temporary.symlink_to(target, target_is_directory=True)
        temporary_info = temporary.lstat()
        temporary_identity = (temporary_info.st_dev, temporary_info.st_ino)
        if owner is not None:
            # WEB_ROOT has the sticky bit. Chown in the root-private staging
            # directory so the CMS user cannot substitute the link before rename.
            os.chown(temporary, *owner, follow_symlinks=False)
            current_info = temporary.lstat()
            if ((current_info.st_dev, current_info.st_ino) != temporary_identity
                    or not stat.S_ISLNK(current_info.st_mode)
                    or (current_info.st_uid, current_info.st_gid) != owner):
                raise HostFailure("release pointer staging link changed before activation")
            stage_fd = os.open(temporary.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                os.fsync(stage_fd)
            finally:
                os.close(stage_fd)
        os.replace(temporary, pointer)
        temporary_identity = None
        fd = os.open(pointer.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        if staging is not None:
            stage_fd = os.open(staging, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                os.fsync(stage_fd)
            finally:
                os.close(stage_fd)
    finally:
        # Never unlink a replacement entry if symlink creation collided or the
        # staging name changed. A crash-left entry stays private and inert.
        if temporary_identity is not None:
            try:
                current_info = temporary.lstat()
                if ((current_info.st_dev, current_info.st_ino) == temporary_identity
                        and stat.S_ISLNK(current_info.st_mode)):
                    temporary.unlink()
            except FileNotFoundError:
                pass


def _switch_pointer(pointer: Path, target: Path, allowed_root: Path,
                    owner: Optional[tuple[int, int]] = None) -> None:
    target = target.resolve(strict=True)
    allowed_root = allowed_root.resolve(strict=True)
    if target == allowed_root or allowed_root not in target.parents:
        raise HostFailure(f"release target escapes configured root: {target}")
    if owner is not None:
        uid, gid = owner
        if type(uid) is not int or type(gid) is not int or uid < 0 or gid < 0:
            raise HostFailure("release pointer owner is invalid")
        staging = Path(tempfile.mkdtemp(prefix=".ikpk-pointer-stage-", dir=pointer.parent))
        try:
            staging_info = staging.lstat()
            staging_mode = stat.S_IMODE(staging_info.st_mode)
            special_mode = staging_mode & 0o7000
            if (not stat.S_ISDIR(staging_info.st_mode) or staging_info.st_uid != os.geteuid()
                    or staging_info.st_dev != pointer.parent.stat().st_dev
                    or staging_mode & 0o777 != 0o700
                    or special_mode not in (0, stat.S_ISGID)):
                raise HostFailure("release pointer staging directory is not private and same-filesystem")
            _atomic_switch_pointer(pointer, target, owner=owner, staging=staging)
        finally:
            # Remove only an empty directory. If its temporary link was replaced,
            # leave that inode in an inaccessible, inert directory for inspection.
            try:
                staging.rmdir()
            except OSError as error:
                if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                    raise
    else:
        _atomic_switch_pointer(pointer, target, owner=None)


def _switch_static_pointer(config: dict[str, Any], pointer: Path, target: Path,
                           allowed_root: Path) -> None:
    user = pwd.getpwnam(config["cmsUser"])
    private = allowed_root.parent / ".payment-terms"
    _retain_payment_terms(target, private / target.name, private, target.name)
    with _publication_remote().payment_switch(private):
        _switch_pointer(pointer, target, allowed_root, owner=(user.pw_uid, user.pw_gid))


def _copy_atomic(source: Path, destination: Path) -> None:
    if destination.is_symlink():
        raise HostFailure("database destination must not be a symlink")
    if source.is_symlink() or not source.is_file():
        raise HostFailure("database source must be a regular file")
    info = destination.stat()
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(destination) + suffix)
        if sidecar.is_symlink():
            raise HostFailure(f"database sidecar must not be a symlink: {sidecar}")
        if sidecar.exists():
            sidecar.unlink()
    temporary = destination.with_name(f".{destination.name}.new-{os.getpid()}")
    with source.open("rb") as input_file, temporary.open("xb") as output_file:
        shutil.copyfileobj(input_file, output_file, 1024 * 1024)
        output_file.flush()
        os.fsync(output_file.fileno())
    os.chmod(temporary, stat.S_IMODE(info.st_mode))
    os.chown(temporary, info.st_uid, info.st_gid)
    os.replace(temporary, destination)
    fd = os.open(destination.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _candidate_root(config: dict[str, Any], source_sha: str, operation_id: str) -> Path:
    RehearsalState._validate_identity(operation_id, source_sha)
    root = Path(config["releaseRoot"]).resolve(strict=True)
    return root / f"{source_sha}-{operation_id}"


def _extract_source_archive(config: dict[str, Any], source_sha: str, operation_id: str,
                            payload: bytes, expected_sha256: str,
                            provenance: dict[str, Any], expected_ref: Optional[str] = None) -> Path:
    if sha256_file_bytes(payload) != expected_sha256:
        raise HostFailure("source archive digest does not match the admitted manifest")
    admitted_ref = expected_ref or config["allowedSourceRef"]
    if provenance.get("sourceSha") != source_sha or provenance.get("ref") != admitted_ref:
        raise HostFailure("source archive provenance does not match the operation")
    expected_branch = admitted_ref.removeprefix("refs/heads/")
    if (provenance.get("workflow") != "Tests" or provenance.get("workflowName") != "Tests"
            or provenance.get("headBranch") != expected_branch or provenance.get("event") != "push"):
        raise HostFailure("source archive lacks canonical Tests push provenance for the selected fixed profile")
    if (not isinstance(provenance.get("runId"), int) or not isinstance(provenance.get("attempt"), int)
            or provenance.get("repository") != "pgorbachev/ikpk"
            or not provenance.get("runUrl", "").startswith("https://github.com/")):
        raise HostFailure("source archive provenance lacks exact CI run identity")
    root = Path(config["releaseRoot"]).resolve(strict=True)
    destination = _candidate_root(config, source_sha, operation_id)
    if destination.exists():
        marker = destination / ".ikpk-rehearsal-ci.json"
        try:
            existing = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("existing candidate is not bound to admitted CI metadata") from error
        if existing != provenance:
            raise HostFailure("existing candidate provenance differs from this operation")
        return destination
    temporary = root / f".{source_sha}-{operation_id}.new-{os.getpid()}"
    temporary.mkdir(mode=0o700)
    try:
        with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
            seen = set()
            for member in archive.getmembers():
                relative = Path(member.name)
                if relative.is_absolute() or not member.name or any(part in (".", "..") for part in relative.parts):
                    raise HostFailure("source archive contains an unsafe path")
                target = temporary / relative
                if target == temporary or temporary not in target.parents:
                    raise HostFailure("source archive member escapes candidate root")
                normalized = relative.as_posix()
                if normalized in seen:
                    raise HostFailure("source archive contains duplicate members")
                seen.add(normalized)
                if normalized == ".ikpk-rehearsal-ci.json":
                    source = archive.extractfile(member)
                    if source is None or json.loads(source.read().decode("utf-8")) != provenance:
                        raise HostFailure("embedded source CI provenance differs from operator admission")
                    durable_json(target, provenance)
                    continue
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True, mode=0o755)
                elif member.isfile():
                    target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                    source = archive.extractfile(member)
                    if source is None:
                        raise HostFailure(f"cannot read source archive member: {member.name}")
                    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                                 0o755 if member.mode & 0o111 else 0o644)
                    with os.fdopen(fd, "wb") as output:
                        shutil.copyfileobj(source, output)
                        output.flush()
                        os.fsync(output.fileno())
                else:
                    raise HostFailure(f"source archive contains unsupported member: {member.name}")
        if ".ikpk-rehearsal-ci.json" not in seen:
            raise HostFailure("source archive lacks embedded CI provenance")
        user = pwd.getpwnam(config["cmsUser"])
        for path in [temporary, *temporary.rglob("*")]:
            os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
        os.replace(temporary, destination)
        fd = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return destination
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise


def _validate_paired_workspace(workspace: Path, source_root: Path,
                               source_sha: str, operation_id: str) -> None:
    if workspace.resolve(strict=True) != workspace or not workspace.is_dir():
        raise HostFailure("paired site workspace is not a canonical directory")
    if not _workspace_identity(workspace, {"sourceSha": source_sha, "operationId": operation_id}):
        raise HostFailure("existing paired site workspace identity differs from this operation")
    try:
        for part in ("web/node_modules", "cms/node_modules"):
            dependency = workspace / part
            expected = (source_root / part).resolve(strict=True)
            if (not dependency.is_symlink() or not expected.is_dir()
                    or dependency.resolve(strict=True) != expected):
                raise HostFailure("paired site workspace dependency identity differs")
    except (OSError, ValueError) as error:
        raise HostFailure("paired site workspace identity or dependencies are unavailable") from error


def _prepare_paired_site_workspace(config: dict[str, Any], source_root: Path,
                                  source_sha: str, operation_id: str) -> Path:
    """Copy the admitted build tree beneath the existing CMS-writable workspace root."""
    workspace_root = Path(config.get("siteBuildWorkspaceRoot", ""))
    profile = config.get("profile", "staging194")
    expected_root = {"production-paired": PRODUCTION_PAIRED_WORKSPACE_ROOT,
                     "staging194": STAGING194_PAIRED_WORKSPACE_ROOT}.get(profile)
    if workspace_root != expected_root:
        raise HostFailure("paired site workspace root is not fixed for this profile")
    if not SHA_RE.fullmatch(source_sha) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", operation_id):
        raise HostFailure("paired site workspace source or operation identity is invalid")
    source_root = source_root.resolve(strict=True)
    web_dependencies = source_root / "web/node_modules"
    cms_dependencies = source_root / "cms/node_modules"
    if (not web_dependencies.is_dir() or web_dependencies.is_symlink()
            or not cms_dependencies.is_symlink() or not cms_dependencies.resolve(strict=True).is_dir()):
        raise HostFailure("paired source dependencies are not prepared for the CMS site-refresh workspace")
    workspace_root.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    parent = workspace_root.parent.lstat()
    if (workspace_root.parent.resolve(strict=True) != workspace_root.parent
            or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o022):
        raise HostFailure("paired site workspace parent is not controlled by the host helper")
    workspace_root.mkdir(mode=0o750, exist_ok=True)
    root_info = workspace_root.lstat()
    if not stat.S_ISDIR(root_info.st_mode) or workspace_root.resolve(strict=True) != workspace_root:
        raise HostFailure("paired site workspace root is not a canonical directory")
    user = pwd.getpwnam(config["cmsUser"])
    os.chown(workspace_root, user.pw_uid, user.pw_gid)
    os.chmod(workspace_root, 0o750)
    destination = workspace_root / f"{source_sha}-{operation_id}"
    if os.path.lexists(destination):
        _validate_paired_workspace(destination, source_root, source_sha, operation_id)
        return destination
    temporary = workspace_root / f".{source_sha}-{operation_id}.new-{os.getpid()}"
    if os.path.lexists(temporary):
        raise HostFailure("paired site workspace staging path is occupied")
    ignored = shutil.ignore_patterns("node_modules", ".staging193-rehearsal")
    try:
        shutil.copytree(source_root, temporary, ignore=ignored, symlinks=False)
        (temporary / "web/node_modules").symlink_to(web_dependencies, target_is_directory=True)
        (temporary / "cms/node_modules").symlink_to(cms_dependencies.resolve(strict=True), target_is_directory=True)
        durable_json(temporary / ".ikpk-workspace-identity.json",
                     {"sourceSha": source_sha, "operationId": operation_id})
        for path in [temporary, *temporary.rglob("*")]:
            os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
        os.replace(temporary, destination)
        fd = os.open(workspace_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return destination
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise


def sha256_file_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _run_as_cms(config: dict[str, Any], cwd: Path, argv: list[str], timeout: int = 1800,
                environment: Optional[dict[str, str]] = None,
                read_only_path: Optional[Path | list[Path]] = None) -> str:
    user = pwd.getpwnam(config["cmsUser"])
    runtime_max = max(1, timeout - 30)
    command = ["/usr/bin/systemd-run", "--wait", "--collect", "--pipe", f"--uid={user.pw_name}",
               f"--working-directory={cwd}", f"--property=RuntimeMaxSec={runtime_max}s",
               "--property=TimeoutStopSec=15s"]
    if read_only_path is not None:
        read_only_paths = read_only_path if isinstance(read_only_path, list) else [read_only_path]
        resolved_paths = []
        for read_only in map(Path, read_only_paths):
            if not read_only.is_absolute() or read_only.is_symlink() or not (read_only.is_dir() or read_only.is_file()):
                raise HostFailure("transient read-only path must be a real absolute file or directory")
            resolved = read_only.resolve(strict=True)
            if resolved != read_only:
                raise HostFailure("transient read-only path must be canonical")
            resolved_paths.append(str(resolved))
        command.append(f"--property=ReadOnlyPaths={' '.join(resolved_paths)}")
    child_environment = dict(environment or {})
    if _uses_staging194_temp(config):
        child_environment.setdefault("TMPDIR", str(_validate_staging194_temporary_root(config)))
    for key, value in child_environment.items():
        if not re.fullmatch(r"[A-Z0-9_]+", key) or "\x00" in value:
            raise HostFailure("invalid unprivileged command environment")
        command.extend(["--setenv", f"{key}={value}"])
    result = run(command + argv, timeout=timeout)
    return result.stdout


ROOT_SEALED_DEPENDENCIES_VERSION = 3
SEALED_DEPENDENCY_MARKER = '.ikpk-install-provenance-v3.json'


def _protected_dependency_path(path: Path, *, directory: bool, trusted_uid: int = 0) -> None:
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise HostFailure('sealed dependency path must be canonical')
    info = path.lstat()
    if ((directory and not stat.S_ISDIR(info.st_mode))
            or (not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1))
            or info.st_uid != trusted_uid or info.st_mode & 0o022):
        raise HostFailure('sealed dependency path has unsafe owner, type or permissions')
    for parent in path.parents:
        owner = parent.lstat()
        if not stat.S_ISDIR(owner.st_mode) or owner.st_uid not in (0, trusted_uid) or owner.st_mode & 0o022:
            raise HostFailure('sealed dependency ancestor is writable or untrusted')


def _copy_sealed_dependency_tree(source: Path, destination: Path) -> str:
    """Copy untrusted install output into new root-private inodes, fd-relative.

    chmod/chown in place leaves old writable descriptors valid. Path-based root
    traversal also lets a racing CMS-owned directory redirect reads elsewhere.
    Both are avoided by new inodes and O_NOFOLLOW directory descriptors.
    Callers retain the root-controlled private install parent after draining the
    dedicated installer UID. A metadata census proves every regular-file hard
    link name is inside this tree before any contents are read; metadata and link
    counts are checked again during copying and in a final census. Internal
    aliases are copied into separate destination inodes, never linked in place.
    """
    entries = []
    directory_flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    def identity(info):
        return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
                info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def census(root_fd: int) -> dict[str, tuple]:
        inventory = {}
        file_links = {}
        def scan(directory_fd: int, prefix: str) -> None:
            before = os.fstat(directory_fd)
            inventory[prefix] = identity(before)
            for name in sorted(os.listdir(directory_fd)):
                relative = f'{prefix}/{name}' if prefix else name
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                snapshot = identity(info)
                if stat.S_ISDIR(info.st_mode):
                    child_fd = os.open(name, directory_flags, dir_fd=directory_fd)
                    try:
                        if identity(os.fstat(child_fd)) != snapshot:
                            raise HostFailure('dependency source changed during hard link census')
                        scan(child_fd, relative)
                    finally:
                        os.close(child_fd)
                elif stat.S_ISREG(info.st_mode):
                    inventory[relative] = snapshot
                    key = (info.st_dev, info.st_ino)
                    previous, names = file_links.setdefault(key, (snapshot, []))
                    if previous != snapshot:
                        raise HostFailure('dependency source changed during hard link census')
                    names.append(relative)
                elif stat.S_ISLNK(info.st_mode):
                    inventory[relative] = snapshot
                else:
                    raise HostFailure('dependency tree contains a special file')
            if identity(os.fstat(directory_fd)) != identity(before):
                raise HostFailure('dependency directory changed during hard link census')
        scan(root_fd, '')
        for snapshot, names in file_links.values():
            if snapshot[5] != len(names):
                raise HostFailure('dependency source contains a hard link outside the private tree')
        return inventory

    def visit(source_fd: int, dst: Path, prefix: str) -> None:
        if identity(os.fstat(source_fd)) != inventory.get(prefix):
            raise HostFailure('dependency directory changed after hard link census')
        dst.mkdir(mode=0o700)
        entries.append({'path': prefix, 'type': 'directory'})
        for name in sorted(os.listdir(source_fd)):
            info = os.stat(name, dir_fd=source_fd, follow_symlinks=False)
            target, relative = dst / name, f'{prefix}/{name}' if prefix else name
            if identity(info) != inventory.get(relative):
                raise HostFailure('dependency source changed after hard link census')
            if stat.S_ISLNK(info.st_mode):
                link = os.readlink(name, dir_fd=source_fd)
                if Path(link).is_absolute():
                    raise HostFailure('installed dependency symlink must be relative')
                target.symlink_to(link)
                entries.append({'path': relative, 'type': 'symlink', 'target': link})
                continue
            flags = directory_flags if stat.S_ISDIR(info.st_mode) else os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise HostFailure('dependency tree contains a special file')
            fd = os.open(name, flags, dir_fd=source_fd)
            try:
                before = os.fstat(fd)
                if (before.st_dev, before.st_ino, before.st_mode) != (info.st_dev, info.st_ino, info.st_mode):
                    raise HostFailure('dependency source changed before sealing')
                if stat.S_ISDIR(before.st_mode):
                    visit(fd, target, relative)
                    continue
                if identity(before) != inventory[relative]:
                    raise HostFailure('dependency source changed before sealing')
                digest = hashlib.sha256()
                with os.fdopen(fd, 'rb', closefd=False) as reader, target.open('xb') as writer:
                    for block in iter(lambda: reader.read(1024 * 1024), b''):
                        digest.update(block); writer.write(block)
                    os.fchmod(writer.fileno(), 0o555 if info.st_mode & 0o111 else 0o444)
                    writer.flush(); os.fsync(writer.fileno())
                after = os.fstat(fd)
                if identity(before) != identity(after):
                    raise HostFailure('dependency source changed while sealing')
                entries.append({'path': relative, 'type': 'file', 'sha256': digest.hexdigest(),
                                'executable': bool(info.st_mode & 0o111)})
            finally:
                os.close(fd)
        if identity(os.fstat(source_fd)) != inventory[prefix]:
            raise HostFailure('dependency directory changed while sealing')
        os.chmod(dst, 0o555)
        target_fd = os.open(dst, directory_flags)
        try:
            os.fsync(target_fd)
        finally:
            os.close(target_fd)
    source_fd = os.open(source, directory_flags)
    try:
        inventory = census(source_fd)
        visit(source_fd, destination, '')
        if census(source_fd) != inventory:
            raise HostFailure('dependency source changed while sealing')
    finally:
        os.close(source_fd)
    # Validate the immutable copy, not racing targets in the CMS-owned source.
    for path in destination.rglob('*'):
        if path.is_symlink() and not path.resolve(strict=True).is_relative_to(destination):
            raise HostFailure('installed dependency symlink escapes its generation')
    return sha256_file_bytes(json.dumps(entries, sort_keys=True, separators=(',', ':')).encode())


def _sealed_dependency_provenance(generation: Path, expected: dict[str, str], *, trusted_uid: int = 0) -> dict[str, Any]:
    dependencies = generation / 'node_modules'
    marker = generation / SEALED_DEPENDENCY_MARKER
    for path, directory in ((generation, True), (dependencies, True), (marker, False)):
        _protected_dependency_path(path, directory=directory, trusted_uid=trusted_uid)
    proof = json.loads(marker.read_bytes())
    info = dependencies.lstat()
    if (proof.get('schemaVersion') != 3 or proof.get('generation') != str(generation)
            or proof.get('dependencyRoot') != str(dependencies)
            or proof.get('dependencyDevice') != info.st_dev or proof.get('dependencyInode') != info.st_ino
            or proof.get('packageLockSha256') != expected['lockSha256']
            or proof.get('packageJsonSha256') != expected['packageJsonSha256']
            or proof.get('nodeAbi') != expected['nodeAbi'] or proof.get('nodeVersion') != expected['nodeVersion']
            or proof.get('installCommand') != 'npm ci --no-audit --no-fund' or proof.get('exitCode') != 0
            or proof.get('installerUser') != 'ikpk-deps' or proof.get('installIsolation') != 'dedicated-uid-cgroup-drained-v1'
            or any(proof.get(key) != expected.get(key) for key in
                   ('installerUid', 'installerGid', 'nodeBinary', 'nodeBinarySha256', 'npmCli', 'npmCliSha256'))
            or not SHA256_RE.fullmatch(str(proof.get('dependencyTreeSha256', '')))):
        raise HostFailure('sealed dependency provenance differs from its generation')
    return proof


def _seal_cms_dependency_generation(temporary: Path, generation: Path, expected: dict[str, str],
                                    strapi_version: str, npm_version: str) -> Path:
    """Called only after the host observed its own npm-ci subprocess succeed."""
    from datetime import datetime, timezone
    _protected_dependency_path(generation.parent, directory=True)
    sealed = Path(tempfile.mkdtemp(prefix=f'.{generation.name}.sealed-', dir=generation.parent))
    try:
        for name in ('package.json', 'package-lock.json'):
            source = temporary / name
            if source.is_symlink() or not source.is_file():
                raise HostFailure('installed package metadata is unsafe')
            with (sealed / name).open('xb') as target:
                target.write(_cohort_file(source)); os.fchmod(target.fileno(), 0o444)
                target.flush(); os.fsync(target.fileno())
        if (sha256_file(sealed / 'package-lock.json') != expected['lockSha256']
                or sha256_file(sealed / 'package.json') != expected['packageJsonSha256']):
            raise HostFailure('npm ci changed the admitted package lock')
        tree_sha = _copy_sealed_dependency_tree(temporary / 'node_modules', sealed / 'node_modules')
        info = (sealed / 'node_modules').lstat()
        proof = {'schemaVersion': 3, 'generation': str(generation), 'dependencyRoot': str(generation / 'node_modules'),
                 'dependencyDevice': info.st_dev, 'dependencyInode': info.st_ino,
                 'dependencyTreeSha256': tree_sha, 'packageLockSha256': expected['lockSha256'],
                 'packageJsonSha256': expected['packageJsonSha256'],
                 'nodeVersion': expected['nodeVersion'], 'nodeAbi': expected['nodeAbi'],
                 'strapiVersion': strapi_version, 'npmVersion': npm_version,
                 'installCommand': 'npm ci --no-audit --no-fund', 'exitCode': 0,
                 'completionObservedAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')}
        proof.update({key: expected[key] for key in
                      ('installerUid', 'installerGid', 'nodeBinary', 'nodeBinarySha256', 'npmCli', 'npmCliSha256')})
        proof.update(installerUser='ikpk-deps', installIsolation='dedicated-uid-cgroup-drained-v1')
        for name, data in (('.complete', expected), (SEALED_DEPENDENCY_MARKER, proof)):
            _registry_write(sealed / name, (json.dumps(data, sort_keys=True, separators=(',', ':')) + '\n').encode())
        os.chmod(sealed, 0o555)
        if os.path.lexists(generation):
            raise HostFailure('sealed generation appeared before publication')
        os.rename(sealed, generation)
        fd = os.open(generation.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return generation / 'node_modules'
    except Exception:
        if sealed.exists():
            for path in sealed.rglob('*'):
                if path.is_dir() and not path.is_symlink(): os.chmod(path, 0o700)
            os.chmod(sealed, 0o700)
            shutil.rmtree(sealed)
        raise


def _dependency_installer_account(config: dict[str, Any]):
    import grp
    try:
        cms = pwd.getpwnam(config['cmsUser'])
        installer = pwd.getpwnam('ikpk-deps')
        group = grp.getgrgid(installer.pw_gid)
    except KeyError as error:
        raise HostFailure('dedicated ikpk-deps system user/group must be provisioned before sealed installation') from error
    if (installer.pw_uid <= 0 or installer.pw_gid <= 0 or installer.pw_uid == cms.pw_uid or installer.pw_gid == cms.pw_gid
            or installer.pw_gid in os.getgrouplist(cms.pw_name, cms.pw_gid)
            or set(os.getgrouplist(installer.pw_name, installer.pw_gid)) != {installer.pw_gid}
            or installer.pw_shell not in ('/usr/sbin/nologin', '/sbin/nologin', '/bin/false')
            or any(name != installer.pw_name for name in group.gr_mem)
            or any(user.pw_name != installer.pw_name and
                   (user.pw_uid == installer.pw_uid or user.pw_gid == installer.pw_gid) for user in pwd.getpwall())):
        raise HostFailure('dependency installer must have a dedicated non-login UID/GID inaccessible to CMS')
    return installer


def _dependency_install_runtime(config: dict[str, Any]) -> dict[str, str]:
    node_alias = Path(config.get('nodeBinary', '/usr/bin/node'))
    npm_alias = Path('/usr/bin/npm')
    try:
        for alias in (node_alias, npm_alias):
            _protected_dependency_path(alias.parent.resolve(strict=True), directory=True)
            if alias.lstat().st_uid != 0:
                raise HostFailure('dependency runtime entrypoint is not root controlled')
        node, npm = node_alias.resolve(strict=True), npm_alias.resolve(strict=True)
        for path in (node, npm):
            _protected_dependency_path(path, directory=False)
        if not node.stat().st_mode & 0o111 or npm.name != 'npm-cli.js':
            raise HostFailure('root-controlled Node and npm-cli.js entrypoints are required')
    except OSError as error:
        raise HostFailure('root-controlled dependency runtime is unavailable') from error
    return {'nodeBinary': str(node), 'nodeBinarySha256': sha256_file(node),
            'npmCli': str(npm), 'npmCliSha256': sha256_file(npm)}


def _assert_dependency_installer_idle(uid: int, proc_root: Path = Path('/proc')) -> None:
    if not (proc_root / 'self/status').is_file():
        raise HostFailure('Linux process inspection is required for dependency installer isolation')
    for entry in proc_root.iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            lines = (entry / 'status').read_text(encoding='utf-8').splitlines()
        except FileNotFoundError:
            continue
        except OSError as error:
            raise HostFailure('cannot prove dependency installer process exit') from error
        values = next((line.split()[1:] for line in lines if line.startswith('Uid:')), None)
        if values is None or len(values) != 4 or any(not value.isdecimal() for value in values):
            raise HostFailure('cannot parse process UID during dependency installer verification')
        if uid in map(int, values):
            raise HostFailure('dependency installer still has a live process; refusing seal')


def _run_private_dependency_install(work: Path, installer: Any, runtime: dict[str, str], args: list[str]) -> str:
    _assert_dependency_installer_idle(installer.pw_uid)
    runtime_dir = work.parent / 'runtime'
    runtime_dir.mkdir(mode=0o755, exist_ok=True)
    os.chmod(runtime_dir, 0o755)
    npm_configs = [runtime_dir / 'npm-user-empty', runtime_dir / 'npm-global-empty']
    for config_path in npm_configs:
        if not os.path.lexists(config_path):
            with config_path.open('xb') as stream:
                os.fchmod(stream.fileno(), 0o444); stream.flush(); os.fsync(stream.fileno())
        elif config_path.is_symlink() or not config_path.is_file() or config_path.read_bytes():
            raise HostFailure('private npm configuration is not an empty regular file')
    node_alias = runtime_dir / 'node'
    if not os.path.lexists(node_alias):
        node_alias.symlink_to(runtime['nodeBinary'])
    elif not node_alias.is_symlink() or str(node_alias.resolve(strict=True)) != runtime['nodeBinary']:
        raise HostFailure('private installer Node alias changed')
    unit = f'ikpk-deps-install-{uuid.uuid4().hex}.service'
    command = ['/usr/bin/systemd-run', '--wait', '--collect', '--pipe', f'--unit={unit}',
               f'--uid={installer.pw_uid}', f'--gid={installer.pw_gid}', f'--working-directory={work}']
    properties = ['Type=exec', 'Restart=no', 'RuntimeMaxSec=1770s', 'TimeoutStopSec=15s', 'KillMode=control-group',
                  'SendSIGKILL=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict',
                  'ProtectHome=yes', 'ProtectControlGroups=yes', 'RestrictNamespaces=yes', 'PrivateTmp=yes',
                  'PrivateDevices=yes', 'RestrictSUIDSGID=yes', 'UMask=0077',
                  'InaccessiblePaths=-/etc/ikpk -/etc/ikpk-cms', f'ReadWritePaths={work}']
    command += [f'--property={value}' for value in properties]
    command += ['/usr/bin/env', '-i', f'PATH={runtime_dir}:/usr/bin:/bin', f'HOME={work}',
                f'TMPDIR={work}', f'NPM_CONFIG_USERCONFIG={npm_configs[0]}', f'NPM_CONFIG_GLOBALCONFIG={npm_configs[1]}',
                'NODE_DISABLE_COMPILE_CACHE=1',
                f'NPM_CONFIG_CACHE={work}/.npm-cache', runtime['nodeBinary'], runtime['npmCli'], *args]
    try:
        result = run(command, timeout=1800)
    finally:
        # A collected unit may already be gone. Regardless of stop's status,
        # no proof is issued unless all processes of the dedicated UID are gone.
        run(['/usr/bin/systemctl', 'stop', unit], timeout=30, check=False)
        _assert_dependency_installer_idle(installer.pw_uid)
    return result.stdout


def _prepare_private_cms_dependencies(config: dict[str, Any], source_root: Path,
                                      generation: Path, expected: dict[str, Any], package_inputs: dict[str, bytes]) -> Path:
    installer = _dependency_installer_account(config)
    runtime = _dependency_install_runtime(config)
    if (any(expected.get(key) != value for key, value in runtime.items())
            or expected.get('installerUid') != installer.pw_uid or expected.get('installerGid') != installer.pw_gid):
        raise HostFailure('dependency installer or runtime changed after generation admission')
    _protected_dependency_path(generation.parent, directory=True)
    outer = Path(tempfile.mkdtemp(prefix=f'.{generation.name}.install-', dir=generation.parent))
    try:
        # Installer cannot chmod this parent to expose its output to CMS.
        os.chown(outer, 0, installer.pw_gid); os.chmod(outer, 0o710)
        work = outer / 'work'; work.mkdir(mode=0o700)
        os.chown(work, installer.pw_uid, installer.pw_gid)
        for name in ('package.json', 'package-lock.json'):
            target = work / name
            target.write_bytes(package_inputs[name])
            os.chmod(target, 0o600); os.chown(target, installer.pw_uid, installer.pw_gid)
        npm_version = _run_private_dependency_install(work, installer, runtime, ['--version']).strip()
        if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?', npm_version):
            raise HostFailure('isolated npm CLI returned an invalid version')
        _run_private_dependency_install(work, installer, runtime, ['ci', '--no-audit', '--no-fund'])
        for name in ('package.json', 'package-lock.json'):
            if sha256_file(work / name) != sha256_file_bytes(package_inputs[name]):
                raise HostFailure('npm install changed admitted package metadata')
        lock = json.loads((work / 'package-lock.json').read_bytes())
        strapi_version = lock.get('packages', {}).get('node_modules/@strapi/strapi', {}).get('version')
        if not isinstance(strapi_version, str):
            raise HostFailure('admitted lockfile lacks the installed Strapi version')
        _seal_cms_dependency_generation(work, generation, expected, strapi_version, npm_version)
        return _validate_cms_build_generation(config, generation, expected)
    finally:
        shutil.rmtree(outer)


def _cms_build_generation(config: dict[str, Any], source_root: Path, *,
                          admitted_inputs: Optional[dict[str, bytes]] = None) -> tuple[Path, dict[str, str]]:
    source_cms = source_root / "cms"
    lockfile = source_cms / "package-lock.json"
    if lockfile.is_symlink() or not lockfile.is_file():
        raise HostFailure("CMS source package-lock is unavailable for dependency admission")
    lock_hash = sha256_file(lockfile)
    # Capability is authenticated archive content, never a CMS-writable checkout claim.
    runner_bytes = (admitted_inputs or {}).get('scripts/run-data-migrations.mjs', b'')
    supports_seal = b'ROOT_SEALED_DEPENDENCIES_VERSION = 3' in runner_bytes
    profile = 'full-build-sealed-v3' if supports_seal else 'full-build'
    installer = _dependency_installer_account(config) if supports_seal else None
    install_runtime = _dependency_install_runtime(config) if supports_seal else {}
    node = install_runtime.get('nodeBinary', config.get('nodeBinary', '/usr/bin/node'))
    node_version = run([node, "--version"]).stdout.strip()
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", node_version):
        raise HostFailure("host Node version is unavailable for CMS dependency admission")
    runtime = json.loads(run([node, "-p", "JSON.stringify({abi:process.versions.modules,platform:process.platform,arch:process.arch})"]).stdout)
    key = f"{lock_hash}-{profile}-node{node_version[1:]}-{runtime['platform']}-{runtime['arch']}-abi{runtime['abi']}"
    if supports_seal:
        package_hash = sha256_file_bytes(_cohort_file(source_cms / 'package.json'))
        key += f"-node{install_runtime['nodeBinarySha256'][:16]}-npm{install_runtime['npmCliSha256'][:16]}-pkg{package_hash[:16]}"
    root = Path(config["releaseRoot"]).resolve(strict=True).parent / "deps"
    if root.is_symlink():
        raise HostFailure("shared CMS dependency root must not be a symlink")
    root.mkdir(mode=0o755, exist_ok=True)
    if supports_seal:
        _protected_dependency_path(root, directory=True)
        os.chmod(root, 0o755)
    generation = root / key
    metadata = {"version": 1, "lockSha256": lock_hash, "profile": profile,
                "nodeVersion": node_version, "nodeAbi": runtime["abi"],
                "platform": runtime["platform"], "architecture": runtime["arch"]}
    if supports_seal:
        metadata.update(install_runtime)
        metadata['packageJsonSha256'] = package_hash
        metadata.update(installerUid=installer.pw_uid, installerGid=installer.pw_gid)
    return generation, metadata


def _validate_cms_build_generation(config: dict[str, Any], generation: Path,
                                   expected: dict[str, str]) -> Path:
    if generation.is_symlink() or not generation.is_dir():
        raise HostFailure("CMS build dependency generation is missing or unsafe")
    complete = generation / ".complete"
    if complete.is_symlink() or not complete.is_file():
        raise HostFailure("CMS build dependency generation is incomplete")
    try:
        metadata = json.loads(complete.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("CMS build dependency generation metadata is unreadable") from error
    if metadata != expected:
        raise HostFailure("CMS build dependency generation does not match its lock hash and profile")
    generation_lock = generation / "package-lock.json"
    if generation_lock.is_symlink() or not generation_lock.is_file() or sha256_file(generation_lock) != expected["lockSha256"]:
        raise HostFailure("CMS build dependency generation lockfile differs from its identity")
    dependencies = generation / "node_modules"
    if dependencies.is_symlink() or not dependencies.is_dir():
        raise HostFailure("CMS build dependency generation has no real node_modules directory")
    sealed = expected.get('profile') == 'full-build-sealed-v3'
    if sealed:
        proof = _sealed_dependency_provenance(generation, expected)
        _protected_dependency_path(complete, directory=False)
        _protected_dependency_path(generation_lock, directory=False)
        _protected_dependency_path(generation / 'package.json', directory=False)
        if sha256_file(generation / 'package.json') != expected['packageJsonSha256']:
            raise HostFailure('sealed generation package.json differs from admitted install inputs')
    else:
        user = pwd.getpwnam(config["cmsUser"])
        for directory in (generation, dependencies):
            info = directory.stat()
            if info.st_uid != user.pw_uid or info.st_mode & 0o022:
                raise HostFailure("CMS build dependency generation is not a private service-user tree")
    try:
        lock_data = json.loads(generation_lock.read_text(encoding="utf-8"))
        installed = json.loads((dependencies / "@strapi/strapi/package.json").read_text(encoding="utf-8"))
        expected_strapi = lock_data.get("packages", {}).get("node_modules/@strapi/strapi", {}).get("version")
    except (OSError, ValueError, AttributeError) as error:
        raise HostFailure("CMS build dependency generation Strapi identity is unreadable") from error
    if (not isinstance(expected_strapi, str) or installed.get("version") != expected_strapi
            or sealed and proof.get('strapiVersion') != expected_strapi):
        raise HostFailure("CMS build dependency generation Strapi version differs from its lockfile")
    return dependencies.resolve(strict=True)


def _prepare_cms_build_dependencies(config: dict[str, Any], source_root: Path, *,
                                    package_inputs: Optional[dict[str, bytes]] = None) -> Path:
    source_cms = source_root / "cms"
    generation, expected = _cms_build_generation(config, source_root, admitted_inputs=package_inputs)
    if expected.get('profile') == 'full-build-sealed-v3':
        if (not package_inputs or set(package_inputs) != {'package.json', 'package-lock.json', 'scripts/run-data-migrations.mjs'}
                or sha256_file_bytes(package_inputs['package.json']) != expected['packageJsonSha256']
                or sha256_file_bytes(package_inputs['package-lock.json']) != expected['lockSha256']):
            raise HostFailure('sealed dependencies require CI-admitted exact package install inputs')
    if os.path.lexists(generation):
        dependencies = _validate_cms_build_generation(config, generation, expected)
    elif expected.get('profile') == 'full-build-sealed-v3':
        return _prepare_private_cms_dependencies(config, source_root, generation, expected, package_inputs)
    else:
        generation.parent.mkdir(mode=0o755, exist_ok=True)
        user = pwd.getpwnam(config["cmsUser"])
        temporary = Path(tempfile.mkdtemp(prefix=f".{generation.name}.partial-", dir=generation.parent))
        try:
            for name in ("package.json", "package-lock.json"):
                shutil.copy2(source_cms / name, temporary / name)
                os.chown(temporary / name, user.pw_uid, user.pw_gid)
            os.chown(temporary, user.pw_uid, user.pw_gid)
            _run_as_cms(config, temporary, ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"], timeout=1800)
            dependencies = temporary / "node_modules"
            if dependencies.is_symlink() or not dependencies.is_dir():
                raise HostFailure("CMS npm ci did not create a real build dependency tree")
            try:
                package = json.loads((dependencies / "@strapi/strapi/package.json").read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise HostFailure("CMS build dependency tree has no readable Strapi package") from error
            source_package = json.loads((source_cms / "package.json").read_text(encoding="utf-8"))
            expected_strapi = source_package.get("dependencies", {}).get("@strapi/strapi")
            if package.get("version") != expected_strapi:
                raise HostFailure("CMS build dependency Strapi version differs from source package")
            durable_json(temporary / ".complete", expected)
            os.chown(temporary / ".complete", user.pw_uid, user.pw_gid)
            if os.path.lexists(generation):
                raise HostFailure("CMS build dependency generation appeared during preparation")
            os.rename(temporary, generation)
            dependencies = _validate_cms_build_generation(config, generation, expected)
        except Exception:
            shutil.rmtree(temporary, ignore_errors=True)
            raise
    return dependencies


def _cms_artifact_path(source_root: Path, operation_id: str) -> Path:
    RehearsalState._validate_identity(operation_id)
    return source_root / ".staging193-rehearsal" / operation_id / "migration" / "cms-artifact"


def _trusted_cms_artifact(provenance: dict[str, Any]) -> dict[str, Any]:
    evidence = provenance.get("cmsArtifact")
    if (not isinstance(evidence, dict)
            or set(evidence) != {"artifactId", "runId", "attempt", "archiveSha256", "payloadSha256"}
            or type(evidence.get("artifactId")) is not int or evidence["artifactId"] <= 0
            or type(evidence.get("runId")) is not int or evidence["runId"] != provenance.get("runId")
            or type(evidence.get("attempt")) is not int or evidence["attempt"] != provenance.get("attempt")
            or not SHA256_RE.fullmatch(str(evidence.get("archiveSha256", "")))
            or not SHA256_RE.fullmatch(str(evidence.get("payloadSha256", "")))):
        raise HostFailure("trusted CI provenance lacks a valid CMS artifact identity")
    return {key: evidence[key] for key in
            ("artifactId", "runId", "attempt", "archiveSha256", "payloadSha256")}


def _trusted_host_helper_artifact(provenance: dict[str, Any], expected_identity: str) -> dict[str, Any]:
    evidence = provenance.get("hostHelperArtifact")
    if (not isinstance(evidence, dict)
            or set(evidence) != {"artifactId", "runId", "attempt", "archiveSha256", "payloadSha256"}
            or type(evidence.get("artifactId")) is not int or evidence["artifactId"] <= 0
            or type(evidence.get("runId")) is not int or evidence["runId"] != provenance.get("runId")
            or type(evidence.get("attempt")) is not int or evidence["attempt"] != provenance.get("attempt")
            or not SHA256_RE.fullmatch(str(evidence.get("archiveSha256", "")))
            or not SHA256_RE.fullmatch(str(evidence.get("payloadSha256", "")))):
        raise HostFailure("trusted CI provenance lacks a valid host helper artifact identity")
    if (not SHA256_RE.fullmatch(expected_identity)
            or provenance.get("hostHelperRuntimeIdentity") != expected_identity):
        raise HostFailure("host helper runtime identity does not match the exact artifact admission")
    return {key: evidence[key] for key in
            ("artifactId", "runId", "attempt", "archiveSha256", "payloadSha256")}


def _cms_tar_members(payload: bytes) -> tuple[tarfile.TarFile, list[tarfile.TarInfo]]:
    try:
        archive = tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz")
        members = archive.getmembers()
    except (OSError, tarfile.TarError) as error:
        raise HostFailure("CI CMS artifact payload is not a readable gzip tar") from error
    seen: set[str] = set()
    for member in members:
        name = member.name
        relative = Path(name)
        if (not name or "\\" in name or relative.is_absolute()
                or any(part == "" for part in name.rstrip("/").split("/"))
                or any(part in ("", ".", "..") for part in relative.parts)
                or any(part.lower() in ("node_modules", "uploads") for part in relative.parts)):
            archive.close()
            raise HostFailure("CI CMS artifact contains an unsafe or forbidden path")
        normalized = relative.as_posix().rstrip("/")
        if normalized in seen:
            archive.close()
            raise HostFailure("CI CMS artifact contains duplicate paths")
        seen.add(normalized)
        if not (member.isdir() or member.isfile()):
            archive.close()
            raise HostFailure("CI CMS artifact contains a link or unsupported archive member")
    return archive, members


def _admitted_cms_install_inputs(source_root: Path, evidence: dict[str, Any]) -> dict[str, bytes]:
    # Read once and authenticate the bytes, never mutable extracted package files.
    payload = _cohort_file(source_root / '.ikpk-cms-artifact.tar.gz', maximum=1024 * 1024 * 1024)
    if sha256_file_bytes(payload) != evidence['payloadSha256']:
        raise HostFailure('CI install archive digest differs from trusted provenance')
    archive, members = _cms_tar_members(payload)
    try:
        result = {}
        for member in members:
            if member.name in ('package.json', 'package-lock.json', 'scripts/run-data-migrations.mjs'):
                if not member.isfile():
                    raise HostFailure('CI install input is not a regular file')
                result[member.name] = archive.extractfile(member).read()
        if set(result) != {'package.json', 'package-lock.json', 'scripts/run-data-migrations.mjs'}:
            raise HostFailure('CI artifact lacks exact package install inputs')
        return result
    finally:
        archive.close()


def _verify_cms_artifact_bytes(source_root: Path, artifact: Path, expected: dict[str, Any], *,
                               allow_runtime_updater: bool = False,
                               cms_uid: Optional[int] = None) -> bytes:
    archive_path = source_root / ".ikpk-cms-artifact.tar.gz"
    try:
        if source_root.is_symlink() or source_root.resolve(strict=True) != source_root:
            raise HostFailure("CI CMS source candidate path is unsafe")
        try:
            relative_artifact = artifact.relative_to(source_root)
        except ValueError as error:
            raise HostFailure("CI CMS artifact path is outside its operation candidate") from error
        if (len(relative_artifact.parts) != 4
                or relative_artifact.parts[0] != ".staging193-rehearsal"
                or relative_artifact.parts[2:] != ("migration", "cms-artifact")):
            raise HostFailure("CI CMS artifact path is outside its operation candidate")
        RehearsalState._validate_identity(relative_artifact.parts[1])
        for parent in (artifact.parent.parent.parent, artifact.parent.parent, artifact.parent):
            if parent.is_symlink() or parent.resolve(strict=True) != parent:
                raise HostFailure("CI CMS artifact path contains a symlink")
        info = archive_path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise HostFailure("CI CMS artifact archive is missing or unsafe")
        payload = archive_path.read_bytes()
    except OSError as error:
        raise HostFailure("CI CMS artifact archive is missing or unreadable") from error
    if sha256_file_bytes(payload) != expected["payloadSha256"]:
        raise HostFailure("CI CMS artifact payload digest differs from trusted provenance")
    if allow_runtime_updater and (type(cms_uid) is not int or cms_uid < 0):
        raise HostFailure("runtime Strapi updater verification requires the CMS service UID")
    tar, members = _cms_tar_members(payload)
    try:
        if artifact.is_symlink() or not artifact.is_dir():
            raise HostFailure("prepared CI CMS artifact directory is missing or unsafe")
        expected_paths: set[str] = set()
        for member in members:
            relative = Path(member.name)
            name = relative.as_posix().rstrip("/")
            expected_paths.add(name)
            expected_paths.update(parent.as_posix() for parent in relative.parents if str(parent) != ".")
            target = artifact / relative
            if member.isdir():
                if target.is_symlink() or not target.is_dir():
                    raise HostFailure("prepared CI CMS artifact differs from its admitted payload")
                continue
            source = tar.extractfile(member)
            if source is None or target.is_symlink() or not target.is_file():
                raise HostFailure("prepared CI CMS artifact differs from its admitted payload")
            target_info = target.lstat()
            if not stat.S_ISREG(target_info.st_mode) or target_info.st_nlink != 1:
                raise HostFailure("prepared CI CMS artifact contains an unsafe file")
            with target.open("rb") as actual:
                while True:
                    expected_block = source.read(1024 * 1024)
                    if not expected_block:
                        break
                    actual_block = actual.read(len(expected_block))
                    if actual_block != expected_block:
                        raise HostFailure("prepared CI CMS artifact bytes differ from its admitted payload")
                if actual.read(1):
                    raise HostFailure("prepared CI CMS artifact bytes differ from its admitted payload")
        for path in artifact.rglob("*"):
            relative = path.relative_to(artifact).as_posix()
            if relative == "node_modules" or relative.startswith("node_modules/"):
                continue
            if relative == "public/uploads":
                continue
            info = path.lstat()
            if (allow_runtime_updater and relative == ".strapi-updater.json"
                    and relative not in expected_paths):
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != cms_uid
                        or stat.S_IMODE(info.st_mode) != 0o600):
                    raise HostFailure("runtime Strapi updater file is not a CMS-owned single-link regular file")
                continue
            if relative not in expected_paths:
                raise HostFailure("prepared CI CMS artifact has files outside its admitted payload")
            if stat.S_ISLNK(info.st_mode):
                raise HostFailure("prepared CI CMS artifact contains an unexpected symlink")
        required = ("package.json", "package-lock.json", "tsconfig.json", "dist/config/database.js",
                    "database/.migrations-expected", "scripts/run-data-migrations.mjs")
        if any(not (artifact / name).is_file() or (artifact / name).is_symlink() for name in required):
            raise HostFailure("CI CMS artifact is structurally incomplete")
        strapi_cache = artifact / ".strapi"
        if ".strapi" not in expected_paths or strapi_cache.is_symlink() or not strapi_cache.is_dir():
            raise HostFailure("CI CMS artifact is missing the .strapi directory required by the CMS service")
        if cms_uid is not None:
            cache_info = strapi_cache.lstat()
            if cache_info.st_uid != cms_uid or stat.S_IMODE(cache_info.st_mode) != 0o755:
                raise HostFailure("CI CMS artifact .strapi directory is not writable by the CMS service user")
        return payload
    finally:
        tar.close()


def _extract_ci_cms_artifact(config: dict[str, Any], source_root: Path, operation_id: str,
                             expected: dict[str, Any]) -> Path:
    artifact = _cms_artifact_path(source_root, operation_id)
    operation_root = artifact.parent
    if any(path.is_symlink() for path in (source_root, artifact.parent, artifact.parent.parent,
                                          artifact.parent.parent.parent)):
        raise HostFailure("CI CMS artifact preparation path contains a symlink")
    operation_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.path.lexists(artifact):
        _verify_cms_artifact_bytes(source_root, artifact, expected)
        return artifact
    archive_path = source_root / ".ikpk-cms-artifact.tar.gz"
    try:
        payload = archive_path.read_bytes()
    except OSError as error:
        raise HostFailure("CI CMS artifact archive is missing or unreadable") from error
    if sha256_file_bytes(payload) != expected["payloadSha256"]:
        raise HostFailure("CI CMS artifact payload digest differs from trusted provenance")
    tar, members = _cms_tar_members(payload)
    temporary = artifact.with_name(f".cms-artifact.new-{os.getpid()}")
    if os.path.lexists(temporary):
        tar.close()
        raise HostFailure("CI CMS artifact temporary extraction path already exists")
    temporary.mkdir(mode=0o700)
    try:
        for member in members:
            target = temporary / Path(member.name)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True, mode=0o755)
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            source = tar.extractfile(member)
            if source is None:
                raise HostFailure("cannot read CI CMS artifact member")
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                         0o755 if member.mode & 0o111 else 0o644)
            with os.fdopen(fd, "wb") as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
                output.flush()
                os.fsync(output.fileno())
        for directory in sorted((item for item in temporary.rglob("*") if item.is_dir()),
                                key=lambda item: len(item.parts), reverse=True):
            os.chmod(directory, 0o755)
        os.chmod(temporary, 0o755)
        user = pwd.getpwnam(config["cmsUser"])
        for path in [temporary, *temporary.rglob("*")]:
            os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
        os.replace(temporary, artifact)
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise
    finally:
        tar.close()
    _verify_cms_artifact_bytes(source_root, artifact, expected)
    return artifact


def _validate_prepared_web_dependencies(source_root: Path) -> Path:
    web_dependencies = source_root / "web/node_modules"
    if web_dependencies.is_symlink() or not web_dependencies.is_dir():
        raise HostFailure("prepared web dependencies are missing or unsafe")
    for package in ("astro", "tsx"):
        metadata_path = web_dependencies / package / "package.json"
        if metadata_path.is_symlink() or not metadata_path.is_file():
            raise HostFailure(f"prepared web dependencies lack {package}")
    resolved = web_dependencies.resolve(strict=True)
    for executable in (web_dependencies / ".bin/astro", web_dependencies / ".bin/tsx"):
        if not executable.is_symlink() or not executable.resolve(strict=True).is_relative_to(resolved):
            raise HostFailure("prepared web executable link escapes its source dependencies")
    return resolved


def _has_main_release_admission(provenance: dict[str, Any], source_sha: str) -> bool:
    release = provenance.get("release")
    preflight = provenance.get("releasePreflight")
    return bool(
        provenance.get("ref") == "refs/heads/main" and provenance.get("sourceSha") == source_sha
        and provenance.get("event") == "push" and provenance.get("headBranch") == "main"
        and provenance.get("workflow") == "Tests" and provenance.get("workflowName") == "Tests"
        and provenance.get("repository") == "pgorbachev/ikpk"
        and type(provenance.get("runId")) is int and provenance["runId"] > 0
        and type(provenance.get("attempt")) is int and provenance["attempt"] > 0
        and isinstance(release, dict) and isinstance(release.get("tag"), str)
        and re.fullmatch(r"v[0-9][A-Za-z0-9._-]{0,127}", release["tag"])
        and isinstance(release.get("publishedAt"), str) and bool(release["publishedAt"])
        and isinstance(preflight, dict)
        and preflight.get("status", preflight.get("result")) in ("admitted", "passed")
        and preflight.get("commit") == source_sha
    )


def _validate_prepared_cms_candidate(config: dict[str, Any], source_root: Path, operation_id: str,
                                     provenance: Optional[dict[str, Any]] = None, *,
                                     allow_runtime_updater: bool = False) -> tuple[Path, Path, Path]:
    marker = source_root / ".ikpk-rehearsal-ci.json"
    try:
        admitted = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("prepared source candidate lacks admitted CI provenance") from error
    admitted_ref = ("refs/heads/main" if _has_main_release_admission(
        admitted, str(admitted.get("sourceSha"))) else config["allowedSourceRef"])
    if (admitted.get("sourceSha") is None or admitted.get("ref") != admitted_ref
            or (provenance is not None and admitted != provenance)):
        raise HostFailure("prepared candidate provenance differs from the admitted source")
    if (not re.fullmatch(r"[a-f0-9]{40}", str(admitted.get("sourceSha")))
            or source_root.name != f"{admitted['sourceSha']}-{operation_id}"):
        raise HostFailure("prepared candidate path differs from its admitted source and operation")
    source_cms = source_root / "cms"
    paired = config.get("profile", "staging194") in ("staging194", "production-paired")
    if paired and provenance is None:
        raise HostFailure('paired CMS validation requires trusted CI provenance')
    inputs = _admitted_cms_install_inputs(source_root, _trusted_cms_artifact(provenance)) if paired else None
    generation, expected_generation = _cms_build_generation(config, source_root, admitted_inputs=inputs)
    dependencies_link = source_cms / "node_modules"
    if not dependencies_link.is_symlink():
        raise HostFailure("operation CMS dependencies are not linked to the shared private generation")
    dependencies = _validate_cms_build_generation(config, generation, expected_generation)
    if dependencies_link.resolve(strict=True) != dependencies:
        raise HostFailure("operation CMS dependency link does not target its canonical lock generation")
    artifact = _cms_artifact_path(source_root, operation_id)
    if artifact.is_symlink() or not artifact.is_dir():
        raise HostFailure("prepared CMS artifact is missing or unsafe")
    if config.get("profile", "staging194") in ("staging194", "production-paired"):
        evidence = _trusted_cms_artifact(admitted)
        _verify_cms_artifact_bytes(source_root, artifact, evidence,
            allow_runtime_updater=allow_runtime_updater,
            cms_uid=pwd.getpwnam(config["cmsUser"]).pw_uid if allow_runtime_updater else None)
    if sha256_file(source_cms / "package-lock.json") != sha256_file(artifact / "package-lock.json"):
        raise HostFailure("CMS artifact package-lock differs from the operation source lock")
    required = (artifact / "package.json", artifact / "tsconfig.json", artifact / "dist/config/database.js",
                artifact / "database/.migrations-expected",
                artifact / "scripts/run-data-migrations.mjs")
    if any(item.is_symlink() or not item.is_file() for item in required):
        raise HostFailure("prepared CMS artifact is structurally incomplete")
    artifact_dependencies = artifact / "node_modules"
    if not artifact_dependencies.is_symlink() or artifact_dependencies.resolve(strict=True) != dependencies:
        raise HostFailure("CMS artifact node_modules link does not target the final shared dependency tree")
    try:
        source_package = json.loads((source_cms / "package.json").read_text(encoding="utf-8"))
        artifact_package = json.loads((artifact / "package.json").read_text(encoding="utf-8"))
        installed_package = json.loads((dependencies / "@strapi/strapi/package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("CMS source, artifact, or installed Strapi metadata is unreadable") from error
    expected_strapi = source_package.get("dependencies", {}).get("@strapi/strapi")
    artifact_strapi = artifact_package.get("dependencies", {}).get("@strapi/strapi")
    try:
        lock_data = json.loads((source_cms / "package-lock.json").read_text(encoding="utf-8"))
        locked_strapi = lock_data.get("packages", {}).get("node_modules/@strapi/strapi", {}).get("version")
    except (OSError, ValueError, AttributeError) as error:
        raise HostFailure("CMS source lockfile Strapi identity is unreadable") from error
    if (not isinstance(expected_strapi, str) or artifact_strapi != expected_strapi
            or locked_strapi != expected_strapi or installed_package.get("version") != expected_strapi):
        raise HostFailure("CMS source, artifact, and installed Strapi identities do not match")
    _validate_prepared_web_dependencies(source_root)
    return source_root, artifact, dependencies


def _prepare_cms_candidate(config: dict[str, Any], source_root: Path, operation_id: str,
                           provenance: dict[str, Any]) -> tuple[Path, Path, Path]:
    if config.get("profile", "staging194") in ("staging194", "production-paired"):
        evidence = _trusted_cms_artifact(provenance)
        artifact = _extract_ci_cms_artifact(config, source_root, operation_id, evidence)
        source_cms = source_root / "cms"
        if sha256_file(source_cms / "package-lock.json") != sha256_file(artifact / "package-lock.json"):
            raise HostFailure("CI CMS artifact package-lock differs from the operation source lock")
        package_inputs = _admitted_cms_install_inputs(source_root, evidence)
        dependencies = _prepare_cms_build_dependencies(config, source_root, package_inputs=package_inputs)
        source_dependencies = source_cms / "node_modules"
        if os.path.lexists(source_dependencies):
            if not source_dependencies.is_symlink() or source_dependencies.resolve(strict=True) != dependencies:
                raise HostFailure("operation CMS dependencies are not the canonical lock generation")
        else:
            source_dependencies.symlink_to(dependencies, target_is_directory=True)
        if os.path.lexists(artifact / "node_modules"):
            artifact_dependencies = artifact / "node_modules"
            try:
                canonical_artifact_dependencies = (artifact_dependencies.is_symlink()
                                                   and artifact_dependencies.resolve(strict=True) == dependencies)
            except OSError:
                canonical_artifact_dependencies = False
            if not canonical_artifact_dependencies:
                raise HostFailure("CI CMS artifact node_modules is not the canonical lock generation")
        else:
            artifact.joinpath("node_modules").symlink_to(dependencies, target_is_directory=True)
        user = pwd.getpwnam(config["cmsUser"])
        operation_root = artifact.parent
        private_root = operation_root.parent
        rehearsal_root = private_root.parent
        for directory in (rehearsal_root, private_root, operation_root):
            os.chown(directory, user.pw_uid, user.pw_gid)
            os.chmod(directory, 0o700)
        _run_as_cms(config, artifact, [config.get("nodeBinary", "/usr/bin/node"), "-e",
            "const Database = require('better-sqlite3'); "
            "const db = new Database(':memory:'); db.close(); require('sharp');"], timeout=120)
        web_dependencies = source_root / "web/node_modules"
        if web_dependencies.is_symlink():
            raise HostFailure("operation web dependencies must be a private source install")
        _run_as_cms(config, source_root / "web", ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"], timeout=1800)
        return _validate_prepared_cms_candidate(config, source_root, operation_id, provenance)
    artifact = _cms_artifact_path(source_root, operation_id)
    if os.path.lexists(artifact):
        return _validate_prepared_cms_candidate(config, source_root, operation_id, provenance)
    dependencies = _prepare_cms_build_dependencies(config, source_root)
    source_cms = source_root / "cms"
    source_dependencies = source_cms / "node_modules"
    if os.path.lexists(source_dependencies):
        if not source_dependencies.is_symlink() or source_dependencies.resolve(strict=True) != dependencies:
            raise HostFailure("operation CMS dependency path is occupied by a noncanonical tree")
    else:
        source_dependencies.symlink_to(dependencies, target_is_directory=True)
    web = source_root / "web"
    web_dependencies = web / "node_modules"
    if web_dependencies.is_symlink():
        raise HostFailure("operation web dependencies must be a private source install")
    _run_as_cms(config, web, ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"], timeout=1800)
    operation_root = artifact.parent
    private_root = operation_root.parent
    rehearsal_root = private_root.parent
    if (operation_root.is_symlink() or private_root.is_symlink() or rehearsal_root.is_symlink()
            or artifact.is_symlink()):
        raise HostFailure("CMS artifact preparation path contains a symlink")
    operation_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    user = pwd.getpwnam(config["cmsUser"])
    for directory in (rehearsal_root, private_root, operation_root):
        os.chown(directory, user.pw_uid, user.pw_gid)
        os.chmod(directory, 0o700)
    if os.path.lexists(artifact):
        raise HostFailure("CMS artifact path already exists without a complete prepared candidate")
    _run_as_cms(config, source_cms, ["/usr/bin/bash", str(source_root / "scripts/build-cms-artifact.sh"),
        str(artifact)], timeout=3600, environment={"NODE_OPTIONS": "--max-old-space-size=1536"},
        read_only_path=dependencies)
    if os.path.lexists(artifact / "node_modules"):
        raise HostFailure("CMS artifact unexpectedly contains node_modules before dependency linking")
    (artifact / "node_modules").symlink_to(dependencies, target_is_directory=True)
    return _validate_prepared_cms_candidate(config, source_root, operation_id, provenance)


def _start_acquisition(config: dict[str, Any], state: RehearsalState, operation_id: str,
                       source_sha: str, *, recovery: bool = False,
                       cms_artifact: Optional[dict[str, Any]] = None,
                       host_helper_artifact: Optional[dict[str, Any]] = None,
                       host_helper_identity: Optional[str] = None,
                       backup_policy: Optional[str] = None) -> dict[str, Any]:
    if not recovery:
        _assert_site_refresh_idle(config)
    prior = next((row for row in state._operation_rows(operation_id) if row.get("record") == "start"), None)
    if recovery and prior:
        backup_policy = prior.get("backupPolicy")
    if backup_policy is not None and (backup_policy != "staging-local-v1" or config.get("profile", "staging194") != "staging194"):
        raise HostFailure("backup policy is invalid for this profile")
    old_pair = prior.get("oldPair") if prior else _old_pair(config)
    _write_site_publication_marker(config, operation_id)
    if host_helper_artifact is None and host_helper_identity is None:
        if cms_artifact is None:
            state.begin(operation_id, source_sha, old_pair, **({"backup_policy": backup_policy} if backup_policy else {}))
        else:
            state.begin(operation_id, source_sha, old_pair, cms_artifact=cms_artifact,
                        **({"backup_policy": backup_policy} if backup_policy else {}))
    else:
        state.begin(operation_id, source_sha, old_pair, cms_artifact=cms_artifact,
                    host_helper_artifact=host_helper_artifact,
                    host_helper_identity=host_helper_identity,
                    **({"backup_policy": backup_policy} if backup_policy else {}))
    _set_flag(config, True)
    _write_gate(config, True)
    _verify_site_refresh_idle(config, recovery=recovery)
    _stop_writers(config)
    _verify_site_refresh_idle(config, recovery=recovery)
    _verify_fence(config)
    state.confirm_fence(operation_id, lambda: all(
        run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode != 0
        for unit in config["writerUnits"]))
    _record_fenced_baseline(config, state, operation_id, source_sha, old_pair)
    return state.phase(operation_id)


def _verify_fence(config: dict[str, Any]) -> None:
    for url in config.get("writerProbeUrls", []):
        result = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                      "--max-time", "10", "--request", "POST", url], timeout=12)
        if result.stdout.strip() != "503":
            raise HostFailure(f"writer fence probe did not return 503: {url}")
    if config.get("preserveProbeUrl"):
        result = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                      "--max-time", "10", config["preserveProbeUrl"]], timeout=12)
        if result.stdout.strip() not in ("200", "204", "206", "304"):
            raise HostFailure("public media/status preservation probe failed")
    payment_status = run(["/usr/bin/curl", "--silent", "--show-error", "--write-out", "\n%{http_code}",
                          "--max-time", "10", config["paymentStatusProbeUrl"]], timeout=12)
    response, separator, status = payment_status.stdout.rpartition("\n")
    if not separator:
        raise HostFailure("payment status probe did not return an HTTP status")
    if config.get("profile") == "production-paired":
        try:
            body = json.loads(response)
        except json.JSONDecodeError as error:
            raise HostFailure("production payment status probe returned an invalid request response") from error
        errors = body.get("errors") if isinstance(body, dict) else None
        if (status.strip() != "400" or not isinstance(errors, list) or body.get("status") != "rejected"
                or {"field": "requestId", "message": "must be UUID v4"} not in errors):
            raise HostFailure("production payment status route did not reject the invalid probe requestId")
    elif status.strip() != "404":
        raise HostFailure("disabled payment status route did not retain its expected 404")


def _create_capture_bundle(config: dict[str, Any], operation_id: str, source_sha: str,
                           source_root: Path, database: Path,
                           read_only_paths: Optional[list[Path]] = None) -> Path:
    operation_root = source_root / ".staging193-rehearsal" / operation_id
    operation_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if operation_root.is_symlink() or operation_root.parent.is_symlink():
        raise HostFailure("rehearsal work directory contains a symlink")
    capture = operation_root / "capture"
    if os.path.lexists(capture):
        if capture.is_symlink() or not capture.is_dir():
            raise HostFailure('existing capture is unsafe; recover before retrying')
        try:
            manifest = json.loads(_cohort_file(capture / 'manifest.json'))
            _tree_sha256(capture)
            if (manifest.get('operationId') != operation_id or manifest.get('sourceSha') != source_sha
                    or manifest.get('databaseSha256') != sha256_file(database)
                    or sha256_file(capture / 'database.sqlite') != sha256_file(database)):
                raise HostFailure('existing capture differs from candidate; recover before retrying')
        except (OSError, ValueError) as error:
            raise HostFailure('existing capture is incomplete; recover before retrying') from error
        return capture
    capture.mkdir(mode=0o700)
    shutil.copy2(database, capture / "database.sqlite")
    media = _capture_media(config, capture)
    durable_json(capture / "media-manifest.json", {"media": media})
    _capture_private_documents(config, capture / "database.sqlite", capture, active_only=True)
    user = pwd.getpwnam(config["cmsUser"])
    if operation_root.stat().st_uid != user.pw_uid or stat.S_IMODE(operation_root.stat().st_mode) & 0o077:
        raise HostFailure("rehearsal work directory must be private and owned by the CMS service user")
    for path in [capture, *capture.rglob("*")]:
        os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
    node = config.get("nodeBinary", "/usr/bin/node")
    capture_profile = "production-static" if config.get("profile") == "production-paired" else config.get("profile", "staging194")
    seal_args = [node, str(source_root / "scripts/lib/seal-staging193-capture.mjs"),
        str(capture), operation_id, source_sha, str(source_root / "cms/src"), capture_profile]
    if config.get("profile") in ("initial-prod", "production-static", "production-paired"):
        provenance = json.loads((source_root / ".ikpk-rehearsal-ci.json").read_text(encoding="utf-8"))
        seal_args.append(str(provenance["runId"]))
        seal_args.append(str(provenance["attempt"]))
    _run_as_cms(config, source_root / "web", seal_args, timeout=300, read_only_path=read_only_paths)
    return capture


def _configure_candidate_uploads(config: dict[str, Any], artifact_root: Path) -> Path:
    user = pwd.getpwnam(config["cmsUser"])
    uploads = artifact_root / "public/uploads"
    if uploads.is_symlink():
        raise HostFailure("packaged CMS uploads path must not be a symlink before configuration")
    if uploads.exists():
        if not uploads.is_dir():
            raise HostFailure("packaged CMS uploads path must be a directory")
        entries = list(uploads.iterdir())
        if any(item.name != ".gitkeep" or item.is_symlink() or not item.is_file() for item in entries):
            raise HostFailure("packaged CMS uploads directory contains unexpected files")
        for item in entries:
            item.unlink()
        uploads.rmdir()
    configured = next((Path(item["path"]) for item in config["mediaRoots"]
                       if item["prefix"] == "/uploads/"), None)
    if configured is None or configured.is_symlink() or not configured.is_dir():
        raise HostFailure("configured external CMS uploads root is unavailable")
    media_root = configured.resolve(strict=True)
    root_info = media_root.stat()
    if root_info.st_uid != user.pw_uid or not os.access(media_root, os.W_OK | os.X_OK):
        raise HostFailure("external CMS uploads root is not writable by the CMS service user")
    uploads.symlink_to(media_root, target_is_directory=True)
    return media_root


def _cms_payload_sha256(root: Path, uploads: Path, expected_dependencies: Path | None = None) -> str:
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root).as_posix().encode()
        info = path.lstat()
        if relative.startswith(b"node_modules/"):
            # npm's private dependency tree is sealed by package-lock plus the
            # migration runner fingerprint; hashing every installed byte here
            # would make every old-pair read traverse hundreds of megabytes.
            if stat.S_ISLNK(info.st_mode):
                node_root = (root / "node_modules").resolve(strict=True)
                if not path.resolve(strict=True).is_relative_to(node_root):
                    raise HostFailure(f"CMS dependency symlink escapes node_modules: {path}")
            continue
        if stat.S_ISLNK(info.st_mode):
            if relative == b"public/uploads" and path.resolve(strict=True) == uploads.resolve(strict=True):
                payload = b"symlink:" + str(path.readlink()).encode()
            elif relative == b"node_modules":
                target = path.resolve(strict=True)
                target_info = target.stat()
                expected = expected_dependencies.resolve(strict=True) if expected_dependencies is not None else None
                if (target.name != "node_modules" or not target.is_dir() or
                        target_info.st_mode & 0o022 or
                        (expected is not None and target != expected)):
                    raise HostFailure("CMS node_modules link is not a private installed dependency tree")
                payload = b"symlink:" + str(path.readlink()).encode()
            else:
                raise HostFailure(f"CMS payload contains an unexpected symlink: {path}")
        elif stat.S_ISDIR(info.st_mode):
            continue
        elif stat.S_ISREG(info.st_mode):
            payload = bytes.fromhex(sha256_file(path))
        else:
            raise HostFailure(f"CMS payload contains a non-regular object: {path}")
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        digest.update(payload)
    return digest.hexdigest()


def _cms_payload_metadata(root: Path) -> dict[str, tuple[Any, ...]]:
    """Capture the non-dependency payload namespace without following symlinks."""
    root = Path(root)
    snapshot: dict[str, tuple[Any, ...]] = {}
    root_info = root.lstat()
    if not stat.S_ISDIR(root_info.st_mode):
        raise HostFailure("CMS payload root is no longer a real directory")
    snapshot["."] = (root_info.st_dev, root_info.st_ino, stat.S_IFMT(root_info.st_mode), root_info.st_size,
                     root_info.st_mtime_ns, root_info.st_ctime_ns, None)
    pending = [Path(root)]
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                path = Path(entry.path)
                relative = path.relative_to(root).as_posix()
                if relative.startswith("node_modules/"):
                    continue
                info = entry.stat(follow_symlinks=False)
                mode_type = stat.S_IFMT(info.st_mode)
                link_target = os.readlink(path) if stat.S_ISLNK(info.st_mode) else None
                snapshot[relative] = (info.st_dev, info.st_ino, mode_type, info.st_size,
                                      info.st_mtime_ns, info.st_ctime_ns, link_target)
                if stat.S_ISDIR(info.st_mode) and relative != "node_modules":
                    pending.append(path)
    return snapshot


def _staging194_stable_cms_payload_sha256(root: Path, uploads: Path) -> str:
    """Retain the CMS payload digest only if its tree metadata stays unchanged while read."""
    before = _cms_payload_metadata(root)
    digest = _cms_payload_sha256(root, uploads)
    after = _cms_payload_metadata(root)
    if before != after:
        raise HostFailure("CMS payload tree changed while its provenance digest was read")
    return digest


def _ensure_empty_candidate_upload_directory(config: dict[str, Any], artifact_root: Path) -> Path:
    """Give pre-activation CMS checks an empty writable uploads directory, without media."""
    if artifact_root.is_symlink() or not artifact_root.is_dir():
        raise HostFailure("prepared CMS artifact directory is missing or unsafe")
    public = artifact_root / "public"
    try:
        public_info = public.lstat()
    except OSError as error:
        raise HostFailure("prepared CMS artifact public directory is missing") from error
    if not stat.S_ISDIR(public_info.st_mode):
        raise HostFailure("prepared CMS artifact public path is not a real directory")
    uploads = public / "uploads"
    if uploads.is_symlink():
        configured = next((Path(item["path"]) for item in config["mediaRoots"]
                           if item["prefix"] == "/uploads/"), None)
        if (configured is None or configured.is_symlink() or not configured.is_dir()
                or os.readlink(uploads) != str(configured.resolve(strict=True))):
            raise HostFailure("candidate uploads link differs from the configured media root")
        # A prior attempt may have linked the external uploads after closed-load.
        # Unlink only the link; the resumed closed-load gets a fresh empty directory.
        uploads.unlink()
    if os.path.lexists(uploads):
        try:
            uploads_info = uploads.lstat()
        except OSError as error:
            raise HostFailure("prepared CMS artifact uploads path is unavailable") from error
        if not stat.S_ISDIR(uploads_info.st_mode):
            raise HostFailure("prepared CMS artifact uploads path must be a real directory")
        entries = list(uploads.iterdir())
        if any(item.name != ".gitkeep" or item.is_symlink() or not item.is_file() for item in entries):
            raise HostFailure("prepared CMS artifact uploads path contains unexpected data")
    else:
        code = "import os,sys; os.mkdir(sys.argv[1],0o755)"
        _run_as_cms(config, artifact_root, ["/usr/bin/python3", "-c", code, str(uploads)], timeout=60)
        try:
            uploads_info = uploads.lstat()
        except OSError as error:
            raise HostFailure("CMS user could not create the candidate uploads directory") from error
        if not stat.S_ISDIR(uploads_info.st_mode):
            raise HostFailure("CMS user candidate uploads path is not a real directory")
    return uploads


def _config_sha256(config: dict[str, Any]) -> str:
    stable_config = dict(config)
    if stable_config.get("profile", "staging194") == "staging194":
        # The source environment path is fixed by profile; older configs omit it.
        stable_config.pop("cmsEnvironmentFile", None)
        stable_config.pop("siteBuildWorkspaceRoot", None)
    payload = json.dumps(stable_config, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return sha256_file_bytes(payload)


SEMINAR_PROOF_REQUIRED = {"web/package.json", "web/package-lock.json", "web/astro.config.mjs",
    "cms/src/seminar-management/occurrence-time.js",
    "web/scripts/seminar-migration/render-audit.ts", "web/scripts/seminar-migration/rehearse.py",
    "web/tests/seminar-real-migration.migration.test.ts", "web/tests/seminar-separate-fields.migration.test.ts",
    "fixtures/content-snapshot/collapsible_panels.json", "fixtures/content-snapshot/url_map.csv",
    "cms/src/lib/demo193-source-empty-fields.json",
    "web/scripts/capture-content-snapshot.ts",
    *(f"web/scripts/lib/{name}.ts" for name in ("capture-snapshot-contract", "content-field-map", "content-snapshot", "content-media-store", "historical-exceptions", "content-contract")),
    *(f"scripts/lib/{name}.mjs" for name in ("staging193-capture-bundle", "server-capture-sqlite", "seal-staging193-capture")),
    *(f"cms/src/api/{name}/content-types/{name}/schema.json" for name in ("institute", "course-group", "seminar", "teacher", "article", "schedule-entry", "news-item", "promotion", "page", "video-playlist")),
    *(f"cms/src/components/{name}.json" for name in ("shared/seo", "seminar/document-record", "seminar/registry-fact", "seminar/nmo-fact"))}
SEMINAR_PROOF_MANAGED_PDF_SCHEMAS = {f"cms/src/api/{name}/content-types/{name}/schema.json"
                                     for name in ("site-document", "site-document-version")}
SEMINAR_PROOF_MANAGED_CONTENT = SEMINAR_PROOF_MANAGED_PDF_SCHEMAS | {
    "cms/src/lib/book-seller.ts", "cms/src/lib/privacy-disclosures.ts",
    "cms/src/api/page/organization-page-markdown.ts",
}


def _verify_seminar_proof(source_root: Path, provenance: dict[str, Any]) -> dict[str, Any]:
    proof = provenance.get("seminarProofArtifact")
    if (not isinstance(proof, dict) or proof.get("sourceSha") != provenance.get("sourceSha")
            or not SHA_RE.fullmatch(proof.get("sourceSha", "")) or not SHA256_RE.fullmatch(proof.get("payloadSha256", ""))):
        raise HostFailure("seminar proof lacks independently admitted source and archive digest")
    path = source_root / ".ikpk-seminar-proof.tar.gz"
    if path.is_symlink() or not path.is_file() or sha256_file(path) != proof["payloadSha256"]:
        raise HostFailure("seminar proof archive differs from independently admitted digest")
    seen, source_members = set(), set()
    required = SEMINAR_PROOF_REQUIRED | {name for name in SEMINAR_PROOF_MANAGED_CONTENT
                                        if os.path.lexists(source_root / name)}
    try:
        with tarfile.open(path, mode="r:*") as archive:
            for member in archive.getmembers():
                relative = Path(member.name)
                if (relative.is_absolute() or not relative.parts or ".." in relative.parts or relative.as_posix() in seen
                        or not (member.isfile() or member.isdir())
                        or not (relative.parts[0] == "web" or relative.as_posix().startswith("cms/src/components/") or relative.as_posix() in required
                                or (member.isdir() and any(name.startswith(relative.as_posix() + "/") for name in required)))):
                    raise HostFailure("seminar proof archive contains unsafe or duplicate source members")
                seen.add(relative.as_posix())
                target = source_root / relative
                if target.is_symlink() or any((source_root / Path(*relative.parts[:index])).is_symlink() for index in range(1, len(relative.parts))):
                    raise HostFailure("seminar proof source contains a symlink")
                if member.isdir():
                    if not target.is_dir():
                        raise HostFailure("seminar proof source directory mismatch")
                elif (not target.is_file() or sha256_file(target) != hashlib.sha256(archive.extractfile(member).read()).hexdigest()
                      or bool(target.stat().st_mode & 0o111) != bool(member.mode & 0o111)):
                    raise HostFailure("seminar proof bytes differ from admitted source tree")
                if member.isfile() and relative.as_posix().startswith("web/src/"):
                    source_members.add(relative.as_posix())
    except (tarfile.TarError, OSError) as error:
        raise HostFailure("seminar proof archive is unreadable") from error
    actual_source = {path.relative_to(source_root).as_posix() for path in (source_root / "web/src").rglob("*") if path.is_file() or path.is_symlink()}
    components = source_root / "cms/src/components"
    actual_components = {path.relative_to(source_root).as_posix() for path in components.rglob("*") if path.is_file() or path.is_symlink()}
    archived_components = {name for name in seen if name.startswith("cms/src/components/") and (source_root / name).is_file()}
    if actual_components != archived_components:
        raise HostFailure("seminar proof component source set differs from admitted archive")
    if not required.issubset(seen) or not source_members or source_members != actual_source:
        raise HostFailure("seminar proof is missing admitted render source files")
    return proof


def _open_directory_without_symlinks(path: Path) -> int:
    if not path.is_absolute() or str(path) != os.path.normpath(str(path)):
        raise HostFailure('migration directory must be an absolute canonical path')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0))
    try:
        for component in path.parts[1:]:
            next_fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except OSError as error:
        os.close(fd)
        raise HostFailure('migration directory traverses a symlink or is unavailable') from error


def _create_cms_review_directory(parent_fd: int, user: Any, name: str = 'reviews') -> None:
    """Create as CMS, so root never changes ownership of a substituted directory."""
    if os.geteuid() == user.pw_uid and os.getegid() == user.pw_gid:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
        return
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(user.pw_gid)
            os.setuid(user.pw_uid)
            try:
                os.mkdir(name, 0o700, dir_fd=parent_fd)
            except FileExistsError:
                pass
            os._exit(0)
        except BaseException:
            os._exit(1)
    _, status = os.waitpid(pid, 0)
    if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0:
        raise HostFailure('CMS user could not create the private review directory')


def _ensure_cms_private_directory(operation_root: Path, user: Any, name: str) -> None:
    if name not in ('stage-snapshots',):
        raise HostFailure('invalid private migration directory')
    parent_fd = _open_directory_without_symlinks(operation_root)
    directory_fd = None
    try:
        _create_cms_review_directory(parent_fd, user, name)
        directory_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=parent_fd)
        info = os.fstat(directory_fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != user.pw_uid or info.st_mode & 0o077:
            raise HostFailure('migration private directory is unsafe')
        os.fsync(parent_fd)
    except OSError as error:
        raise HostFailure('cannot securely create migration private directory') from error
    finally:
        if directory_fd is not None:
            os.close(directory_fd)
        os.close(parent_fd)


def _store_migration_review(operation_root: Path, user: Any, name: str, raw: bytes) -> Path:
    """Write under pinned directory descriptors; never follow a CMS-controlled path as root."""
    parent_fd = _open_directory_without_symlinks(operation_root)
    directory_fd = None
    try:
        _create_cms_review_directory(parent_fd, user)
        directory_fd = os.open('reviews', os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=parent_fd)
        directory = os.fstat(directory_fd)
        if not stat.S_ISDIR(directory.st_mode) or directory.st_mode & 0o077 or directory.st_uid != user.pw_uid:
            raise HostFailure('migration reviews directory is not private')
        os.fsync(parent_fd)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
        try:
            fd = os.open(name, flags, 0o600, dir_fd=directory_fd)
        except FileExistsError:
            fd = os.open(name, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0), dir_fd=directory_fd)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != user.pw_uid or info.st_mode & 0o077 or info.st_size != len(raw):
                    raise HostFailure('retained migration review file is unsafe')
                with os.fdopen(fd, 'rb', closefd=False) as source:
                    if source.read() != raw:
                        raise HostFailure('retained migration review bytes changed')
            finally:
                os.close(fd)
        else:
            try:
                os.fchown(fd, user.pw_uid, user.pw_gid)
                with os.fdopen(fd, 'wb', closefd=False) as output:
                    output.write(raw); output.flush(); os.fsync(output.fileno())
            finally:
                os.close(fd)
        os.fsync(directory_fd)
        selected = os.stat('reviews', dir_fd=parent_fd, follow_symlinks=False)
        if (selected.st_dev, selected.st_ino) != (directory.st_dev, directory.st_ino):
            raise HostFailure('migration reviews directory changed while writing')
        check_fd = _open_directory_without_symlinks(operation_root)
        try:
            selected_parent = os.fstat(check_fd)
            parent = os.fstat(parent_fd)
            if (selected_parent.st_dev, selected_parent.st_ino) != (parent.st_dev, parent.st_ino):
                raise HostFailure('migration operation directory changed while writing')
        finally:
            os.close(check_fd)
        return operation_root / 'reviews' / name
    except OSError as error:
        raise HostFailure('cannot securely store migration review') from error
    finally:
        if directory_fd is not None:
            os.close(directory_fd)
        os.close(parent_fd)


def _migration_review_arguments(config: dict[str, Any], operation_root: Path, operation_id: str,
                                 source_sha: str, control: dict[str, Any]) -> list[str]:
    if (not isinstance(control, dict) or control.get("operationId") != operation_id
            or control.get("sourceSha") != source_sha or set(control) - {"operationId", "sourceSha", "stopAfterStage", "reviewedStep", "compositionReview", "registryReview"}):
        raise HostFailure("migration review belongs to another operation or has unknown fields")
    result = []
    if "stopAfterStage" in control:
        stage = control["stopAfterStage"]
        if not isinstance(stage, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,160}", stage):
            raise HostFailure("invalid migration stop stage")
        result += ["--stop-after-stage", stage]
    user = pwd.getpwnam(config["cmsUser"])
    directory = operation_root / "reviews"
    for kind, hash_key, digest_key, flags in (
        ("reviewedStep", "expectedReviewFileSha256", "expectedPlanDigest", ("--review-file", "--review-file-sha256", "--review-plan-digest")),
        ("compositionReview", "expectedFileSha256", "expectedContractDigest", ("--composition-review-file", "--composition-file-sha256", "--composition-contract-digest")),
        ("registryReview", "expectedFileSha256", None, ("--registry-review-file", "--registry-file-sha256"))):
        if kind not in control:
            continue
        binding = control[kind]
        allowed = {"fileBase64", hash_key} | ({"registryBase64"} if kind == "registryReview" else set()) | ({digest_key} if digest_key else set()) | ({"id"} if kind == "reviewedStep" else set())
        if (not isinstance(binding, dict) or set(binding) != allowed
                or not SHA256_RE.fullmatch(binding.get(hash_key, ""))
                or (digest_key and not SHA256_RE.fullmatch(binding.get(digest_key, "")))):
            raise HostFailure("migration review binding or independent hashes are invalid")
        try:
            raw = base64.b64decode(binding["fileBase64"], validate=True)
        except (ValueError, TypeError) as error:
            raise HostFailure("migration review file is not base64") from error
        if hashlib.sha256(raw).hexdigest() != binding[hash_key]:
            raise HostFailure("migration review file differs from independently approved bytes")
        target = _store_migration_review(operation_root, user, f"{kind}-{binding[hash_key]}.json", raw)
        if kind == "registryReview":
            try:
                approved = json.loads(raw)
                registry = base64.b64decode(binding["registryBase64"], validate=True)
            except (ValueError, TypeError) as error:
                raise HostFailure("registry review or payload is malformed") from error
            digest = hashlib.sha256(registry).hexdigest()
            registry_path = directory / f"registry-{digest}.json"
            if approved.get("registrySha256") != digest or approved.get("registryPath") != str(registry_path):
                raise HostFailure("approved registry digest or fixed operation path differs")
            _store_migration_review(operation_root, user, registry_path.name, registry)
        if kind == "reviewedStep":
            if not re.fullmatch(r"[A-Za-z0-9._-]{1,160}", binding.get("id", "")):
                raise HostFailure("invalid reviewed migration step")
            result += ["--review-step", binding["id"]]
        result += [flags[0], str(target), flags[1], binding[hash_key]]
        if digest_key:
            result += [flags[2], binding[digest_key]]
    return result


def _store_organization_seed(operation_root: Path, user: Any, binding: dict[str, Any], operation_id: str) -> Path:
    if (not isinstance(binding, dict) or set(binding) != {"seedSha256", "archiveSha256", "archiveBase64"}
            or not SHA256_RE.fullmatch(str(binding["seedSha256"]))
            or not SHA256_RE.fullmatch(str(binding["archiveSha256"]))):
        raise HostFailure("organization seed archive binding is invalid")
    if not operation_root.is_dir() or operation_root.resolve(strict=True) != operation_root:
        raise HostFailure("organization seed operation directory is unsafe")
    try:
        data = base64.b64decode(binding["archiveBase64"], validate=True)
        if sha256_file_bytes(data) != binding["archiveSha256"]:
            raise HostFailure("organization seed archive differs from the admitted digest")
        files = {}
        total = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for member in archive:
                name = member.name
                pdf_match = re.fullmatch(r"pdfs/([a-f0-9]{64})\.pdf", name)
                if (not member.isfile() or name in files or (name != "seed.json" and not pdf_match)
                        or not 1 <= member.size <= (4 if name == "seed.json" else 10) * 1024 * 1024):
                    raise HostFailure("organization seed archive has an invalid or repeated member")
                total += member.size
                if total > MIGRATION_REVIEW_TRANSPORT_LIMIT:
                    raise HostFailure("organization seed archive is too large when expanded")
                stream = archive.extractfile(member)
                if stream is None:
                    raise HostFailure("organization seed archive member is unreadable")
                payload = stream.read(member.size + 1)
                if (len(payload) != member.size or
                        sha256_file_bytes(payload) != (pdf_match[1] if pdf_match else binding["seedSha256"]) or
                        (pdf_match and not payload.startswith(b"%PDF-"))):
                    raise HostFailure("organization seed archive member differs from the admitted bytes")
                files[name] = payload
        manifest = json.loads(files.get("seed.json", b""))
        if (not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1
                or manifest.get("operationId") != operation_id or not isinstance(manifest.get("documents"), list)
                or not manifest["documents"]):
            raise HostFailure("organization seed manifest does not describe this operation and its PDFs")
        reviewed = {"seed.json"}
        for document in manifest["documents"]:
            digest = document.get("sha256") if isinstance(document, dict) else None
            if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest) or document.get("file") != f"pdfs/{digest}.pdf":
                raise HostFailure("organization seed archive has an invalid document member reference")
            reviewed.add(document["file"])
        if set(files) != reviewed:
            raise HostFailure("organization seed archive members differ from the admitted inventory")
    except (OSError, ValueError, tarfile.TarError, TypeError) as error:
        raise HostFailure(f"organization seed archive is invalid: {error}") from error

    selected = operation_root / "organization-seed"
    if os.path.lexists(selected):
        info = selected.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != user.pw_uid or stat.S_IMODE(info.st_mode) != 0o700
                or selected.resolve(strict=True) != selected):
            raise HostFailure("existing organization seed directory is unsafe")
        for name, payload in files.items():
            path = selected / name
            info = path.lstat()
            if (path.resolve(strict=True) != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or info.st_uid != user.pw_uid or path.read_bytes() != payload):
                raise HostFailure("existing organization seed differs from the admitted bytes")
        return selected

    temporary = Path(tempfile.mkdtemp(prefix=".organization-seed-", dir=operation_root))
    try:
        (temporary / "pdfs").mkdir(mode=0o700)
        for name, payload in files.items():
            path = temporary / name
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as handle:
                if os.geteuid() == 0:
                    os.fchown(handle.fileno(), user.pw_uid, user.pw_gid)
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
        for directory in (temporary / "pdfs", temporary):
            if os.geteuid() == 0:
                os.chown(directory, user.pw_uid, user.pw_gid)
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        os.rename(temporary, selected)
        fd = os.open(operation_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return selected
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def _effective_migration_reviews(controls: list[dict], receipt_path: Path, current: Optional[dict] = None) -> list[dict]:
    """Submitted reviews may be corrected only before a runner binding exists."""
    receipt = json.loads(_cohort_file(receipt_path)) if receipt_path.exists() else {}
    effective = {}
    for control in controls:
        for kind in ("reviewedStep", "compositionReview", "registryReview"):
            if kind in control:
                binding = control[kind]
                slot = (kind, binding.get("id") if kind == "reviewedStep" else None)
                effective[slot] = {"operationId": control["operationId"], "sourceSha": control["sourceSha"], kind: binding}
    if current is not None:
        for kind in ("reviewedStep", "compositionReview", "registryReview"):
            if kind not in current:
                continue
            binding = current[kind]
            slot = (kind, binding.get("id") if kind == "reviewedStep" else None)
            old = effective.get(slot)
            if old and old[kind] != binding:
                bound = (receipt.get("reviewedSteps", {}).get(binding["id"]) if kind == "reviewedStep" else receipt.get(kind))
                if bound:
                    raise HostFailure("cannot replace a bound migration review")
                if kind == "reviewedStep":
                    candidate = receipt_path.parent / "candidate.db"
                    if os.path.lexists(candidate):
                        _cohort_database_identity(candidate)
                        import sqlite3
                        with sqlite3.connect(f"file:{quote(str(candidate), safe='/')}?mode=ro", uri=True) as database:
                            if database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ikpk_data_migration_history'").fetchone() and database.execute("SELECT 1 FROM ikpk_data_migration_history WHERE step_id=?", (binding["id"],)).fetchone():
                                raise HostFailure("cannot replace a committed migration review")
            effective[slot] = {"operationId": current["operationId"], "sourceSha": current["sourceSha"], kind: binding}
    for (kind, step_id), control in effective.items():
        binding = control[kind]
        bound = receipt.get("reviewedSteps", {}).get(step_id) if kind == "reviewedStep" else receipt.get(kind)
        if bound:
            hash_key = "expectedReviewFileSha256" if kind == "reviewedStep" else "expectedFileSha256"
            digest_key = "expectedPlanDigest" if kind == "reviewedStep" else "expectedContractDigest"
            if bound.get(hash_key) != binding.get(hash_key) or bound.get(digest_key) != binding.get(digest_key):
                raise HostFailure("submitted migration review differs from durable binding")
    return list(effective.values())


def _admit_inherited_seminar_cohort(config: dict[str, Any], old_cms_root: Path) -> Optional[dict]:
    manifest_path = HISTORICAL_REGISTRY_DIRECTORY / 'current.json'
    if not os.path.lexists(manifest_path):
        return None
    environment = _historical_registry_environment(require_cohort=True, config=config)
    manifest_bytes = _cohort_file(manifest_path)
    manifest = json.loads(manifest_bytes)
    if manifest.get('cmsRelease') != str(old_cms_root):
        raise HostFailure('inherited registry does not identify the selected old CMS')
    receipt_path = old_cms_root.parent / 'receipt.json'
    receipt_bytes = _cohort_file(receipt_path)
    if sha256_file_bytes(receipt_bytes) != manifest['receiptSha256']:
        raise HostFailure('inherited receipt differs from the root-sealed cohort')
    prior = json.loads(receipt_bytes)
    if (prior.get('phase') != 'prepared' or prior.get('operationId') != manifest['operationId']
            or prior.get('sourceCommitSha') != manifest['sourceCommit']
            or prior.get('registryBinding', {}).get('registrySha256') != manifest['registrySha256']
            or not isinstance(prior.get('seminarStepHistory'), list) or len(prior['seminarStepHistory']) != 4):
        raise HostFailure('selected cohort lacks sealed seminar step provenance')
    return {'manifestPath': str(manifest_path), 'expectedManifestSha256': sha256_file_bytes(manifest_bytes),
            'receiptPath': str(receipt_path), 'expectedReceiptSha256': manifest['receiptSha256'],
            'registryPath': environment['CONTENT_HISTORICAL_EXCEPTIONS_FILE']}


def _verify_migration_receipt_admission(receipt_path: Path, controls: list[dict], proof: dict, inherited_cohort: Optional[dict] = None) -> None:
    if not receipt_path.exists():
        return
    if receipt_path.is_symlink() or not receipt_path.is_file():
        raise HostFailure("migration receipt is unsafe")
    receipt = json.loads(receipt_path.read_text())
    if receipt.get("inheritedCohort") != inherited_cohort:
        raise HostFailure("migration receipt inherited cohort differs from root admission")
    admitted_steps, composition, registry = {}, None, None
    for control in controls:
        if "registryReview" in control:
            supplied = control["registryReview"]
            approved = json.loads(base64.b64decode(supplied["fileBase64"], validate=True))
            expected = {"reviewFilePath": str(receipt_path.parent / "reviews" / f"registryReview-{supplied['expectedFileSha256']}.json"), "expectedFileSha256": supplied["expectedFileSha256"]}
            if registry and registry != (expected, approved):
                raise HostFailure("journal has conflicting registry admission")
            registry = (expected, approved)
        if "reviewedStep" in control:
            binding = control["reviewedStep"]
            expected = {"reviewFilePath": str(receipt_path.parent / "reviews" / f"reviewedStep-{binding['expectedReviewFileSha256']}.json"),
                "expectedReviewFileSha256": binding["expectedReviewFileSha256"], "expectedPlanDigest": binding["expectedPlanDigest"]}
            if binding["id"] in admitted_steps and admitted_steps[binding["id"]] != expected:
                raise HostFailure("journal has conflicting migration review admission")
            admitted_steps[binding["id"]] = expected
        if "compositionReview" in control:
            binding = control["compositionReview"]
            expected = {"reviewFilePath": str(receipt_path.parent / "reviews" / f"compositionReview-{binding['expectedFileSha256']}.json"),
                "expectedFileSha256": binding["expectedFileSha256"], "expectedContractDigest": binding["expectedContractDigest"]}
            if composition and composition != expected:
                raise HostFailure("journal has conflicting composition admission")
            composition = expected
    if receipt.get("sourceCommitSha") != proof["sourceSha"]:
        raise HostFailure("migration receipt source differs from independent admission")
    for step_id, binding in receipt.get("reviewedSteps", {}).items():
        if admitted_steps.get(step_id) != binding:
            raise HostFailure("migration receipt review differs from root journal admission")
    if receipt.get("registryReview") and (not registry or receipt["registryReview"] != registry[0] or receipt.get("registryBinding") != registry[1]):
        raise HostFailure("migration receipt registry differs from root journal admission")
    if receipt.get("compositionReview") and receipt["compositionReview"] != composition:
        raise HostFailure("migration receipt composition differs from root journal admission")
    if composition:
        contract = json.loads(Path(composition["reviewFilePath"]).read_text())
        if contract.get("proofArtifact") != {"path": str(receipt_path.parents[3] / ".ikpk-seminar-proof.tar.gz"), "sha256": proof["payloadSha256"]} or contract.get("sourceCommitSha") != proof["sourceSha"]:
            raise HostFailure("composition proof differs from independent source/artifact admission")


def _verify_protected_migration_copy(artifact: Path, payload: bytes, dependencies: Path) -> None:
    """Validate immutable inodes as well as exact admitted bytes on every resume."""
    _protected_dependency_path(artifact, directory=True)
    _protected_dependency_path(dependencies, directory=True)
    archive, members = _cms_tar_members(payload)
    try:
        expected_paths = {'node_modules', 'public', 'public/uploads'}
        for member in members:
            relative = Path(member.name)
            expected_paths.add(relative.as_posix())
            expected_paths.update(parent.as_posix() for parent in relative.parents if str(parent) != '.')
            target = artifact / relative
            _protected_dependency_path(target, directory=member.isdir())
            if member.isfile():
                with archive.extractfile(member) as source, target.open('rb') as actual:
                    while True:
                        block = source.read(1024 * 1024)
                        if not block:
                            if actual.read(1):
                                raise HostFailure('protected migration artifact bytes differ from admission')
                            break
                        if actual.read(len(block)) != block:
                            raise HostFailure('protected migration artifact bytes differ from admission')
        for path in artifact.rglob('*'):
            relative = path.relative_to(artifact).as_posix()
            if relative not in expected_paths:
                raise HostFailure('protected migration artifact contains unadmitted files')
            if relative == 'node_modules':
                if not path.is_symlink() or os.readlink(path) != str(dependencies):
                    raise HostFailure('protected migration dependency link differs from admission')
            else:
                _protected_dependency_path(path, directory=path.is_dir())
        if not (artifact / 'node_modules').is_symlink():
            raise HostFailure('protected migration artifact lacks its dependency link')
        if any((artifact / 'public/uploads').iterdir()):
            raise HostFailure('protected migration uploads must remain empty')
    finally:
        archive.close()


def _protected_cms_migration_artifact(config: dict[str, Any], source_root: Path, operation_id: str,
                                      provenance: Optional[dict[str, Any]], dependencies: Path) -> Path:
    """Give the closed runner private root-created code, separate from writable DB/reviews."""
    original = _cms_artifact_path(source_root, operation_id)
    if config.get('profile', 'staging194') not in ('staging194', 'production-paired'):
        return original
    if provenance is None:
        raise HostFailure('protected migration execution requires trusted CI provenance')
    evidence = _trusted_cms_artifact(provenance)
    payload = _cohort_file(source_root / '.ikpk-cms-artifact.tar.gz', maximum=1024 * 1024 * 1024)
    if sha256_file_bytes(payload) != evidence['payloadSha256']:
        raise HostFailure('protected migration archive digest differs from trusted provenance')
    archive, members = _cms_tar_members(payload)
    try:
        runner_member = next((member for member in members if member.name == 'scripts/run-data-migrations.mjs'), None)
        if runner_member is None or not runner_member.isfile():
            raise HostFailure('admitted CMS archive lacks a migration runner')
        runner_bytes = archive.extractfile(runner_member).read()
        if b'ROOT_SEALED_DEPENDENCIES_VERSION = 3' not in runner_bytes:
            return original
        source_sha = provenance.get('sourceSha')
        RehearsalState._validate_identity(operation_id)
        if not isinstance(source_sha, str) or not SHA_RE.fullmatch(source_sha) or source_root.name != f'{source_sha}-{operation_id}':
            raise HostFailure('protected migration source/operation identity differs')
        root = Path(config['releaseRoot']).resolve(strict=True).parent / 'migration-code'
        _protected_dependency_path(root.parent, directory=True)
        root.mkdir(mode=0o755, exist_ok=True)
        _protected_dependency_path(root, directory=True)
        os.chmod(root, 0o755)
        _protected_dependency_path(dependencies, directory=True)
        generation = root / f'{source_sha}-{operation_id}-{evidence["payloadSha256"][:16]}'
        artifact = generation / 'cms-artifact'
        identity = {'version': 1, 'sourceSha': source_sha, 'operationId': operation_id,
                    'payloadSha256': evidence['payloadSha256'], 'dependencies': str(dependencies)}
        if os.path.lexists(generation):
            _protected_dependency_path(generation, directory=True)
            _protected_dependency_path(generation / '.complete', directory=False)
            if json.loads(_cohort_file(generation / '.complete')) != identity:
                raise HostFailure('protected migration generation identity differs')
            _verify_protected_migration_copy(artifact, payload, dependencies)
            return artifact
        temporary = Path(tempfile.mkdtemp(prefix='.migration-code-', dir=root))
        try:
            copy = temporary / 'cms-artifact'; copy.mkdir(mode=0o700)
            for member in members:
                target = copy / member.name
                if member.isdir():
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                with archive.extractfile(member) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output, 1024 * 1024)
                    os.fchmod(output.fileno(), 0o555 if member.mode & 0o111 else 0o444)
                    output.flush(); os.fsync(output.fileno())
            (copy / 'public/uploads').mkdir(mode=0o555, parents=True, exist_ok=True)
            (copy / 'node_modules').symlink_to(dependencies, target_is_directory=True)
            _registry_write(temporary / '.complete', (json.dumps(identity, sort_keys=True) + '\n').encode())
            for directory in sorted((path for path in copy.rglob('*') if path.is_dir() and not path.is_symlink()),
                                    key=lambda path: len(path.parts), reverse=True) + [copy, temporary]:
                os.chmod(directory, 0o555)
                fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                try: os.fsync(fd)
                finally: os.close(fd)
            _verify_protected_migration_copy(copy, payload, dependencies)
            os.rename(temporary, generation)
            fd = os.open(root, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
            try: os.fsync(fd)
            finally: os.close(fd)
        except Exception:
            if temporary.exists():
                for path in [temporary, *temporary.rglob('*')]:
                    if path.is_dir() and not path.is_symlink(): os.chmod(path, 0o700)
                shutil.rmtree(temporary)
            raise
        _verify_protected_migration_copy(artifact, payload, dependencies)
        return artifact
    finally:
        archive.close()


def _latest_migration_pause(rows: list[dict]) -> dict:
    if (len(rows) < 2 or rows[-1].get("record") != "migration-pause-sealed"
            or rows[-2].get("record") != "migration-attempt-started"
            or not isinstance(rows[-1].get("attempt"), str)
            or not re.fullmatch(r"[a-f0-9]{32}", rows[-1]["attempt"])
            or rows[-1].get("attempt") != rows[-2].get("attempt")):
        raise HostFailure("migration has no current sealed pause")
    return rows[-1]


@contextmanager
def _migration_export_lock(root: Path):
    """Cooperate with the runner's O_EXCL PID lock, including orphaned runners."""
    directory = _open_directory_without_symlinks(root)
    name = "candidate.db.migration-lock"
    token = f"{os.getpid()}:{uuid.uuid4()}\n".encode()
    fd = None
    try:
        try:
            fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=directory)
        except FileExistsError as error:
            raise HostFailure("migration runner lock exists; inspect or retry after runner exits") from error
        if os.write(fd, token) != len(token):
            raise HostFailure("migration runner lock could not be written")
        os.fsync(fd)
        def verify_lock() -> None:
            try:
                held = os.fstat(fd)
                named = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if ((held.st_dev, held.st_ino, held.st_nlink) != (named.st_dev, named.st_ino, 1)
                        or os.pread(fd, len(token) + 1, 0) != token):
                    raise HostFailure("migration runner lock changed during capture")
            except OSError as error:
                raise HostFailure("migration runner lock disappeared during capture") from error
        yield verify_lock
        verify_lock()
    finally:
        if fd is not None:
            held = os.fstat(fd)
            try:
                named = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if (held.st_dev, held.st_ino) == (named.st_dev, named.st_ino):
                    os.unlink(name, dir_fd=directory)
            finally:
                os.close(fd)
        os.close(directory)


def _capture_migration_source(config: dict[str, Any], receipt: dict) -> dict[str, bytes]:
    """Capture the runner's exact live source and sidecars, never a SQLite backup."""
    live = Path(config["cmsDatabase"])
    if (not live.is_absolute() or str(live) != os.path.normpath(str(live))
            or receipt.get("sourceDbPath") != str(live)):
        raise HostFailure("migration receipt source differs from configured database")
    source_receipt = receipt.get("source")
    expected = source_receipt.get("sourceFileFingerprint") if isinstance(source_receipt, dict) else None
    if not isinstance(expected, str) or not SHA256_RE.fullmatch(expected):
        raise HostFailure("migration receipt has no source file fingerprint")
    def verify_quiescent() -> None:
        _verify_fence(config)
        for unit in config.get("writerUnits", []):
            status = run(["/usr/bin/systemctl", "is-active", unit], check=False)
            if status.returncode == 0 or status.stdout.strip() not in ("inactive", "failed"):
                raise HostFailure("migration source writer unit is not stopped")
        _assert_no_database_handles(live)
    verify_quiescent()
    directory = _open_directory_without_symlinks(live.parent)
    identities = {}
    data = {}
    absent = set()
    try:
        for suffix in ("", "-wal", "-shm", "-journal"):
            name = live.name + suffix
            try:
                before = os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                if not suffix:
                    raise HostFailure("migration source database is missing")
                absent.add(name)
                continue
            if suffix == "-journal":
                raise HostFailure("migration source has a rollback journal")
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                raise HostFailure("migration source component is unsafe")
            fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0), dir_fd=directory)
            try:
                opened = os.fstat(fd)
                if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1
                        or (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino)):
                    raise HostFailure("migration source changed during open")
                with os.fdopen(fd, "rb", closefd=False) as source:
                    payload = source.read()
                after = os.fstat(fd)
                named = os.stat(name, dir_fd=directory, follow_symlinks=False)
                def fields(info):
                    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                            info.st_ctime_ns, info.st_nlink, info.st_mode, info.st_uid, info.st_gid)
                if fields(opened) != fields(after) or fields(after) != fields(named):
                    raise HostFailure("migration source changed during capture")
                identities[name] = fields(after)
                data["source/" + name] = payload
            finally:
                os.close(fd)
        entries = []
        for name in (live.name, live.name + "-wal"):
            raw = data.get("source/" + name)
            entries.append({"file": name, "absent": True} if raw is None else
                           {"file": name, "sha256": hashlib.sha256(raw).hexdigest()})
        actual = hashlib.sha256(json.dumps(entries, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
        if actual != expected:
            raise HostFailure("migration source database or WAL differs from receipt")
        for name, expected_info in identities.items():
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            current = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                       info.st_ctime_ns, info.st_nlink, info.st_mode, info.st_uid, info.st_gid)
            if current != expected_info:
                raise HostFailure("migration source changed before capture completed")
        for name in absent:
            try:
                os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise HostFailure("migration source sidecar appeared during capture")
        check = _open_directory_without_symlinks(live.parent)
        try:
            if (os.fstat(check).st_dev, os.fstat(check).st_ino) != (os.fstat(directory).st_dev, os.fstat(directory).st_ino):
                raise HostFailure("migration source directory changed during capture")
        finally:
            os.close(check)
        verify_quiescent()
        return data
    except OSError as error:
        raise HostFailure("cannot safely capture migration source") from error
    finally:
        os.close(directory)


def _capture_migration_pause(root: Path, operation_id: str, source_sha: str, *, include_bytes: bool = False, cms_uid: Optional[int] = None, config: Optional[dict] = None) -> dict:
    """Read only the fixed, receipt-bound private files through pinned directory descriptors."""
    _assert_no_database_handles(root / "candidate.db")
    root_fd = _open_directory_without_symlinks(root)
    snap_fd = None
    cms_uid = os.getuid() if cms_uid is None else cms_uid
    try:
        root_info = os.fstat(root_fd)
        if root_info.st_uid != cms_uid or stat.S_IMODE(root_info.st_mode) & 0o077:
            raise HostFailure("migration directory has unsafe owner or mode")
        for suffix in ("-wal", "-shm", "-journal"):
            try:
                os.stat("candidate.db" + suffix, dir_fd=root_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise HostFailure("migration candidate has a SQLite sidecar")
        snap_fd = os.open("stage-snapshots", os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0), dir_fd=root_fd)
        snap_info = os.fstat(snap_fd)
        if snap_info.st_uid != cms_uid or stat.S_IMODE(snap_info.st_mode) & 0o077:
            raise HostFailure("snapshot directory has unsafe owner or mode")
        identities = []
        def read_regular(directory: int, name: str) -> bytes:
            before = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != cms_uid
                    or stat.S_IMODE(before.st_mode) & 0o077):
                raise HostFailure("migration file is unsafe")
            fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0), dir_fd=directory)
            try:
                opened = os.fstat(fd)
                if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or opened.st_uid != cms_uid
                        or stat.S_IMODE(opened.st_mode) & 0o077
                        or (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino)):
                    raise HostFailure("migration file changed during open")
                with os.fdopen(fd, "rb", closefd=False) as f:
                    content = f.read()
                after = os.fstat(fd)
                named = os.stat(name, dir_fd=directory, follow_symlinks=False)
                fields = lambda x: (x.st_dev, x.st_ino, x.st_size, x.st_mtime_ns, x.st_ctime_ns, x.st_nlink, x.st_mode)
                if fields(opened) != fields(after) or fields(after) != fields(named):
                    raise HostFailure("migration file changed during capture")
                identities.append((directory, name, fields(after)))
                return content
            finally:
                os.close(fd)
        data = {"candidate.db": read_regular(root_fd, "candidate.db"), "receipt.json": read_regular(root_fd, "receipt.json")}
        try:
            receipt = json.loads(data["receipt.json"])
            snapshots = receipt["stageSnapshots"]
            if (receipt["operationId"] != operation_id or receipt["sourceCommitSha"] != source_sha
                    or receipt.get("candidateDbPath") != str(root / "candidate.db")
                    or receipt.get("stageSnapshotDir") != str(root / "stage-snapshots")
                    or receipt.get("pendingSnapshotStep") or not isinstance(snapshots, dict)):
                raise ValueError()
            names = set()
            for stage, info in snapshots.items():
                if not isinstance(stage, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", stage):
                    raise ValueError()
                name = f"{operation_id}.{stage}.db"
                if not isinstance(info, dict) or info.get("path") != str(root / "stage-snapshots" / name):
                    raise ValueError()
                names.add(name)
            if set(os.listdir(snap_fd)) != names:
                raise ValueError()
            for name in sorted(names):
                raw = read_regular(snap_fd, name)
                data["stage-snapshots/" + name] = raw
                stage = name[len(operation_id) + 1:-3]
                fingerprint = hashlib.sha256(json.dumps([hashlib.sha256(raw).hexdigest(), None], separators=(",", ":")).encode()).hexdigest()
                if snapshots[stage].get("snapshotFingerprint") != fingerprint:
                    raise HostFailure("stage snapshot fingerprint differs from receipt")
        except (ValueError, KeyError, TypeError) as error:
            raise HostFailure("migration receipt or snapshot set is invalid") from error
        # Verify that every ancestor still resolves to the pinned directories.
        check_fd = _open_directory_without_symlinks(root)
        try:
            if (os.fstat(check_fd).st_dev, os.fstat(check_fd).st_ino) != (os.fstat(root_fd).st_dev, os.fstat(root_fd).st_ino):
                raise HostFailure("migration directory changed during capture")
            named = os.stat("stage-snapshots", dir_fd=root_fd, follow_symlinks=False)
            if (named.st_dev, named.st_ino) != (os.fstat(snap_fd).st_dev, os.fstat(snap_fd).st_ino):
                raise HostFailure("snapshot directory changed during capture")
        finally:
            os.close(check_fd)
        for suffix in ("-wal", "-shm", "-journal"):
            try:
                os.stat("candidate.db" + suffix, dir_fd=root_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise HostFailure("migration candidate gained a SQLite sidecar")
        if set(os.listdir(snap_fd)) != names:
            raise HostFailure("snapshot directory changed during capture")
        if config is not None:
            data.update(_capture_migration_source(config, receipt))
        for directory, name, expected in identities:
            current = os.stat(name, dir_fd=directory, follow_symlinks=False)
            actual = (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns,
                      current.st_ctime_ns, current.st_nlink, current.st_mode)
            if actual != expected:
                raise HostFailure("migration file changed before capture completed")
        _assert_no_database_handles(root / "candidate.db")
        result = {"files": {name: hashlib.sha256(raw).hexdigest() for name, raw in data.items()}}
        if include_bytes:
            result["bytes"] = data
        return result
    except OSError as error:
        raise HostFailure("cannot securely capture migration pause") from error
    finally:
        if snap_fd is not None:
            os.close(snap_fd)
        os.close(root_fd)


def _verify_prepared_organization_seed(config: dict[str, Any], artifact: Path, dependencies: Path,
                                       candidate: Path, receipt: Path, operation_id: str,
                                       seed_dir: Path, seed_sha: str, vault: Path) -> dict[str, Any]:
    candidate_digest = sha256_file(candidate)
    result = _run_as_cms(
        config, artifact, [config.get("nodeBinary", "/usr/bin/node"),
                           str(artifact / "scripts/run-data-migrations.mjs"), "verify-organization-seed",
                           "--operation-id", operation_id, "--candidate-db", str(candidate),
                           "--artifact-dir", str(artifact), "--receipt", str(receipt)],
        timeout=300, read_only_path=[artifact, dependencies, seed_dir, vault, candidate, receipt],
        environment={"IKPK_PRIVATE_DOCUMENTS_ROOT": str(vault)},
    )
    try:
        proof = json.loads(result)
    except ValueError as error:
        raise HostFailure("prepared organization seed auditor returned invalid JSON") from error
    if (not isinstance(proof, dict) or proof.get("passed") is not True
            or proof.get("operationId") != operation_id or proof.get("seedSha256") != seed_sha
            or proof.get("candidateDatabaseSha256") != candidate_digest
            or sha256_file(candidate) != candidate_digest):
        raise HostFailure("prepared organization seed audit differs from the admitted operation or database")
    return {key: proof[key] for key in ("passed", "operationId", "seedSha256", "candidateDatabaseSha256")}


def _install_migrated_database(config: dict[str, Any], source_root: Path, operation_id: str,
                               old_cms_root: Path, *, review_controls: Optional[list[dict]] = None,
                               provenance: Optional[dict] = None, current_review: Optional[dict] = None,
                               inherited_cohort: Optional[dict] = None, inherited_result: Optional[dict] = None,
                               organization_seed: Optional[dict] = None) -> tuple[Path, Path, str] | dict:
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    _source, artifact_dir, dependencies = _validate_prepared_cms_candidate(config, source_root, operation_id, provenance)
    operation_root = artifact_dir.parent
    if operation_root.is_symlink() or not operation_root.is_dir():
        raise HostFailure("prepared CMS migration directory is missing or unsafe")
    user = pwd.getpwnam(config["cmsUser"])
    if operation_root.parent.is_symlink() or operation_root.parent.parent.is_symlink():
        raise HostFailure("migration work directory contains a symlink")
    candidate = operation_root / "candidate.db"
    receipt = operation_root / "receipt.json"
    execution_artifact = _protected_cms_migration_artifact(config, source_root, operation_id, provenance, dependencies)
    reviewed = (execution_artifact / "scripts/verify-seminar-proof-artifact.py").is_file()
    controls = review_controls or []
    if reviewed:
        proof = _verify_seminar_proof(source_root, provenance or {})
        if os.path.lexists(candidate) != os.path.lexists(receipt):
            raise HostFailure("CMS migration candidate and receipt must resume together")
        _verify_migration_receipt_admission(receipt, controls, proof, inherited_cohort)
    elif any(os.path.lexists(path) for path in (candidate, receipt)):
        raise HostFailure("CMS migration candidate already exists; inspect the operation before retrying")
    _ensure_empty_candidate_upload_directory(config, artifact_dir)
    runner = execution_artifact / "scripts/run-data-migrations.mjs"
    common = ["--operation-id", operation_id, "--source-db", str(live), "--source-cms-root", str(old_cms_root),
              "--candidate-db", str(candidate), "--artifact-dir", str(execution_artifact), "--receipt", str(receipt)]
    if reviewed:
        snapshots = operation_root / "stage-snapshots"
        _ensure_cms_private_directory(operation_root, user, 'stage-snapshots')
        common += ["--stage-snapshot-dir", str(snapshots), "--source-commit-sha", proof["sourceSha"]]
        if inherited_cohort is not None:
            common += ["--inherited-cohort-b64", base64.b64encode(json.dumps(inherited_cohort, separators=(",", ":")).encode()).decode(),
                       "--proof-artifact-sha256", proof["payloadSha256"]]
        if current_review is not None:
            common += _migration_review_arguments(config, operation_root, operation_id, proof["sourceSha"], current_review)
    read_only_paths = [execution_artifact, dependencies]
    extra = {}
    if organization_seed:
        seed_dir = operation_root / "organization-seed"
        seed_sha = organization_seed["seedSha256"]
        if (seed_dir.is_symlink() or not seed_dir.is_dir() or (seed_dir / "seed.json").is_symlink()
                or sha256_file(seed_dir / "seed.json") != seed_sha):
            raise HostFailure("stored organization seed differs from the admitted manifest")
        common += ["--organization-seed-dir", str(seed_dir), "--organization-seed-sha256", seed_sha]
        read_only_paths.append(seed_dir)
        extra["environment"] = {"IKPK_PRIVATE_DOCUMENTS_ROOT": str(live.parent / LIVE_DIRECTORY)}
    prepared = _run_as_cms(config, execution_artifact, [config.get("nodeBinary", "/usr/bin/node"), str(runner), "prepare", *common], timeout=3600, read_only_path=read_only_paths, **extra)
    try:
        preparation = json.loads(prepared)
    except ValueError as error:
        if reviewed or (execution_artifact / "src/api/course-group/content-types/course-group/schema.json").exists():
            raise HostFailure("migration prepare returned malformed JSON") from error
        preparation = {}
    audit_binding = preparation.get("programSchemaAuditBindings")
    if audit_binding is not None:
        if (not isinstance(audit_binding, dict)
                or audit_binding.get("operationId") != operation_id
                or audit_binding.get("sourceDbPath") != str(live)
                or audit_binding.get("candidateDbPath") != str(candidate)
                or audit_binding.get("sourceSha256") != sha256_file(live)
                or audit_binding.get("candidateSha256") != sha256_file(candidate)
                or audit_binding.get("planSha256") != sha256_file(execution_artifact / "database/migrations/plan.json")):
            raise HostFailure("program schema audit binding differs from the admitted operation or database")
        if not reviewed or inherited_cohort is None:
            raise HostFailure("program schema normalization requires an admitted inherited cohort")
    if reviewed:
        _verify_migration_receipt_admission(receipt, controls, proof, inherited_cohort)
        if inherited_cohort is not None and preparation.get("phase") == "prepared":
            result = preparation.get("inheritedCohortResult")
            if not isinstance(result, dict) or not isinstance(inherited_result, dict) or result.get("receiptSha256") != sha256_file(receipt):
                raise HostFailure("inherited cohort runner result does not seal the exact receipt")
            binding = result.get("binding")
            if audit_binding is not None and (not isinstance(binding, dict)
                    or binding.get("candidateDatabaseSha256") != audit_binding.get("candidateSha256")):
                raise HostFailure("program schema audit candidate differs from the admitted cohort")
            prior = json.loads(_cohort_file(Path(inherited_cohort["manifestPath"])))
            if (not isinstance(binding, dict) or binding.get("operationId") != operation_id
                    or binding.get("sourceCommit") != proof["sourceSha"]
                    or binding.get("proofArtifactSha256") != proof["payloadSha256"]
                    or binding.get("registrySha256") != prior["registrySha256"]
                    or binding.get("registryPath") != inherited_cohort["registryPath"]
                    or binding.get("migrationPlanDigest") != sha256_file(execution_artifact / "database/migrations/plan.json")
                    or binding.get("candidateDatabaseSha256") != sha256_file(candidate)):
                raise HostFailure("inherited cohort runner binding differs from root admission")
            inherited_result.update({"binding": binding, "receiptSha256": result["receiptSha256"],
                "receiptPath": str(receipt), "registryPath": inherited_cohort["registryPath"]})
        if (preparation.get("waitingForReview") or preparation.get("waitingForCompositionReview")
                or preparation.get("waitingForRegistryBinding") or preparation.get("pausedAfterStage")):
            return {"migrationPaused": True, "migration": preparation, "stageSnapshotDir": str(snapshots), "receiptPath": str(receipt),
                    "proofArtifactPath": str(source_root / ".ikpk-seminar-proof.tar.gz")}
    status = _run_as_cms(config, execution_artifact, [config.get("nodeBinary", "/usr/bin/node"), str(runner), "status",
        "--operation-id", operation_id, "--candidate-db", str(candidate), "--receipt", str(receipt)], timeout=300)
    try:
        report = json.loads(status)
    except ValueError as error:
        raise HostFailure("migration runner returned malformed status JSON") from error
    if report.get("phase") != "prepared" or report.get("passed") is False:
        raise HostFailure("CMS migration prepare/audit did not pass")
    if organization_seed:
        organization = json.loads(_cohort_file(receipt)).get("organizationSeed")
        recorded = organization.get("binding") if isinstance(organization, dict) else None
        if (not isinstance(recorded, dict) or recorded.get("operationId") != operation_id
                or recorded.get("seedSha256") != organization_seed["seedSha256"]):
            raise HostFailure("CMS migration receipt did not bind the admitted organization seed")
    uploads_root = _configure_candidate_uploads(config, artifact_dir)
    import sqlite3
    _assert_no_database_handles(candidate)
    database = sqlite3.connect(str(candidate), timeout=10)
    try:
        checkpoint = database.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if checkpoint is None or checkpoint[0] != 0 or (checkpoint[1] >= 0 and checkpoint[1] != checkpoint[2]):
            raise HostFailure("migrated candidate WAL checkpoint is busy or incomplete")
    finally:
        database.close()
    _assert_no_database_handles(candidate)
    if organization_seed:
        audit = _verify_prepared_organization_seed(config, execution_artifact, dependencies, candidate, receipt,
                                                   operation_id, seed_dir, seed_sha, live.parent / LIVE_DIRECTORY)
        if inherited_cohort is not None:
            inherited_result["organizationAudit"] = audit
    return candidate, artifact_dir, _cms_payload_sha256(artifact_dir, uploads_root, dependencies)


def _activate_cms(config: dict[str, Any], cms_release: Path, candidate_db: Path,
                  capture: Path, source_root: Optional[Path] = None,
                  source_sha: Optional[str] = None,
                  site_workspace: Optional[Path] = None,
                  cms_artifact: Optional[dict[str, Any]] = None,
                  state: Optional[RehearsalState] = None, operation_id: Optional[str] = None,
                  cohort_admission: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    admitted = {}
    if config.get("profile", "staging194") in ("staging194", "production-paired"):
        if source_root is None or cms_artifact is None:
            raise HostFailure("paired CMS activation lacks its journal-bound CI artifact identity")
        try:
            admitted = json.loads((source_root / ".ikpk-rehearsal-ci.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("paired CMS activation lacks admitted source provenance") from error
        if _trusted_cms_artifact(admitted) != cms_artifact:
            raise HostFailure("paired CMS activation artifact identity differs from the operation journal")
        _verify_cms_artifact_bytes(source_root, cms_release, cms_artifact,
            allow_runtime_updater=True, cms_uid=pwd.getpwnam(config["cmsUser"]).pw_uid)
    staging_workspace = None
    if config.get("profile", "staging194") == "staging194":
        if source_root is None or source_sha is None or not SHA_RE.fullmatch(source_sha):
            raise HostFailure("staging194 CMS activation lacks its admitted source workspace")
        staging_workspace = (site_workspace or source_root).absolute()
        _preflight_staging194_source(config, staging_workspace, source_sha)
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    _assert_no_database_handles(live)
    needs_cohort = bool(admitted.get('seminarProofArtifact')) or (source_root is not None and (source_root / 'web/scripts/lib/historical-exceptions.ts').is_file())
    cohort_intent = None
    if needs_cohort or cohort_admission is not None:
        if config.get('profile', 'staging194') not in ('staging194', 'production-paired'):
            raise HostFailure('historical cohort activation requires the paired host lifecycle')
        if state is None or operation_id is None or cohort_admission is None or cms_artifact is None:
            raise HostFailure('historical migration requires independently admitted cohort activation')
        if admitted.get('seminarProofArtifact', {}).get('payloadSha256') != cohort_admission.get('binding', {}).get('proofArtifactSha256'):
            raise HostFailure('historical cohort proof differs from admitted CI source')
        with _verify_candidate_capture(config, source_root, capture, candidate_db, cohort_admission['binding'], admitted) as capture_proof:
            cohort_intent = _prepare_historical_cohort(config, state, operation_id, source_sha,
                cms_release, candidate_db, cms_artifact, cohort_admission,
                **({"target_projection": capture_proof["targetProjection"]}
                   if config.get("profile") == "production-paired" else {}))
            if (_candidate_capture_identity(candidate_db, capture_proof['databaseSha256']) != capture_proof['database']
                    or sha256_file(capture_proof['sealedDatabase']) != capture_proof['databaseSha256']):
                raise HostFailure('candidate changed after capture verification')
            _copy_atomic(capture_proof['sealedDatabase'], live)
            if (sha256_file(live) != capture_proof['databaseSha256']
                    or _candidate_capture_identity(candidate_db, capture_proof['databaseSha256']) != capture_proof['database']):
                raise HostFailure('candidate or live database changed during cohort copy; recover before retrying')
    else:
        _copy_atomic(candidate_db, live)
    _switch_pointer(Path(config["currentCms"]), cms_release, Path(config["releaseRoot"]))
    if cohort_intent is not None:
        _commit_historical_cohort(config, state, cohort_intent)
    if config.get("profile") == "production-paired":
        if source_root is None or source_sha is None or not SHA_RE.fullmatch(source_sha):
            raise HostFailure("paired CMS activation lacks its admitted source workspace")
        workspace = site_workspace.resolve(strict=True) if site_workspace else None
        if workspace is None or not workspace.is_relative_to(PRODUCTION_PAIRED_WORKSPACE_ROOT):
            raise HostFailure("paired CMS activation lacks its service-writable site workspace")
        if any(not (workspace / part).is_file() for part in ("cms/package.json", "web/package.json")):
            raise HostFailure("paired CMS source workspace is incomplete")
        payment_endpoint = config.get("paymentEndpointProd")
        chat_loader = config.get("chatLoaderSrc")
        if payment_endpoint != INITIAL_PROD_PAYMENT_ENDPOINT or not isinstance(chat_loader, str) or not chat_loader.startswith("https://"):
            raise HostFailure("paired CMS activation lacks the validated production site build settings")
        _write_paired_cms_source_env(config, {
            "IKPK_BUILD_WORKSPACE": str(workspace), "IKPK_INSTALLED_COMMIT": source_sha,
            "INITIAL_PROD_PROFILE": "1", "DEPLOY_MODE": "prod", "PAYMENT_ROLE": "prod",
            "PAYMENT_ENDPOINT_PROD": payment_endpoint, "DEMO_FORMS": None,
            "CHAT_LOADER_SRC": chat_loader, "CHAT_OFFLINE_MESSAGE": None})
    elif staging_workspace is not None:
        _write_staging194_cms_source_env(config, {
            "IKPK_BUILD_WORKSPACE": str(staging_workspace), "IKPK_INSTALLED_COMMIT": source_sha})
    run(["/usr/bin/systemctl", "start", config["cmsUnit"]], timeout=120)
    _wait_health(config["cmsHealthUrl"])
    if staging_workspace is not None:
        _assert_staging194_process_source_env(config, {
            "IKPK_BUILD_WORKSPACE": str(staging_workspace), "IKPK_INSTALLED_COMMIT": source_sha})
    proof = _database_process_proof(_service_pid(config["cmsUnit"]), live)
    inventory = json.loads((capture / "media-manifest.json").read_text(encoding="utf-8")).get("media")
    if not isinstance(inventory, list) or not inventory:
        raise HostFailure("sealed CMS capture has no media entries for a runtime media probe")
    upload = next((item for item in inventory if isinstance(item, dict)
                   and isinstance(item.get("url"), str) and item["url"].startswith("/uploads/")), None)
    if upload is None:
        raise HostFailure("sealed CMS media inventory has no /uploads/ entry for a runtime media probe")
    media_url = upload["url"]
    media_path = upload.get("originalName")
    if not isinstance(media_path, str) or not media_path:
        raise HostFailure("sealed CMS media inventory has an invalid /uploads/ entry for a runtime media probe")
    relative = Path(media_path)
    if (media_url != "/uploads/" + media_path or relative.is_absolute()
            or relative.as_posix() != media_path or any(part in ("", ".", "..") for part in relative.parts)):
        raise HostFailure("sealed CMS media inventory has an invalid /uploads/ entry for a runtime media probe")
    from urllib.parse import quote
    health_suffix = "/_health"
    if not config["cmsHealthUrl"].endswith(health_suffix):
        raise HostFailure("configured CMS health URL cannot bind the runtime media probe")
    probe_url = config["cmsHealthUrl"][:-len(health_suffix)] + quote(media_url, safe="/")
    media_probe = run(["/usr/bin/curl", "--fail", "--silent", "--show-error", "--output", "/dev/null",
                       "--max-time", "15", probe_url],
                      timeout=20, check=False)
    if media_probe.returncode:
        raise HostFailure("CMS did not serve the captured original media file after activation")
    return proof


# Historical registry is the commit marker of the selected CMS/database cohort.
HISTORICAL_REGISTRY_DIRECTORY = Path('/etc/ikpk-cms/seminar-history')


def _cohort_file(path: Path, *, maximum: int = 20 * 1024 * 1024) -> bytes:
    """Read one canonical, non-aliased file without following a last-minute link."""
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise HostFailure('cohort input path is not canonical')
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > maximum:
            raise HostFailure('cohort input must be a bounded single-link regular file')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            data = stream.read(maximum + 1)
        after = os.fstat(fd)
        if (len(data) > maximum or (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
                != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)):
            raise HostFailure('cohort input changed while reading')
        return data
    finally:
        os.close(fd)


def _registry_write(path: Path, data: bytes) -> None:
    # Caller holds the publication lock; parent was checked as root-only writable.
    fd, temporary = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(data)
            os.fchmod(output.fileno(), 0o444)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def _cohort_database_identity(path: Path) -> dict[str, Any]:
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise HostFailure('cohort database path is not canonical')
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise HostFailure('cohort database is not a single-link regular file')
    # Inode binds the selected database across legitimate editorial writes. A
    # content hash here would invalidate the registry on the first CMS save.
    return {'path': str(path), 'device': info.st_dev, 'inode': info.st_ino}


def _validate_registry_cohort(manifest: dict[str, Any], *, config: Optional[dict[str, Any]] = None) -> None:
    if (manifest.get('version') != 2 or not isinstance(manifest.get('operationId'), str)
            or any(not SHA256_RE.fullmatch(str(manifest.get(key, ''))) for key in
                   ('candidateDatabaseSha256', 'receiptSha256', 'cmsArtifactSha256', 'cmsArtifactPayloadSha256', 'proofArtifactSha256'))
            or not isinstance(manifest.get('cmsPointer'), str) or not isinstance(manifest.get('cmsRelease'), str)
            or not isinstance(manifest.get('database'), dict)):
        raise HostFailure('registry has no sealed CMS/database cohort')
    RehearsalState._validate_identity(manifest['operationId'])
    pointer, release = Path(manifest['cmsPointer']), Path(manifest['cmsRelease'])
    database = manifest['database']
    if (not pointer.is_absolute() or not release.is_absolute()
            or str(_current_target(pointer)) != str(release)
            or not isinstance(database.get('path'), str)
            or _cohort_database_identity(Path(database['path'])) != database):
        raise HostFailure('registry does not identify the selected CMS/database cohort')
    if config is not None and (str(pointer) != config['currentCms'] or database['path'] != str(Path(config['cmsDatabase']).resolve(strict=True))):
        raise HostFailure('registry cohort differs from configured CMS/database')


def _sqlite_logical_digest(path: Path) -> str:
    """Hash logical SQLite schema and type-tagged cell bytes, including hidden row identities."""
    import sqlite3
    import struct
    if path.is_symlink() or path.resolve(strict=True) != path:
        raise HostFailure("migration comparison database path is not canonical")
    connection = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    digest = hashlib.sha256()

    def framed(tag, value):
        digest.update(tag)
        digest.update(len(value).to_bytes(8, "big"))
        digest.update(value)

    def row(values):
        framed(b"R", len(values).to_bytes(8, "big"))
        for cell in values:
            if cell is None:
                framed(b"N", b"")
            elif type(cell) is int:
                framed(b"I", cell.to_bytes(8, "big", signed=True))
            elif type(cell) is float:
                framed(b"F", struct.pack(">d", cell))
            elif isinstance(cell, str):
                framed(b"T", cell.encode("utf-8"))
            elif isinstance(cell, bytes):
                framed(b"B", cell)
            else:
                raise HostFailure("SQLite comparison encountered an unsupported cell type")

    def quote_identifier(value):
        return '"' + value.replace('"', '""') + '"'

    try:
        connection.execute("PRAGMA query_only=ON")
        for name in ("user_version", "application_id"):
            row(connection.execute(f"PRAGMA {name}").fetchone())
        for definition in connection.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name"):
            row(definition)
        tables = sorted(connection.execute("PRAGMA main.table_list").fetchall(), key=lambda entry: entry[1])
        names = {entry[1] for entry in tables}
        declared = {row[0] for row in connection.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if not tables or not declared.issubset(names):
            raise HostFailure("SQLite comparison cannot enumerate the complete table inventory")
        for _, name, kind, _, without_rowid, _ in tables:
            if name == "sqlite_schema" or kind == "view":
                continue
            if kind not in ("table", "shadow"):
                raise HostFailure("SQLite comparison cannot establish physical identities for a virtual table")
            framed(b"D", name.encode("utf-8"))
            columns = connection.execute("SELECT name,pk FROM pragma_table_xinfo(?)", (name,)).fetchall()
            table = quote_identifier(name)
            if without_rowid:
                primary = [quote_identifier(column) for column, ordinal in sorted(columns, key=lambda pair: pair[1]) if ordinal]
                if not primary:
                    raise HostFailure("SQLite comparison has an unrecognized WITHOUT ROWID table")
                rows = connection.execute(f"SELECT * FROM {table} ORDER BY {','.join(primary)}")
            else:
                declared = {column.lower() for column, _ in columns}
                hidden = next((alias for alias in ("rowid", "_rowid_", "oid") if alias not in declared), None)
                if hidden is None:
                    raise HostFailure("SQLite comparison cannot safely address a hidden rowid")
                rows = connection.execute(f"SELECT {hidden},* FROM {table} ORDER BY {hidden}")
            for values in rows:
                row(values)
    except (sqlite3.Error, UnicodeError) as error:
        raise HostFailure("cannot read all audited SQLite tables and rows") from error
    finally:
        connection.close()
    return digest.hexdigest()


def _audited_public_sqlite(path: Path) -> dict[str, list]:
    """Read the v2 public identity and document graph directly, independently of web capture."""
    import sqlite3
    database = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    database.row_factory = sqlite3.Row
    names = {
        "institutes": "institutes", "course-groups": "course_groups", "seminars": "seminars",
        "teachers": "teachers", "articles": "articles", "schedule-entries": "schedule_entries",
        "news-items": "news_items", "promotions": "promotions", "pages": "pages",
        "video-playlists": "video_playlists",
    }
    booleans = {"issuer_unknown", "includes_completed_level", "completion_required", "hours_may_vary",
                "document_type_unspecified", "document_on_template", "international"}
    components = {
        "documents": ("seminar.document-record", "components_seminar_document_records"),
        "training_registries": ("seminar.registry-fact", "components_seminar_registry_facts"),
        "nmo": ("seminar.nmo-fact", "components_seminar_nmo_facts"),
        "registry": ("seminar.registry-fact", "components_seminar_registry_facts"),
    }

    def component_graph(parent, field, link_table):
        component_type, table = components[field]
        links = database.execute(
            f'SELECT component_type,cmp_id FROM {link_table} WHERE entity_id=? AND field=? ORDER BY "order",cmp_id',
            (parent, field),
        ).fetchall()
        result = []
        for link_type, link_id in links:
            if link_type != component_type:
                raise HostFailure("audited publication graph refers to the wrong component type")
            raw = database.execute(f"SELECT * FROM {table} WHERE id=?", (link_id,)).fetchone()
            if raw is None:
                raise HostFailure("audited publication graph contains a missing component")
            value = dict(raw)
            for key in value.keys() & booleans:
                if value[key] is not None:
                    if value[key] not in (0, 1):
                        raise HostFailure("audited publication graph contains an invalid boolean")
                    value[key] = bool(value[key])
            if field == "documents":
                value["registry"] = component_graph(value["id"], "registry", "components_seminar_document_records_cmps")
            result.append(value)
        return result

    try:
        database.execute("PRAGMA query_only=ON")
        collections = {}
        for kind, table in names.items():
            attributes = ",duration,audience,content_format,content_section_anchors,documents_state" if kind == "seminars" else ""
            collections[kind] = [
                dict(row) for row in database.execute(
                    f'SELECT id,document_id AS "documentId"{attributes} FROM {table} WHERE published_at IS NOT NULL ORDER BY id')
            ]
        for record in collections["seminars"]:
            anchors = record["content_section_anchors"]
            if anchors is not None:
                record["content_section_anchors"] = json.loads(anchors)
            for field in ("documents", "training_registries", "nmo"):
                graph = component_graph(record["id"], field, "seminars_cmps")
                if field == "nmo":
                    if len(graph) > 1:
                        raise HostFailure("audited seminar has more than one NMO record")
                    record[field] = graph[0] if graph else None
                else:
                    record[field] = graph
        return collections
    except (sqlite3.Error, ValueError) as error:
        raise HostFailure("cannot independently read the audited public database identities and document graph") from error
    finally:
        database.close()


def _reviewed_public_projection(contract: dict[str, Any], readback: dict[str, list]) -> dict[str, Any]:
    """Build the v1-to-v2 public changes from approved plans and the audited SQLite graph."""
    collections = {
        "institutes": "institutes", "course_groups": "course-groups", "seminars": "seminars",
        "teachers": "teachers", "articles": "articles", "schedule_entries": "schedule-entries",
        "news": "news-items", "promotions": "promotions", "static_pages": "pages",
        "video_playlists": "video-playlists",
    }
    document_ids = {}
    for target, source in collections.items():
        identifiers = {str(row["id"]): row["documentId"] for row in readback[source]}
        if (len(identifiers) != len(readback[source]) or len(set(identifiers.values())) != len(identifiers)
                or any(not isinstance(value, str) or not value for value in identifiers.values())):
            raise HostFailure("audited public record identities are missing or ambiguous")
        document_ids[target] = identifiers
    schedule_fields = {"price": "price", "is_free": "isFree", "city": "city", "is_online": "isOnline",
                       "duration": "duration"}
    schedule = {}
    for row in contract["schedule"]["plan"]["entries"]:
        if not row["published"]:
            continue
        key = str(row["rowId"])
        if document_ids["schedule_entries"].get(key) != row["documentId"] or key in schedule:
            raise HostFailure("reviewed schedule projection differs from its audited public record")
        fields = {}
        for field, value in row["changes"].items():
            if field not in schedule_fields:
                raise HostFailure("reviewed schedule plan changes an unsupported public field")
            fields[schedule_fields[field]] = bool(value) if field in ("is_free", "is_online") else value
        schedule[key] = fields
    if schedule.keys() != document_ids["schedule_entries"].keys():
        raise HostFailure("reviewed schedule plan does not cover every published occurrence")
    added_seminar = ("duration", "audience", "content_format", "content_section_anchors", "documents_state",
                     "documents", "training_registries", "nmo")
    seminars = {str(row["id"]): {key: row[key] for key in added_seminar} for row in readback["seminars"]}
    approved_posts = set()
    translated = {"description": "description_html", "full_text": "full_text_html",
                  "learning_mode": "learning_mode", "learning_plan": "learning_plan",
                  "recommendations": "recommendations", "audience": "audience",
                  "content_format": "content_format", "content_section_anchors": "content_section_anchors"}
    for row in contract["content"]["plan"]["payload"]["entries"]:
        if row["version"] != "published":
            continue
        key = str(row["id"])
        if key in approved_posts or document_ids["seminars"].get(key) != row["document_id"]:
            raise HostFailure("reviewed seminar projection differs from its audited public record")
        approved_posts.add(key)
        for field, value in row["post"].items():
            if field not in translated:
                raise HostFailure("reviewed seminar plan changes an unsupported public field")
            if field == "content_section_anchors" and isinstance(value, str):
                value = json.loads(value)
            name = translated[field]
            if name in added_seminar and seminars[key][name] != value:
                raise HostFailure("audited seminar scalar differs from the exact reviewed postimage")
            seminars[key][name] = value
            if field == "description":
                seminars[key]["description_text"] = (re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", value)
                    .replace("&nbsp;", " ")).strip() if isinstance(value, str) else value)
    if approved_posts != set(seminars):
        raise HostFailure("reviewed content plan does not cover every published seminar")
    return {"version": 1, "documentIds": document_ids, "schedule": schedule, "seminars": seminars}


def _audit_fresh_production_composition(config: dict[str, Any], state: RehearsalState,
                                        operation_id: str, source_sha: str, candidate_db: Path,
                                        cohort_admission: dict[str, Any]) -> dict[str, Any]:
    """Independently audit the already executed, operation-bound stages before activation."""
    source_root = _candidate_root(config, source_sha, operation_id)
    receipt_path = Path(cohort_admission["receiptPath"])
    operation_root = _cms_artifact_path(source_root, operation_id).parent
    if receipt_path != operation_root / "receipt.json" or candidate_db != operation_root / "candidate.db":
        raise HostFailure("fresh production migration files differ from their fixed operation paths")
    receipt_bytes = _cohort_file(receipt_path)
    if sha256_file_bytes(receipt_bytes) != cohort_admission["receiptSha256"]:
        raise HostFailure("fresh production migration receipt changed before independent audit")
    receipt = json.loads(receipt_bytes)
    rows = state._operation_rows(operation_id)
    controls = _effective_migration_reviews([
        row["control"] for row in rows
        if row.get("record") in ("migration-review-admitted", "migration-review-submitted")
        and row.get("sourceSha") == source_sha
    ], receipt_path)
    provenance = json.loads(_cohort_file(source_root / ".ikpk-rehearsal-ci.json"))
    proof = _verify_seminar_proof(source_root, provenance)
    _verify_migration_receipt_admission(receipt_path, controls, proof)
    review = receipt.get("compositionReview")
    audit = receipt.get("compositionAudit")
    if (not isinstance(review, dict) or not isinstance(audit, dict) or audit.get("passed") is not True
            or audit.get("partial") is not False or audit.get("mode") == "inherited-cohort"
            or not receipt.get("registryReview") or not isinstance(receipt.get("reviewedSteps"), dict)):
        raise HostFailure("fresh production migration is missing independently admitted composition evidence")
    review_path = Path(review["reviewFilePath"])
    contract_raw = _cohort_file(review_path)
    if sha256_file_bytes(contract_raw) != review.get("expectedFileSha256"):
        raise HostFailure("fresh production composition contract bytes differ from review")
    contract = json.loads(contract_raw)
    roles = ("permissions", "schedule", "documents", "content")
    try:
        steps = {role: contract["steps"][role]["id"] for role in roles}
        if len(set(steps.values())) != len(roles):
            raise ValueError()
        if set(receipt["reviewedSteps"]) != {steps[role] for role in roles if role != "permissions"}:
            raise ValueError()
        if any(contract[role]["expectedPlanDigest"] != receipt["reviewedSteps"][steps[role]]["expectedPlanDigest"]
               for role in roles if role != "permissions"):
            raise ValueError()
        stages = {step: receipt["stageSnapshots"][step]["snapshotFingerprint"] for step in steps.values()}
        paths = {"source": receipt["sourceDbPath"], **{
            "schema" if role == "permissions" else role: receipt["stageSnapshots"][step]["path"]
            for role, step in steps.items()
        }}
    except (KeyError, TypeError, ValueError) as error:
        raise HostFailure("fresh production composition lacks its full reviewed stage chain") from error
    if (contract.get("cmsArtifactSha256") != receipt["artifactSha256"]
            or contract.get("ledger", {}).get("operationId") != operation_id
            or contract.get("ledger", {}).get("sourceSnapshotSha256") != receipt["source"]["snapshotSha256"]
            or receipt["stageSnapshots"][steps["content"]]["candidateFingerprint"] != sha256_file_bytes(
                json.dumps([cohort_admission["binding"]["candidateDatabaseSha256"], None],
                           separators=(",", ":")).encode())):
        raise HostFailure("fresh production composition endpoint or source differs from receipt")
    cms_uid = pwd.getpwnam(config["cmsUser"]).pw_uid
    before = _capture_migration_pause(operation_root, operation_id, source_sha, include_bytes=True,
                                      cms_uid=cms_uid, config=config)
    backup_database = Path(config["backupRoot"]) / operation_id / "database.sqlite"
    source_name = Path(paths["source"]).name
    final_name = Path(paths["content"]).name
    if before["bytes"].get(f"source/{source_name}-wal"):
        raise HostFailure("production composition source has uncheckpointed WAL")
    with tempfile.TemporaryDirectory(prefix="ikpk-composition-audit-") as temporary:
        sealed = Path(temporary).resolve(strict=True)
        copies = {
            "source": before["bytes"][f"source/{source_name}"],
            "final": before["bytes"][f"stage-snapshots/{final_name}"],
            "candidate": before["bytes"]["candidate.db"],
        }
        for name, raw in copies.items():
            (sealed / f"{name}.db").write_bytes(raw)
        if (_sqlite_logical_digest(sealed / "source.db") != _sqlite_logical_digest(backup_database)
                or _sqlite_logical_digest(sealed / "final.db") != _sqlite_logical_digest(sealed / "candidate.db")):
            raise HostFailure("audited source or final stage differs logically from the backup or activation candidate")
        readback = _audited_public_sqlite(sealed / "final.db")
    _, _, dependencies = _validate_prepared_cms_candidate(config, source_root, operation_id, provenance,
                                                          allow_runtime_updater=True)
    artifact = _protected_cms_migration_artifact(config, source_root, operation_id, provenance, dependencies)
    code = """
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [modulePath, reviewPath, digest, pathsJson] = process.argv.slice(1);
const paths = JSON.parse(pathsJson);
const { auditSeminarMigrationComposition } = await import(pathToFileURL(modulePath));
const result = auditSeminarMigrationComposition({
  paths, contract: JSON.parse(readFileSync(reviewPath, 'utf8')), expectedContractDigest: digest,
});
if (result.partial !== true || result.passed !== false || result.blockedOn !== 'registry-cohort-binding') {
  throw new Error('the independent composition audit did not verify all reviewed stages');
}
"""
    _run_as_cms(config, artifact, [
        config.get("nodeBinary", "/usr/bin/node"), "--input-type=module", "-e", code,
        str(artifact / "scripts/audit-seminar-migration-composition.mjs"), str(review_path),
        review["expectedContractDigest"], json.dumps(paths, separators=(",", ":")),
    ], timeout=300, read_only_path=[artifact, dependencies, operation_root])
    after = _capture_migration_pause(operation_root, operation_id, source_sha, cms_uid=cms_uid, config=config)
    if before["files"] != after["files"] or sha256_file_bytes(_cohort_file(review_path)) != review["expectedFileSha256"]:
        raise HostFailure("fresh production composition evidence changed during independent audit")
    try:
        public_projection = _reviewed_public_projection(contract, readback)
    except (KeyError, TypeError, ValueError) as error:
        raise HostFailure("audited production composition lacks a complete public projection") from error
    return {"compositionContractDigest": review["expectedContractDigest"], "stageSnapshots": stages,
            "publicProjection": public_projection}


def _book_seller_step_current(candidate_db: Path, operation_id: str) -> bool:
    """The runner receipt lists the whole plan; only a ledger row owned by this operation is fresh."""
    import sqlite3
    database = sqlite3.connect(candidate_db.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        tables = {row[0] for row in database.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if "ikpk_data_migration_history" not in tables:
            raise HostFailure("book seller migration receipt has no durable step ledger")
        row = database.execute(
            "SELECT operation_id FROM ikpk_data_migration_history WHERE step_id=?",
            ("book-seller-page-v1",),
        ).fetchone()
        if row is None:
            raise HostFailure("book seller migration is listed in the receipt but absent from its candidate ledger")
        return row[0] == operation_id
    finally:
        database.close()


def _content_step_current(candidate_db: Path, operation_id: str, step_id: str) -> bool:
    """Distinguish the current operation from an inherited durable content step."""
    import sqlite3
    database = sqlite3.connect(candidate_db.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        row = database.execute(
            "SELECT operation_id FROM ikpk_data_migration_history WHERE step_id=?",
            (step_id,),
        ).fetchone()
        if row is None:
            raise HostFailure(f"{step_id} is absent from the candidate ledger")
        return row[0] == operation_id
    except sqlite3.Error as error:
        raise HostFailure(f"{step_id} candidate has no readable durable migration ledger") from error
    finally:
        database.close()


OCCURRENCE_STEP_SHA256 = "a571c7707ffff56151f3b2b4a458827b7c5a35a98498b7276564fb182c43cbe8"


def _require_post_form_baseline(baseline: dict[str, Any], release_root: Path) -> None:
    old = "b8f0760676b01e453a79e70c40483c2e8853ef7b"
    projector = baseline.get("staticProjector")
    if (not str(baseline.get("cmsPath", "")).startswith(str(release_root / old) + "-")
            or not isinstance(projector, dict) or projector.get("sourceSha") != old):
        raise HostFailure("occurrence-only migration requires the reviewed fenced CMS and static source")


def _reviewed_occurrence_ledger(evidence: Any) -> bool:
    return evidence == {"stepId": "occurrence-start-time-v1", "stepSha256": OCCURRENCE_STEP_SHA256,
                        "ledgerResult": {"updatedRows": 192}} and type(evidence["ledgerResult"]["updatedRows"]) is int


def _student_document_form_attestation(audit: dict[str, Any], receipt_sha: str,
                                      readback: dict[str, list]) -> dict[str, Any]:
    """Serialize verified migration rows into the consumer's narrow proof contract."""
    pages = audit.get("pages")
    document_id = audit.get("documentId")
    if (not isinstance(pages, list) or len(pages) != 2 or not isinstance(document_id, str) or not document_id
            or any(not isinstance(row, dict) or type(row.get("id")) is not int
                   or row.get("documentId") != document_id or type(row.get("published")) is not bool
                   for row in pages)
            or len({row["id"] for row in pages}) != 2 or sum(row["published"] for row in pages) != 1):
        raise HostFailure("student form migration audit has an ambiguous published/draft identity")
    published_id = next(row["id"] for row in pages if row["published"])
    public_pages = [row for row in readback.get("pages", []) if row.get("documentId") == document_id]
    if len(public_pages) != 1 or public_pages[0].get("id") != published_id:
        raise HostFailure("candidate public identity map does not identify exactly the published /oplata Page")
    collections = {"institutes":"institutes", "course_groups":"course-groups", "seminars":"seminars",
        "teachers":"teachers", "articles":"articles", "schedule_entries":"schedule-entries", "news":"news-items",
        "promotions":"promotions", "static_pages":"pages", "video_playlists":"video-playlists"}
    document_ids = {}
    for target, source in collections.items():
        identities = {str(row["id"]): row["documentId"] for row in readback[source]}
        if len(identities) != len(readback[source]) or len(set(identities.values())) != len(identities):
            raise HostFailure("audited public identity map is ambiguous during student form proof creation")
        document_ids[target] = identities
    form = {"version":1,"stepId":"student-document-form-v1","stepSha256":audit["stepSha256"],
        "planSha256":audit["planSha256"],"receiptSha256":receipt_sha,"lineageId":audit["lineageId"],
        "sourceDatabaseSha256":audit["sourceDatabaseSha256"],
        "candidateDatabaseSha256":audit["candidateDatabaseSha256"],"ledgerResult":audit["ledgerResult"],
        "documentId":document_id,"pages":pages}
    composed = {"mode": "student-document-form-v1", "studentDocumentForm": form}
    if "occurrenceStartTime" in audit:
        if not _reviewed_occurrence_ledger(audit["occurrenceStartTime"]):
            raise HostFailure("occurrence migration ledger differs from the reviewed step")
        mode = "student-form-and-occurrence-start-time-v1"
        current_steps = ["occurrence-start-time-v1", "student-document-form-v1"]
        if "inheritedFormOperationId" in audit:
            current_steps = ["occurrence-start-time-v1"]
            mode = "occurrence-start-time-after-form-v1"
            form["inheritedOperationId"] = audit["inheritedFormOperationId"]
        if audit.get("currentSteps") != current_steps:
            raise HostFailure("current operation has a different set of fresh migration steps")
        composed.update(mode=mode, occurrenceStartTime=audit["occurrenceStartTime"])
    return {**composed,
        "publicProjection":{"version":1,"documentIds":document_ids,
            "schedule":{key:{} for key in document_ids["schedule_entries"]},
            "seminars":{key:{} for key in document_ids["seminars"]}}}


def _audit_student_document_form(config: dict[str, Any], source_root: Path, operation_id: str,
                                 source_sha: str, candidate_db: Path, admission: dict[str, Any]) -> dict[str, Any]:
    """Independently bind the URL-only /oplata transform to its backup and ledger."""
    import sqlite3
    receipt_path = Path(admission["receiptPath"])
    operation_root = _cms_artifact_path(source_root, operation_id).parent
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    if receipt_path != operation_root / "receipt.json" or candidate_db != operation_root / "candidate.db":
        raise HostFailure("student document form audit files differ from their fixed operation paths")
    receipt_bytes = _cohort_file(receipt_path)
    if sha256_file_bytes(receipt_bytes) != admission.get("receiptSha256"):
        raise HostFailure("student document form migration receipt changed before audit")
    receipt = json.loads(receipt_bytes)
    binding = admission.get("binding", {})
    if (receipt.get("inheritedCohort") is None or receipt.get("phase") != "prepared"
            or receipt.get("operationId") != operation_id or receipt.get("sourceCommitSha") != source_sha
            or receipt.get("sourceDbPath") != str(live) or receipt.get("candidateDbPath") != str(candidate_db)
            or receipt.get("planSha256") != binding.get("migrationPlanDigest")
            or receipt.get("candidatePostMigrationSha256") != sha256_file(candidate_db)):
        raise HostFailure("student document form receipt does not bind the reviewed source and candidate")
    source_file_sha, candidate_file_sha = sha256_file(live), sha256_file(candidate_db)
    provenance = json.loads(_cohort_file(source_root / ".ikpk-rehearsal-ci.json"))
    _, _, dependencies = _validate_prepared_cms_candidate(config, source_root, operation_id, provenance,
                                                          allow_runtime_updater=True)
    artifact = _protected_cms_migration_artifact(config, source_root, operation_id, provenance, dependencies)
    script = r"""
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [artifact, sourcePath, candidatePath, receiptPath, occurrenceSha] = process.argv.slice(1);
const require = createRequire(join(artifact, 'scripts/audit-data-migration.mjs'));
const Database = require('better-sqlite3');
const planPath = join(artifact, 'database/migrations/plan.json');
const planBytes = readFileSync(planPath), manifest = JSON.parse(planBytes);
const plan = {...manifest, manifestPath: planPath,
  planSha256: createHash('sha256').update(planBytes).digest('hex'), root: artifact};
const receipt = JSON.parse(readFileSync(receiptPath));
const ident = ({id,phase,kind,handler,path,sha256}) => JSON.stringify([id,phase,kind,handler??null,path,sha256]);
plan.steps = manifest.steps.filter(step => receipt.steps?.some(item => ident(item) === ident(step)));
const {auditMigration} = await import(pathToFileURL(join(artifact,'scripts/audit-data-migration.mjs')));
const report = auditMigration({sourceDbPath:sourcePath,candidateDbPath:candidatePath,plan,receipt,allowPlanProgramSchema:true});
if (!report.passed) throw new Error(`student document form migration audit rejected candidate: ${JSON.stringify(report.differences)}`);
const step = plan.steps.find(item => item.id==='student-document-form-v1' && item.handler==='student-document-form'
  && item.path==='data-steps/student-document-form.mjs');
if (!step || step.sha256 !== 'ca79bd56bd2e9b15a82d096f80bbb7d5842f148509be1f7828bea71119cd6182')
  throw new Error('student document form migration is absent from the hash-bound plan');
const source = new Database(sourcePath,{readonly:true,fileMustExist:true});
const candidate = new Database(candidatePath,{readonly:true,fileMustExist:true});
try {
  const lineage=candidate.prepare('SELECT lineage_id FROM ikpk_migration_lineage WHERE singleton=1').get();
  const formLedger = db => db.prepare('SELECT * FROM ikpk_data_migration_history WHERE lineage_id=? AND step_id=?')
      .get(lineage?.lineage_id, step.id);
  const ledger = formLedger(candidate), priorForm = formLedger(source);
  const occurrence = plan.steps.find(item => item.id === 'occurrence-start-time-v1');
  if (!lineage || !ledger || ledger.payload_sha256 !== step.sha256 ||
      (priorForm ? !occurrence || priorForm.operation_id === receipt.operationId ||
                   JSON.stringify(priorForm) !== JSON.stringify(ledger)
                 : ledger.operation_id !== receipt.operationId))
    throw new Error('form migration ledger differs from its reviewed source, lineage, or current operation');
  const result=JSON.parse(ledger.result_json);
  if(!Number.isInteger(result.updatedRows)||result.updatedRows<0||result.updatedRows>2)
    throw new Error('form migration ledger result is unsupported');
  const read=(db)=>{
    const cols=new Set(db.prepare('PRAGMA table_info(pages)').all().map(row=>row.name));
    if(!['id','document_id','slug','legacy_id','published_at'].every(key=>cols.has(key))) throw new Error('invalid pages schema');
    const hasUrl=cols.has('student_document_form_url');
    const rows=db.prepare(`SELECT id,document_id,slug,legacy_id,published_at,${hasUrl?'student_document_form_url':'NULL'} AS url FROM pages`).all();
    return rows;
  };
  const before=read(source), after=read(candidate);
  const select=rows=>rows.filter(row=>row.slug==='oplata'||row.legacy_id==='oplata');
  const oldPages=select(before), newPages=select(after);
  const docs=new Set(oldPages.map(row=>row.document_id));
  if(oldPages.length!==2||docs.size!==1||!oldPages[0].document_id||oldPages.filter(row=>row.published_at!==null).length!==1
    ||oldPages.some(row=>row.slug!=='oplata'||row.legacy_id!=='oplata')) throw new Error('source /oplata identity is ambiguous');
  if(newPages.length!==2||new Set(newPages.map(row=>row.document_id)).size!==1
    ||new Set(newPages.map(row=>row.id)).size!==2||newPages.filter(row=>row.published_at!==null).length!==1
    ||newPages.some(row=>row.slug!=='oplata'||row.legacy_id!=='oplata')) throw new Error('candidate /oplata identity is ambiguous');
  const byId=new Map(newPages.map(row=>[row.id,row]));
  let nulls=0;
  for(const row of oldPages){
    const next=byId.get(row.id);
    if(!next||next.document_id!==row.document_id) throw new Error('form migration changed /oplata identity');
    const expected=priorForm ? row.url : row.url??'https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4';
    if(row.url==null)nulls++;
    if(next.url!==expected) throw new Error('candidate /oplata URL differs from null-only seed postimage');
  }
  if(!priorForm && result.updatedRows!==nulls) throw new Error('form migration ledger result differs from the exact source null count');
  const sourcePageIds=new Set(before.map(row=>row.id));
  const candidatePageIds=new Set(after.map(row=>row.id));
  if(sourcePageIds.size!==candidatePageIds.size||[...sourcePageIds].some(id=>!candidatePageIds.has(id)))
    throw new Error('form migration created or removed a Page');
  let occurrenceStartTime, currentSteps;
  if (occurrence) {
    if (occurrence.handler !== 'occurrence-start-time' || occurrence.path !== 'data-steps/occurrence-start-time.mjs'
        || occurrence.sha256 !== occurrenceSha)
      throw new Error('occurrence migration is absent from the reviewed plan');
    const row = candidate.prepare('SELECT operation_id,payload_sha256,result_json FROM ikpk_data_migration_history WHERE lineage_id=? AND step_id=?')
      .get(lineage.lineage_id, occurrence.id);
    currentSteps = candidate.prepare('SELECT step_id FROM ikpk_data_migration_history WHERE operation_id=? ORDER BY step_id')
      .pluck().all(receipt.operationId);
    if (!row || row.operation_id !== receipt.operationId || row.payload_sha256 !== occurrenceSha)
      throw new Error('occurrence step belongs to a different operation, lineage, or payload');
    occurrenceStartTime = {stepId: occurrence.id, stepSha256: occurrenceSha, ledgerResult: JSON.parse(row.result_json)};
  }
  process.stdout.write(JSON.stringify({occurrenceStartTime, currentSteps, inheritedFormOperationId:priorForm?.operation_id, lineageId:lineage.lineage_id,stepSha256:step.sha256,planSha256:plan.planSha256,
    sourceDatabaseSha256:receipt.source.snapshotSha256,candidateDatabaseSha256:receipt.registryBinding?.candidateDatabaseSha256,
    ledgerResult:result,documentId:oldPages[0].document_id,
    pages:oldPages.map(row=>({id:row.id,documentId:row.document_id,published:row.published_at!==null,url:row.url}))}));
} finally {source.close();candidate.close();}
"""
    try:
        completed = _run_as_cms(config, artifact, [config.get("nodeBinary", "/usr/bin/node"),
            "--input-type=module", "-e", script, str(artifact), str(live), str(candidate_db), str(receipt_path), OCCURRENCE_STEP_SHA256],
            timeout=300, read_only_path=[artifact, dependencies, operation_root, live])
        audit = json.loads(completed)
    except (ValueError, KeyError, TypeError) as error:
        raise HostFailure("independent student document form audit returned malformed evidence") from error
    if (sha256_file_bytes(_cohort_file(receipt_path)) != admission["receiptSha256"]
            or sha256_file(live) != source_file_sha or sha256_file(candidate_db) != candidate_file_sha
            or audit.get("planSha256") != binding.get("migrationPlanDigest")
            or audit.get("sourceDatabaseSha256") != binding.get("sourceDatabaseSha256")
            or audit.get("candidateDatabaseSha256") != binding.get("candidateDatabaseSha256")):
        raise HostFailure("student document form evidence changed or differs from the admitted migration binding")
    readback = _audited_public_sqlite(candidate_db)
    return _student_document_form_attestation(audit, admission["receiptSha256"], readback)


def _audit_book_seller_seed(config: dict[str, Any], source_root: Path, operation_id: str,
                            source_sha: str, candidate_db: Path, admission: dict[str, Any]) -> dict[str, Any]:
    """Independently prove the single seed transform on an inherited production cohort."""
    receipt_path = Path(admission["receiptPath"])
    operation_root = _cms_artifact_path(source_root, operation_id).parent
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    if receipt_path != operation_root / "receipt.json" or candidate_db != operation_root / "candidate.db":
        raise HostFailure("book seller audit files differ from their fixed operation paths")
    receipt_bytes = _cohort_file(receipt_path)
    if sha256_file_bytes(receipt_bytes) != admission.get("receiptSha256"):
        raise HostFailure("book seller migration receipt changed before independent audit")
    receipt = json.loads(receipt_bytes)
    if (receipt.get("inheritedCohort") is None or receipt.get("phase") != "prepared"
            or receipt.get("operationId") != operation_id or receipt.get("sourceCommitSha") != source_sha
            or receipt.get("sourceDbPath") != str(live) or receipt.get("candidateDbPath") != str(candidate_db)
            or receipt.get("planSha256") != admission.get("binding", {}).get("migrationPlanDigest")
            or receipt.get("candidatePostMigrationSha256") != sha256_file(candidate_db)):
        raise HostFailure("inherited book seller receipt does not bind the reviewed source and candidate")
    source_file_sha = sha256_file(live)
    candidate_file_sha = sha256_file(candidate_db)
    provenance = json.loads(_cohort_file(source_root / ".ikpk-rehearsal-ci.json"))
    _, _, dependencies = _validate_prepared_cms_candidate(config, source_root, operation_id, provenance,
                                                          allow_runtime_updater=True)
    artifact = _protected_cms_migration_artifact(config, source_root, operation_id, provenance, dependencies)
    script = r"""
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [artifact, sourcePath, candidatePath, receiptPath] = process.argv.slice(1);
const require = createRequire(join(artifact, 'scripts/audit-data-migration.mjs'));
const Database = require('better-sqlite3');
const planPath = join(artifact, 'database/migrations/plan.json');
const planBytes = readFileSync(planPath);
const manifest = JSON.parse(planBytes);
const plan = { ...manifest, manifestPath: planPath,
  planSha256: createHash('sha256').update(planBytes).digest('hex'), root: artifact };
const receipt = JSON.parse(readFileSync(receiptPath));
const identity = ({ id, phase, kind, handler, path, sha256 }) => JSON.stringify([id, phase, kind, handler ?? null, path, sha256]);
plan.steps = manifest.steps.filter(step => receipt.steps?.some(item => identity(item) === identity(step)));
const modulePath = pathToFileURL(join(artifact, 'scripts/audit-data-migration.mjs'));
const { auditMigration } = await import(modulePath);
const report = auditMigration({ sourceDbPath: sourcePath, candidateDbPath: candidatePath,
  plan, receipt, allowPlanProgramSchema: true });
if (!report.passed) throw new Error(`book seller preservation audit rejected candidate: ${JSON.stringify(report.differences)}`);
const step = plan.steps.find(item => item.id === 'book-seller-page-v1' && item.handler === 'book-seller'
  && item.path === 'data-steps/book-seller.mjs');
if (!step) throw new Error('book seller migration is absent from the hash-bound plan');
const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
const candidate = new Database(candidatePath, { readonly: true, fileMustExist: true });
try {
  const lineage = candidate.prepare('SELECT lineage_id FROM ikpk_migration_lineage WHERE singleton=1').get();
  const row = candidate.prepare('SELECT operation_id,payload_sha256,result_json FROM ikpk_data_migration_history WHERE lineage_id=? AND step_id=?')
    .get(lineage?.lineage_id, step.id);
  if (!lineage || !row || row.operation_id !== receipt.operationId || row.payload_sha256 !== step.sha256)
    throw new Error('book seller ledger is not bound to this operation, lineage, and migration hash');
  const result = JSON.parse(row.result_json);
  if (![0, 2].includes(result.createdPages) || result.createdSeoComponents !== result.createdPages
      || result.createdPageLinks !== result.createdPages) throw new Error('book seller ledger result has an unsupported postimage');
  const maxPageId = Number(source.prepare('SELECT COALESCE(MAX(id),0) AS id FROM pages').get().id);
  process.stdout.write(JSON.stringify({ lineageId: lineage.lineage_id, stepSha256: step.sha256,
    planSha256: plan.planSha256, sourceDatabaseSha256: receipt.source.snapshotSha256,
    candidateDatabaseSha256: receipt.registryBinding?.candidateDatabaseSha256,
    ledgerResult: result, sourceMaxPageId: maxPageId }));
} finally { source.close(); candidate.close(); }
"""
    try:
        completed = _run_as_cms(config, artifact, [config.get("nodeBinary", "/usr/bin/node"),
            "--input-type=module", "-e", script, str(artifact), str(live), str(candidate_db), str(receipt_path)],
            timeout=300, read_only_path=[artifact, dependencies, operation_root, live])
        audit = json.loads(completed)
    except (ValueError, KeyError, TypeError) as error:
        raise HostFailure("independent book seller migration audit returned malformed evidence") from error
    after = _cohort_file(receipt_path)
    if (sha256_file_bytes(after) != admission["receiptSha256"]
            or sha256_file(live) != source_file_sha or sha256_file(candidate_db) != candidate_file_sha):
        raise HostFailure("book seller source or receipt changed during independent audit")
    binding = admission["binding"]
    if (audit.get("planSha256") != binding.get("migrationPlanDigest")
            or audit.get("sourceDatabaseSha256") != binding.get("sourceDatabaseSha256")
            or audit.get("candidateDatabaseSha256") != binding.get("candidateDatabaseSha256")
            or sha256_file(candidate_db) != binding.get("candidateDatabaseSha256")):
        raise HostFailure("book seller audit result differs from the independently admitted database digests")
    readback = _audited_public_sqlite(candidate_db)
    collections = {
        "institutes": "institutes", "course_groups": "course-groups", "seminars": "seminars",
        "teachers": "teachers", "articles": "articles", "schedule_entries": "schedule-entries",
        "news": "news-items", "promotions": "promotions", "static_pages": "pages",
        "video_playlists": "video-playlists",
    }
    document_ids = {}
    for target, source_name in collections.items():
        records = readback[source_name]
        ids = {str(row["id"]): row["documentId"] for row in records}
        if len(ids) != len(records) or len(set(ids.values())) != len(ids):
            raise HostFailure("audited book seller public identity map is ambiguous")
        document_ids[target] = ids
    public_projection = {"version": 1, "documentIds": document_ids,
        "schedule": {key: {} for key in document_ids["schedule_entries"]},
        "seminars": {key: {} for key in document_ids["seminars"]}}
    seed = {
        "version": 1, "stepId": "book-seller-page-v1", "stepSha256": audit["stepSha256"],
        "planSha256": audit["planSha256"], "receiptSha256": admission["receiptSha256"],
        "lineageId": audit["lineageId"], "sourceDatabaseSha256": audit["sourceDatabaseSha256"],
        "candidateDatabaseSha256": audit["candidateDatabaseSha256"], "ledgerResult": audit["ledgerResult"],
        "sourceMaxPageId": audit["sourceMaxPageId"],
    }
    return {"mode": "book-seller-seed-v1", "bookSellerSeed": seed,
            "publicProjection": public_projection}


def _production_uploads_digest(media: list[dict[str, Any]]) -> str:
    uploads = {}
    for item in media:
        url = item.get("url")
        if not isinstance(url, str) or not url.startswith(("/uploads/", "/media/")):
            raise HostFailure("production media inventory contains an invalid URL")
        if not url.startswith("/uploads/"):
            continue
        if (url in uploads or not SHA256_RE.fullmatch(str(item.get("sha256")))
                or type(item.get("size")) is not int or item["size"] < 0):
            raise HostFailure("production upload inventory contains an invalid or duplicate entry")
        uploads[url] = (item["sha256"], item["size"])
    return sha256_file_bytes(json.dumps(uploads, sort_keys=True, separators=(",", ":")).encode())


def _production_target_projection(snapshot: dict[str, Any], manifest_bytes: bytes,
                                  media_bytes: bytes) -> dict[str, str]:
    manifest = json.loads(manifest_bytes)
    proof = snapshot.get("captureProof") or {}
    fingerprint = snapshot.get("fingerprint")
    content = snapshot.get("content")
    if (not isinstance(content, dict) or not re.fullmatch(r"sha256:[a-f0-9]{64}", str(fingerprint))
            or proof.get("databaseDigest") != manifest.get("databaseSha256")
            or proof.get("schemaDigest") != manifest.get("schemaDigest")
            or proof.get("mediaManifestDigest") != manifest.get("mediaManifestSha256")
            or proof.get("bundleDigest") != sha256_file_bytes(manifest_bytes)
            or sha256_file_bytes(media_bytes) != manifest.get("mediaManifestSha256")
            or any(not SHA256_RE.fullmatch(str(manifest.get(key))) for key in (
                "databaseSha256", "schemaDigest", "mediaManifestSha256"))):
        raise HostFailure("independent production target projection is not bound to its sealed capture")
    media_document = json.loads(media_bytes)
    media = media_document.get("media") if isinstance(media_document, dict) else media_document
    if not isinstance(media, list):
        raise HostFailure("independent production target capture has no upload inventory")
    return {"fingerprint": fingerprint, "databaseSha256": manifest["databaseSha256"],
            "schemaDigest": manifest["schemaDigest"], "mediaManifestSha256": manifest["mediaManifestSha256"],
            "captureSha256": proof["bundleDigest"], "uploadsDigest": _production_uploads_digest(media),
            "contentSha256": sha256_file_bytes(json.dumps(content, sort_keys=True, separators=(",", ":")).encode())}


def _organization_production_seed(state: RehearsalState, operation_id: str, source_sha: str, candidate: Path,
                                  receipt: dict[str, Any], admission: dict[str, Any]) -> dict[str, Any]:
    import sqlite3
    rows = [r for r in state._operation_rows(operation_id) if r.get("record") == "organization-seed-admitted"]
    seed = receipt.get("organizationSeed", {}).get("binding", {})
    handlers = {"organization-content-seed": "data-steps/organization-content-seed.json",
                "book-seller-normalize": "data-steps/book-seller-normalize.mjs"}
    steps = [step for step in receipt.get("steps", []) if step.get("handler") in handlers]
    digest = seed.get("seedSha256")
    if (len(rows) != 1 or rows[0].get("operationId") != operation_id or rows[0].get("sourceSha") != source_sha
            or not SHA256_RE.fullmatch(str(digest)) or rows[0].get("seedSha256") != digest
            or seed.get("operationId") != operation_id or receipt.get("inheritedCohort") is None
            or [step["handler"] for step in steps] != list(handlers)
            or any(step.get("id") != step["handler"] + "-v1" or step.get("path") != handlers[step["handler"]]
                   or (step.get("kind"), step.get("phase")) != ("data", "after-sync")
                   or not SHA256_RE.fullmatch(str(step.get("sha256"))) for step in steps)):
        raise HostFailure("production organization seed lacks its admitted operation, manifest or inherited steps")
    digests = {step["id"]: step["sha256"] for step in steps}
    expected = {"passed": True, "operationId": operation_id, "seedSha256": digest,
                "candidateDatabaseSha256": admission["binding"]["candidateDatabaseSha256"]}
    if admission.get("organizationAudit") != expected:
        raise HostFailure("production organization seed lacks its protected candidate audit")
    database = sqlite3.connect(candidate.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        current = database.execute("SELECT step_id,payload_sha256 FROM ikpk_data_migration_history WHERE operation_id=?",
                                   (operation_id,)).fetchall()
        sources = database.execute(
            "SELECT source_snapshot_sha256 FROM ikpk_migration_operations WHERE operation_id=?", (operation_id,)
        ).fetchall()
        if sources != [(admission["binding"]["sourceDatabaseSha256"],)]:
            raise HostFailure("production organization migration ledger differs from the admitted source")
        slugs = ("svedeniya-ob-obrazovatelnoy-organizatsii", "politika-konfidencialnosti")
        database.row_factory = sqlite3.Row
        pages = [dict(row) for row in database.execute(
            "SELECT slug,id,document_id AS documentId,created_at AS createdAt,updated_at AS updatedAt,"
            "published_at AS publishedAt FROM pages WHERE published_at IS NOT NULL AND slug IN (?,?) ORDER BY id", slugs)]
        if len(pages) != 2 or {row["slug"] for row in pages} != set(slugs):
            raise HostFailure("production organization seed has ambiguous published page identities")
    finally:
        database.close()
    if sorted(current) != sorted(digests.items()):
        raise HostFailure("production organization seed cannot authorize overlapping migration steps")
    return {"mode": "organization-content-seed-v1", "audit": expected, "stepDigests": digests,
            "pageIdentities": pages, "sourceDatabaseSha256": sources[0][0]}


def _prepare_historical_cohort(config: dict[str, Any], state: RehearsalState, operation_id: str,
                               source_sha: str, cms_release: Path, candidate_db: Path,
                               cms_artifact: dict[str, Any], admission: dict[str, Any], *,
                               trusted_uid: int = 0, target_projection: Optional[dict[str, str]] = None) -> dict[str, Any]:
    """Seal independently approved bytes before the first live mutation.

    Admission is produced by the journal-bound review transport, never inferred
    from the writable runner receipt. It must be supplied again on every retry.
    The runner must have independently re-audited and bound the reviewed registry.
    """
    if any(row.get('record') == 'historical-cohort-intent' for row in state._operation_rows(operation_id)):
        raise HostFailure('cohort activation already began; recover before retrying')
    _verify_fence(config)
    live = Path(config['cmsDatabase']).resolve(strict=True)
    _assert_no_database_handles(live)
    _assert_no_database_handles(candidate_db)
    for path in (live, candidate_db):
        _cohort_database_identity(path)
        for suffix in ('-wal', '-shm'):
            sidecar = Path(str(path) + suffix)
            if os.path.lexists(sidecar):
                _cohort_database_identity(sidecar)
        if any(Path(str(path) + suffix).exists() and Path(str(path) + suffix).stat().st_size
               for suffix in ('-wal',)):
            raise HostFailure('cohort database has uncheckpointed WAL')
    binding = admission.get('binding') if isinstance(admission, dict) else None
    if not isinstance(binding, dict):
        raise HostFailure('independent historical cohort admission is required')
    expected = {'operationId': operation_id, 'sourceCommit': source_sha}
    if binding.get('version') != 1 or any(binding.get(key) != value for key, value in expected.items()):
        raise HostFailure('historical cohort admission has a different operation or artifact')
    for key in ('migrationPlanDigest', 'sourceDatabaseSha256', 'candidateDatabaseSha256',
                'registrySha256', 'proofArtifactSha256', 'cmsArtifactSha256'):
        if not SHA256_RE.fullmatch(str(binding.get(key, ''))):
            raise HostFailure('historical cohort admission digest malformed')
    receipt_path = Path(admission['receiptPath'])
    receipt_bytes = _cohort_file(receipt_path)
    if not SHA256_RE.fullmatch(str(admission.get('receiptSha256', ''))) or sha256_file_bytes(receipt_bytes) != admission['receiptSha256']:
        raise HostFailure('historical cohort receipt changed after binding')
    receipt = json.loads(receipt_bytes)
    if (receipt.get('operationId') != operation_id or receipt.get('phase') != 'prepared'
            or receipt.get('sourceCommitSha') != source_sha
            or receipt.get('artifactSha256') != binding['cmsArtifactSha256']
            or receipt.get('planSha256') != binding['migrationPlanDigest']
            or receipt.get('source', {}).get('snapshotSha256') != binding['sourceDatabaseSha256']
            or receipt.get('registryBinding') != binding
            or receipt.get('candidateDbPath') != str(candidate_db)
            or receipt.get('sourceDbPath') != str(live)):
        raise HostFailure('historical cohort receipt does not match independent approval')
    source_files = []
    for path in (live, Path(str(live) + '-wal')):
        source_files.append({'file': path.name, 'sha256': sha256_file(path)}
                            if os.path.lexists(path) else {'file': path.name, 'absent': True})
    source_fingerprint = sha256_file_bytes(json.dumps(source_files, separators=(',', ':')).encode())
    if source_fingerprint != receipt.get('source', {}).get('sourceFileFingerprint'):
        raise HostFailure('live database or WAL changed after migration preparation')
    # The exact post-checkpoint baseline is also journal-bound by the backup.
    backup = _backup_manifest(config, operation_id)
    if sha256_file(live) != backup.get('postCheckpointLiveSha256'):
        raise HostFailure('live database changed after the fenced backup')
    if sha256_file(candidate_db) != binding['candidateDatabaseSha256']:
        raise HostFailure('candidate database differs from approved registry cohort')
    fresh = None
    if config.get("profile") == "production-paired":
        if ("organizationSeed" in receipt or "organizationAudit" in admission
                or any(row.get("record") == "organization-seed-admitted" for row in state._operation_rows(operation_id))):
            fresh = _organization_production_seed(state, operation_id, source_sha, candidate_db, receipt, admission)
        elif receipt.get("inheritedCohort") is None:
            fresh = _audit_fresh_production_composition(config, state, operation_id, source_sha, candidate_db, admission)
        elif any(step.get("id") in ("student-document-form-v1", "occurrence-start-time-v1")
                 and _content_step_current(candidate_db, operation_id, step["id"]) for step in receipt.get("steps", [])):
            source_root = _candidate_root(config, source_sha, operation_id)
            fresh = _audit_student_document_form(config, source_root, operation_id, source_sha, candidate_db, admission)
            if fresh["mode"] == "occurrence-start-time-after-form-v1":
                _require_post_form_baseline(_effective_old_pair(state, operation_id), Path(config["releaseRoot"]))
        elif (any(step.get("id") == "book-seller-page-v1" and step.get("handler") == "book-seller"
                  and step.get("path") == "data-steps/book-seller.mjs" for step in receipt.get("steps", []))
              and _book_seller_step_current(candidate_db, operation_id)):
            source_root = _candidate_root(config, source_sha, operation_id)
            fresh = _audit_book_seller_seed(config, source_root, operation_id, source_sha, candidate_db, admission)
        if sha256_file_bytes(_cohort_file(receipt_path)) != admission["receiptSha256"]:
            raise HostFailure("production receipt changed after independent audit")
        if not isinstance(target_projection, dict) or target_projection.get("databaseSha256") != binding["candidateDatabaseSha256"]:
            raise HostFailure("production migration lacks independently verified target projection")
        if target_projection.get("uploadsDigest") != _production_uploads_digest(backup["media"]):
            raise HostFailure("production migration changes the verified backup upload inventory")
    registry_bytes = _cohort_file(Path(admission['registryPath']))
    if sha256_file_bytes(registry_bytes) != binding['registrySha256'] or not isinstance(json.loads(registry_bytes), list):
        raise HostFailure('historical registry differs from independently approved bytes')
    directory = HISTORICAL_REGISTRY_DIRECTORY
    for parent in (directory, *directory.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, trusted_uid) or info.st_mode & 0o022:
            raise HostFailure('historical registry directory must be root-owned and protected')
    previous = None
    if os.path.lexists(directory / 'current.json'):
        _historical_registry_environment(directory, require_cohort=True, config=config, trusted_uid=trusted_uid)
        previous = json.loads(_cohort_file(directory / 'current.json'))
    target = directory / f"registry-{binding['registrySha256']}.json"
    if os.path.lexists(target):
        info = target.lstat()
        if info.st_uid != trusted_uid or info.st_mode & 0o022 or _cohort_file(target) != registry_bytes:
            raise HostFailure('retained historical registry is unsafe or changed')
    else:
        _registry_write(target, registry_bytes)
    intent = {'version': 1, 'record': 'historical-cohort-intent', 'operationId': operation_id,
              'sourceSha': source_sha, 'cmsArtifact': cms_artifact,
              'binding': binding, 'receiptSha256': admission['receiptSha256'],
              'cmsRelease': str(cms_release), 'previousManifest': previous,
              'sourceLiveSha256': backup['postCheckpointLiveSha256']}
    if fresh is not None:
        intent["freshComposition"] = {
            **fresh,
            "backupArchiveSha256": backup["archiveSha256"],
            "backupDatabaseSha256": backup["databaseSha256"],
            "backupMediaManifestSha256": backup["mediaManifestSha256"],
            "targetProjection": target_projection,
            "targetRegistryBase64": base64.b64encode(registry_bytes).decode("ascii"),
        }
    state._append(intent)
    return intent


def _commit_historical_cohort(config: dict[str, Any], state: RehearsalState, intent: dict[str, Any]) -> None:
    live = Path(config['cmsDatabase']).resolve(strict=True)
    binding = intent['binding']
    if (sha256_file(live) != binding['candidateDatabaseSha256']
            or str(_current_target(Path(config['currentCms']))) != intent['cmsRelease']):
        raise HostFailure('cohort selection differs from durable activation intent')
    manifest = {**binding, 'version': 2, 'receiptSha256': intent['receiptSha256'],
                'cmsPointer': config['currentCms'], 'cmsRelease': intent['cmsRelease'],
                'cmsArtifactPayloadSha256': intent['cmsArtifact']['payloadSha256'],
                'database': _cohort_database_identity(live)}
    _registry_write(HISTORICAL_REGISTRY_DIRECTORY / 'current.json',
                    (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode())
    _historical_registry_environment(require_cohort=True, config=config)
    state._append({'version': 1, 'record': 'historical-cohort-selected',
                   'operationId': intent['operationId'], 'sourceSha': binding['sourceCommit'], 'manifest': manifest})


def _current_historical_manifest(config: dict[str, Any]) -> Optional[dict[str, Any]]:
    path = HISTORICAL_REGISTRY_DIRECTORY / 'current.json'
    if not os.path.lexists(path):
        return None
    _historical_registry_environment(require_cohort=True, config=config)
    return json.loads(_cohort_file(path))


def _record_historical_recovery_baseline(config: dict[str, Any], state: RehearsalState,
                                         operation_id: str, old_pair: dict[str, Any]) -> None:
    rows = state._operation_rows(operation_id)
    if any(row.get('record') in ('historical-cohort-baseline', 'historical-cohort-restored') for row in rows):
        return
    start = next(row for row in rows if row.get('record') == 'start')
    intent = next((row for row in rows if row.get('record') == 'historical-cohort-intent'), None)
    if 'historicalRegistryManifest' in old_pair:
        previous = old_pair['historicalRegistryManifest']
        if intent is not None and intent['previousManifest'] != previous:
            raise HostFailure('historical recovery baseline differs from activation intent')
    elif intent is not None:
        previous = intent['previousManifest']
    else:
        # Compatibility for a pre-upgrade operation: acquire evidence only while
        # the still-selected old cohort is intact, before replacing its DB.
        previous = _current_historical_manifest(config)
    if previous is None and intent is None:
        return  # A deployment predating historical registries needs no cohort journal.
    if previous is not None and previous.get('cmsRelease') != old_pair.get('cmsPath'):
        raise HostFailure('historical recovery baseline belongs to another CMS release')
    state._append({'version': 1, 'record': 'historical-cohort-baseline',
                   'operationId': operation_id, 'sourceSha': start['sourceSha'],
                   'previousManifest': previous})


def _restore_historical_cohort(config: dict[str, Any], state: RehearsalState, operation_id: str,
                               *, verified_database_sha256: Optional[str] = None) -> None:
    rows = state._operation_rows(operation_id)
    restored = next((row for row in rows if row.get('record') == 'historical-cohort-restored'), None)
    manifest_path = HISTORICAL_REGISTRY_DIRECTORY / 'current.json'
    if restored is not None:
        # Reopen and terminal retries are identity checks only. Editors may have
        # changed the DB contents, but no retry may bless a replacement inode.
        if _cohort_database_identity(Path(config['cmsDatabase']).resolve(strict=True)) != restored['database']:
            raise HostFailure('restored historical cohort database identity changed')
        current = _current_historical_manifest(config)
        if current != restored['manifest']:
            raise HostFailure('restored historical cohort manifest changed')
        return
    baseline = next((row for row in rows if row.get('record') == 'historical-cohort-baseline'), None)
    intent = next((row for row in rows if row.get('record') == 'historical-cohort-intent'), None)
    if any(row.get('record') == 'recovered' for row in rows):
        # Compatibility for old terminal rows: validate, never rebind. If a
        # prior manifest was recorded, its absence is not a valid restored state.
        current = _current_historical_manifest(config)
        previous = baseline['previousManifest'] if baseline is not None else intent['previousManifest'] if intent else None
        if baseline is not None or intent is not None:
            identity = lambda manifest: None if manifest is None else {k: v for k, v in manifest.items() if k != 'database'}
            if identity(current) != identity(previous):
                raise HostFailure('terminal historical cohort differs from its recorded baseline')
        return
    if verified_database_sha256 is None:
        if baseline is not None or intent is not None:
            raise HostFailure('historical cohort rebind requires a verified database restore')
        _current_historical_manifest(config)
        return
    live = Path(config['cmsDatabase']).resolve(strict=True)
    if (not SHA256_RE.fullmatch(verified_database_sha256) or sha256_file(live) != verified_database_sha256):
        raise HostFailure('historical cohort restore database differs from verified backup')
    if baseline is None:
        if intent is None and not os.path.lexists(manifest_path):
            return
        raise HostFailure('historical recovery baseline was not captured before restore')
    previous = baseline['previousManifest']
    if os.path.lexists(manifest_path):
        current = json.loads(_cohort_file(manifest_path))
        allowed = {operation_id, previous.get('operationId') if previous else None}
        if current.get('operationId') not in allowed:
            raise HostFailure('another historical cohort is selected during recovery')
    if previous is None:
        if os.path.lexists(manifest_path):
            manifest_path.unlink()
            fd = os.open(manifest_path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        manifest = None
    else:
        manifest = {**previous, 'database': _cohort_database_identity(live)}
        _validate_registry_cohort(manifest, config=config)
        _registry_write(manifest_path, (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode())
        _historical_registry_environment(require_cohort=True, config=config)
    state._append({'version': 1, 'record': 'historical-cohort-restored', 'operationId': operation_id,
                   'sourceSha': baseline['sourceSha'], 'manifest': manifest,
                   'database': _cohort_database_identity(live), 'databaseSha256': verified_database_sha256})


def _historical_registry_environment(directory: Optional[Path] = None, *,
                                     trusted_uid: int = 0, require_cohort: bool = False,
                                     config: Optional[dict[str, Any]] = None) -> dict[str, str]:
    directory = directory if directory is not None else HISTORICAL_REGISTRY_DIRECTORY
    if not directory.is_absolute() or str(directory) != os.path.normpath(str(directory)):
        raise HostFailure('registry directory must be canonical')
    for parent in (directory, *directory.parents):
        try:
            info = parent.lstat()
        except OSError as error:
            raise HostFailure('registry manifest directory unavailable') from error
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, trusted_uid)
                or info.st_mode & 0o022):
            raise HostFailure('registry directory ownership or mode unsafe')

    def read_trusted(path: Path) -> bytes:
        try:
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != trusted_uid or info.st_nlink != 1
                    or info.st_mode & 0o022 or info.st_size > 8 * 1024 * 1024):
                raise HostFailure('registry file ownership or mode unsafe')
            fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
            try:
                actual = os.fstat(fd)
                if (actual.st_dev, actual.st_ino, actual.st_size) != (info.st_dev, info.st_ino, info.st_size):
                    raise HostFailure('registry file changed while opening')
                with os.fdopen(fd, 'rb', closefd=False) as stream:
                    return stream.read(8 * 1024 * 1024 + 1)
            finally:
                os.close(fd)
        except OSError as error:
            raise HostFailure('registry manifest or file unavailable') from error

    try:
        manifest_bytes = read_trusted(directory / 'current.json')
        manifest = json.loads(manifest_bytes)
    except (ValueError, UnicodeError) as error:
        raise HostFailure('registry manifest malformed') from error
    if (not isinstance(manifest, dict) or manifest.get('version') not in (1, 2) or
            any(not isinstance(manifest.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', manifest[k])
                for k in ('registrySha256', 'migrationPlanDigest', 'sourceDatabaseSha256')) or
            not isinstance(manifest.get('sourceCommit'), str) or not re.fullmatch(r'[a-f0-9]{40}', manifest['sourceCommit'])):
        raise HostFailure('registry manifest identity malformed')
    if require_cohort or manifest.get('version') == 2:
        _validate_registry_cohort(manifest, config=config)
    digest = manifest['registrySha256']
    path = directory / f'registry-{digest}.json'
    payload = read_trusted(path)
    if hashlib.sha256(payload).hexdigest() != digest:
        raise HostFailure('registry digest mismatch')
    try:
        entries = json.loads(payload)
    except (ValueError, UnicodeError) as error:
        raise HostFailure('registry file malformed') from error
    if not isinstance(entries, list):
        raise HostFailure('registry file malformed')
    return {'CONTENT_HISTORICAL_EXCEPTIONS_FILE': str(path), 'CONTENT_HISTORICAL_EXCEPTIONS_SHA256': digest,
            'IKPK_HISTORICAL_REGISTRY_MANIFEST_SHA256': hashlib.sha256(manifest_bytes).hexdigest()}


def _extract_candidate_capture_source(archive_path: Path, expected_sha: str, destination: Path,
                                      source_sha: Optional[str] = None) -> None:
    """Extract only the independently pinned archive into new private inodes."""
    data = _cohort_file(archive_path, maximum=256 * 1024 * 1024)
    if not SHA256_RE.fullmatch(str(expected_sha or '')) or sha256_file_bytes(data) != expected_sha:
        raise HostFailure('candidate capture proof archive digest differs from admission')
    if os.path.lexists(destination):
        raise HostFailure('candidate capture source destination already exists')
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:*') as archive:
            if source_sha is not None and archive.pax_headers.get('comment') != source_sha:
                raise HostFailure('candidate capture proof revision differs from admission')
            seen = set(); members = archive.getmembers(); size = 0
            allowed_files = SEMINAR_PROOF_REQUIRED | SEMINAR_PROOF_MANAGED_CONTENT
            for member in members:
                relative = Path(member.name)
                name = relative.as_posix()
                allowed = (relative.parts and (relative.parts[0] == 'web'
                    or name.startswith('cms/src/components/') or name in allowed_files
                    or (member.isdir() and any(item.startswith(name + '/') for item in allowed_files))))
                if (not allowed or relative.is_absolute() or '..' in relative.parts or name in seen
                        or not (member.isfile() or member.isdir()) or member.size > 20_000_000):
                    raise HostFailure('candidate capture proof has unsafe archive members')
                seen.add(name); size += member.size
                if size > 512_000_000:
                    raise HostFailure('candidate capture proof exceeds extraction limit')
            if not SEMINAR_PROOF_REQUIRED.issubset(seen):
                raise HostFailure('candidate capture proof lacks required inputs')
            if seen & SEMINAR_PROOF_MANAGED_PDF_SCHEMAS and not SEMINAR_PROOF_MANAGED_PDF_SCHEMAS.issubset(seen):
                raise HostFailure('candidate capture proof has incomplete managed PDF schemas')
            destination.mkdir(mode=0o755)
            for member in members:
                target = destination / member.name
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True, mode=0o755)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                stream = archive.extractfile(member)
                if stream is None:
                    raise HostFailure('candidate capture proof member unreadable')
                with target.open('xb') as output:
                    shutil.copyfileobj(stream, output)
                    os.fchmod(output.fileno(), 0o555 if member.mode & 0o111 else 0o444)
            for directory in [destination, *(p for p in destination.rglob('*') if p.is_dir())]:
                os.chmod(directory, 0o555)
    except (tarfile.TarError, OSError) as error:
        raise HostFailure('candidate capture proof archive could not be extracted') from error


def _prepare_capture_web_dependencies(config: dict[str, Any], source_root: Path, seal_root: Path) -> Path:
    """Install exact admitted web lock under the isolated dependency UID, then seal it."""
    installer = _dependency_installer_account(config)
    runtime = _dependency_install_runtime(config)
    inputs = {name: _cohort_file(source_root / 'web' / name) for name in ('package.json', 'package-lock.json')}
    outer = seal_root / 'install'; outer.mkdir(mode=0o710)
    os.chown(outer, 0, installer.pw_gid); os.chmod(outer, 0o710)
    work = outer / 'work'; work.mkdir(mode=0o700)
    os.chown(work, installer.pw_uid, installer.pw_gid)
    try:
        for name, data in inputs.items():
            path = work / name; path.write_bytes(data); os.chmod(path, 0o600)
            os.chown(path, installer.pw_uid, installer.pw_gid)
        _run_private_dependency_install(work, installer, runtime, ['ci', '--no-audit', '--no-fund'])
        for name, data in inputs.items():
            if _cohort_file(work / name) != data:
                raise HostFailure('capture dependency installer changed admitted package input')
        destination = seal_root / 'node_modules'
        _copy_sealed_dependency_tree(work / 'node_modules', destination)
        return destination
    finally:
        shutil.rmtree(outer)


def _run_private_candidate_capture(config: dict[str, Any], web: Path, output: Path,
                                   environment: dict[str, str], args: list[str]) -> None:
    installer = _dependency_installer_account(config)
    runtime = _dependency_install_runtime(config)
    _assert_dependency_installer_idle(installer.pw_uid)
    unit = f'ikpk-capture-check-{uuid.uuid4().hex}.service'
    command = ['/usr/bin/systemd-run', '--wait', '--collect', '--pipe', f'--unit={unit}',
               f'--uid={installer.pw_uid}', f'--gid={installer.pw_gid}', f'--working-directory={web}']
    properties = ['Type=exec', 'Restart=no', 'RuntimeMaxSec=1770s', 'TimeoutStopSec=15s', 'KillMode=control-group',
                  'SendSIGKILL=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict',
                  'ProtectHome=yes', 'ProtectControlGroups=yes', 'RestrictNamespaces=yes', 'PrivateTmp=yes',
                  'PrivateDevices=yes', 'RestrictSUIDSGID=yes', 'UMask=0077',
                  'InaccessiblePaths=-/etc/ikpk -/etc/ikpk-cms', f'ReadWritePaths={output}']
    command += [f'--property={value}' for value in properties]
    command += ['/usr/bin/env', '-i', *(f'{key}={value}' for key, value in environment.items()),
                runtime['nodeBinary'], str(web/'node_modules/.bin/tsx'),
                str(web/'scripts/capture-content-snapshot.ts'), *args]
    try:
        run(command, timeout=1800)
    finally:
        run(['/usr/bin/systemctl', 'stop', unit], timeout=30, check=False)
        _assert_dependency_installer_idle(installer.pw_uid)


def _candidate_capture_identity(candidate: Path, expected_sha: str) -> dict[str, Any]:
    identity = _cohort_database_identity(candidate)
    for suffix in ('-wal', '-shm'):
        sidecar = Path(str(candidate) + suffix)
        if os.path.lexists(sidecar):
            if sidecar.is_symlink():
                raise HostFailure('candidate sidecar must not be a symlink')
            _cohort_database_identity(sidecar)
            if suffix == '-wal' and sidecar.stat().st_size:
                raise HostFailure('candidate has pending WAL during capture')
    if sha256_file(candidate) != expected_sha:
        raise HostFailure('candidate changed during capture')
    return identity


def _capture_filesystem_type(path: Path) -> str:
    result = run(['/usr/bin/findmnt', '--noheadings', '--output', 'FSTYPE', '--target', str(path)], timeout=15)
    return result.stdout.strip()


@contextmanager
def _capture_seal_workspace(config: dict[str, Any], operation_id: str, installer: Any,
                            capture: Path, *, trusted_uid: int = 0):
    """Use a private disk-backed, operation-scoped workspace; recover only its own orphan."""
    if not isinstance(operation_id, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', operation_id):
        raise HostFailure('candidate capture operation id is invalid')
    release = Path(config['releaseRoot'])
    if not release.is_absolute() or release.resolve(strict=True) != release:
        raise HostFailure('capture release root is not canonical')
    parent = release.parent
    _protected_dependency_path(parent, directory=True, trusted_uid=trusted_uid)
    if _capture_filesystem_type(parent) not in ('ext4', 'xfs', 'btrfs', 'zfs'):
        raise HostFailure('candidate capture requires a supported disk filesystem')
    base = parent / '.ikpk-capture-checks'
    try:
        base.mkdir(mode=0o711)
        os.chmod(base, 0o711)
    except FileExistsError:
        pass
    info = base.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != trusted_uid:
        raise HostFailure('candidate capture workspace parent is unsafe')
    if stat.S_IMODE(info.st_mode) == 0o700:
        os.chmod(base, 0o711)  # Recover interruption between mkdir and chmod.
    elif stat.S_IMODE(info.st_mode) != 0o711:
        raise HostFailure('candidate capture workspace parent is unsafe')
    _protected_dependency_path(base, directory=True, trusted_uid=trusted_uid)
    if _capture_filesystem_type(base) not in ('ext4', 'xfs', 'btrfs', 'zfs'):
        raise HostFailure('candidate capture workspace requires a supported disk filesystem')
    lock_path = base / ('.lock-' + operation_id)
    lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        lock_info = os.fstat(lock_fd)
        if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != trusted_uid
                or lock_info.st_nlink != 1 or stat.S_IMODE(lock_info.st_mode) != 0o600):
            raise HostFailure('candidate capture workspace lock is unsafe')
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise HostFailure('candidate capture workspace is already in use') from error
        work = base / operation_id
        if not shutil.rmtree.avoids_symlink_attacks:
            raise HostFailure('safe candidate capture workspace cleanup is unavailable')
        _assert_dependency_installer_idle(installer.pw_uid)
        if os.path.lexists(work):
            info = work.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != trusted_uid
                    or not (stat.S_IMODE(info.st_mode) == 0o700
                            or (info.st_gid == installer.pw_gid and stat.S_IMODE(info.st_mode) == 0o710))):
                raise HostFailure('candidate capture orphan is unsafe; manual recovery required')
            shutil.rmtree(work)
        # Two copies of the source media may coexist; the reserve covers the
        # admitted proof, npm install/cache, sealed web dependencies and metadata.
        required = 2 * _filesystem_bytes(capture, required=True, strict_tree=True) + 2 * 1024**3
        if shutil.disk_usage(base).free < required:
            raise HostFailure(f'candidate capture insufficient free space: need {required} bytes')
        work.mkdir(mode=0o700)
        os.chown(work, trusted_uid, installer.pw_gid); os.chmod(work, 0o710)
        try:
            yield work
        finally:
            _assert_dependency_installer_idle(installer.pw_uid)
            shutil.rmtree(work)
    finally:
        os.close(lock_fd)



@contextmanager
def _verify_candidate_capture(config: dict[str, Any], source_root: Path, capture: Path,
                              candidate: Path, binding: dict[str, Any], provenance: dict[str, Any]) -> dict[str, Any]:
    """Run admitted capture from root-owned copies against the approved cohort."""
    expected_db = binding.get('candidateDatabaseSha256')
    registry = Path(binding.get('registryPath', ''))
    expected_registry = binding.get('registrySha256')
    proof = provenance.get('seminarProofArtifact')
    if (not SHA256_RE.fullmatch(str(expected_db or '')) or not SHA256_RE.fullmatch(str(expected_registry or ''))
            or not isinstance(proof, dict) or proof.get('payloadSha256') != binding.get('proofArtifactSha256')
            or proof.get('sourceSha') != binding.get('sourceCommit')):
        raise HostFailure('candidate capture admission digests malformed or unbound')
    def checked_inputs():
        identity = _candidate_capture_identity(candidate, expected_db)
        if sha256_file(capture / 'database.sqlite') != expected_db:
            raise HostFailure('capture database differs from candidate')
        if sha256_file_bytes(_cohort_file(registry)) != expected_registry:
            raise HostFailure('candidate capture registry changed')
        return identity, _tree_sha256(capture)
    before = checked_inputs()
    # New inodes under a root-owned disk workspace cannot be changed by CMS.
    installer = _dependency_installer_account(config)
    with _capture_seal_workspace(config, binding.get('operationId'), installer, capture) as sealed:
        source = sealed / 'source'
        _extract_candidate_capture_source(source_root / '.ikpk-seminar-proof.tar.gz',
                                          proof['payloadSha256'], source, proof['sourceSha'])
        deps = _prepare_capture_web_dependencies(config, source, sealed)
        (source / 'web/node_modules').symlink_to(deps, target_is_directory=True)
        bundle = sealed / 'capture'
        _copy_sealed_dependency_tree(capture, bundle)
        registry_copy = sealed / 'registry.json'
        registry_copy.write_bytes(_cohort_file(registry)); os.chmod(registry_copy, 0o444)
        if (sha256_file_bytes(_cohort_file(registry_copy)) != expected_registry
                or _tree_sha256(bundle) != before[1] or sha256_file(bundle / 'database.sqlite') != expected_db):
            raise HostFailure('sealed candidate inputs differ from admitted originals')
        manifest_bytes = _cohort_file(bundle / 'manifest.json')
        manifest = json.loads(manifest_bytes)
        if (manifest.get('databaseSha256') != expected_db or manifest.get('sourceSha') != binding.get('sourceCommit')
                or manifest.get('operationId') != binding.get('operationId')):
            raise HostFailure('candidate capture manifest differs from registry admission')
        output = sealed / 'output'; output.mkdir(mode=0o700)
        os.chown(output, installer.pw_uid, installer.pw_gid)
        web = source / 'web'
        environment = {'CONTENT_SNAPSHOT_DIR': str(output),
            'CONTENT_HISTORICAL_EXCEPTIONS_FILE': str(registry_copy),
            'CONTENT_HISTORICAL_EXCEPTIONS_SHA256': expected_registry}
        args = ['--server-capture', str(bundle)]
        if config.get('profile') == 'production-paired':
            args = ['--server-capture', '--profile', 'production-static', str(bundle)]
        _run_private_candidate_capture(config, web, output, environment, args)
        if checked_inputs() != before:
            raise HostFailure('candidate or sealed capture changed during verification')
        try:
            snapshot = json.loads(_cohort_file(output / 'snapshot.json'))
        except (OSError, ValueError) as error:
            raise HostFailure('candidate capture did not produce a valid snapshot') from error
        if snapshot.get('captureProof', {}).get('databaseDigest') != expected_db:
            raise HostFailure('candidate snapshot proof differs from approved database')
        yield {'database': before[0], 'databaseSha256': expected_db, 'captureTreeSha256': before[1],
               'registrySha256': expected_registry, 'proofArtifactSha256': proof['payloadSha256'],
               'sealedDatabase': bundle / 'database.sqlite',
               **({"targetProjection": _production_target_projection(
                   snapshot, manifest_bytes, _cohort_file(bundle / "media-manifest.json"))}
                  if config.get("profile") == "production-paired" else {})}


def _build_static(config: dict[str, Any], source_root: Path, capture: Path,
                  read_only_paths: Optional[list[Path]] = None,
                  chat_loader_src: Optional[str] = None,
                  operation_id: Optional[str] = None,
                  reused_capture: Optional[dict[str, str]] = None,
                  reuse_snapshot: bool = False,
                  staging194_registration_links: bool = False) -> tuple[Path, str]:
    if staging194_registration_links and (config.get("profile", "staging194") != "staging194"
            or config.get("siteBaseUrl") != "https://194.226.99.10" or chat_loader_src is not None):
        raise HostFailure("original registration links are restricted to paired staging194 publication")
    if chat_loader_src is not None and (config.get("profile", "staging194") not in ("staging194", "production-static")
                                        or chat_loader_src != STAGING194_CHAT_LOADER_SRC):
        raise HostFailure("only staging194 static-main may use the owner-approved chat loader; production-static uses the production profile")
    maintenance_banner = _maintenance_banner(config)
    web = source_root / "web"
    _validate_prepared_web_dependencies(source_root)
    initial_prod = config.get("profile") == "initial-prod"
    production_static = config.get("profile") in ("production-static", "production-paired")
    capture_environment = {"CONTENT_SNAPSHOT_DIR": str(web / ".snapshot")}
    needs_history = (web / 'scripts/lib/historical-exceptions.ts').is_file()
    history = _historical_registry_environment(require_cohort=True, config=config) if needs_history else {}
    capture_environment.update(history)
    if initial_prod:
        capture_environment.update({"INITIAL_PROD_PROFILE": "1", "DEPLOY_MODE": "prod", "PAYMENT_ROLE": "prod",
                                   "PAYMENT_ENDPOINT_PROD": INITIAL_PROD_PAYMENT_ENDPOINT,
                                   "CHAT_LOADER_SRC": INITIAL_PROD_CHAT_LOADER_SRC})
        capture_args = ["--server-capture", "--profile", "initial-prod", str(capture)]
        build_script = "build"
        dist_name = "dist"
    elif production_static:
        capture_environment.update({"INITIAL_PROD_PROFILE": "1", "DEPLOY_MODE": "prod", "PAYMENT_ROLE": "prod",
                                   "PAYMENT_ENDPOINT_PROD": INITIAL_PROD_PAYMENT_ENDPOINT,
                                   "CHAT_LOADER_SRC": INITIAL_PROD_CHAT_LOADER_SRC})
        capture_args = ["--server-capture", "--profile", "production-static", str(capture)]
        build_script = "build"
        dist_name = "dist"
    else:
        capture_environment.update({"DEMO_PROFILE": "demo193", "DEPLOY_MODE": "stand", "PAYMENT_ROLE": "ci",
                                   "DEMO_FORMS": "stub", "CHAT_LOADER_SRC": chat_loader_src or "none",
                                   "CHAT_OFFLINE_MESSAGE": "absent", "DEMO_SITE_URL": config["siteBaseUrl"]})
        capture_args = ["--server-capture", str(capture)]
        build_script = "build:demo193"
        dist_name = "dist-demo193"
    if not reuse_snapshot:
        _run_as_cms(config, web, [str(web / "node_modules/.bin/tsx"),
            str(web / "scripts/capture-content-snapshot.ts"), *capture_args], timeout=1800,
            environment=capture_environment, read_only_path=read_only_paths)
    build_environment = dict(capture_environment, MAINTENANCE_BANNER=maintenance_banner)
    if (config.get("profile", "staging194") == "staging194"
            and config.get("siteBaseUrl") == "https://194.226.99.10"
            and config.get("staticMainReleasePolicy") == "ci-only-approved"):
        build_environment["STAGING194_MANAGED_PDF_RECEIVER"] = "1"
    if chat_loader_src is not None and config.get("profile", "staging194") == "staging194":
        build_environment["CHAT_LOADER_PROFILE"] = "staging194-static-main"
    build_command = ["/usr/bin/npm", "run", build_script]
    registration_proof = None
    if staging194_registration_links:
        build_command += ["--", "--staging194-registration-links"]
        build_now = datetime.now(timezone.utc).isoformat()
        build_environment["SEMINAR_BUILD_NOW"] = build_now
        registration_proof = {
            "buildNow": build_now,
            "snapshotFileSha256": sha256_file(web / ".snapshot/snapshot.json"),
        }
    _run_as_cms(config, web, build_command, timeout=1800,
                environment=build_environment, read_only_path=read_only_paths)
    if registration_proof and registration_proof["snapshotFileSha256"] != sha256_file(web / ".snapshot/snapshot.json"):
        raise HostFailure("paired staging194 snapshot changed during the build")
    if needs_history and _historical_registry_environment(require_cohort=True, config=config) != history:
        raise HostFailure('registry changed during capture or build')
    dist = web / dist_name
    if not dist.is_dir() or dist.is_symlink():
        raise HostFailure(f"static build did not produce a real {dist_name} directory")
    snapshot = json.loads((web / ".snapshot/snapshot.json").read_text(encoding="utf-8"))
    source_identity = json.loads((source_root / ".ikpk-rehearsal-ci.json").read_text(encoding="utf-8"))
    if initial_prod or production_static:
        proof = snapshot.get("captureProof", {})
        expected_policy = "initial-production" if initial_prod else "production-static"
        expected_capture_id = INITIAL_PROD_OPERATION_ID if initial_prod else operation_id
        if (snapshot.get("sourcePolicy") != expected_policy or snapshot.get("sourceAge") != "source-bound"
                or snapshot.get("origin", {}).get("sourceId") != "initial-prod-server-db"
                or proof.get("captureId") != expected_capture_id
                or proof.get("sourceSha") != source_identity.get("sourceSha")
                or proof.get("runId") != source_identity.get("runId")
                or proof.get("attempt") != source_identity.get("attempt")
                or proof.get("targetHost") != INITIAL_PROD_HOST or proof.get("siteUrl") != "https://ikpk.su"):
            raise HostFailure("initial-prod capture proof differs from exact source/run/target admission")
    if registration_proof:
        proof_path = dist / ".ikpk-registration-proof.json"
        durable_json(proof_path, registration_proof)
        os.chmod(proof_path, 0o644)
    release = {"commit": source_identity["sourceSha"], "operationId": operation_id or capture.parent.name,
               "snapshotId": snapshot.get("snapshotId"),
               "staticTreeSha256": _tree_sha256(dist)}
    if reused_capture is not None:
        release["reusedCapture"] = reused_capture
    if not isinstance(release["snapshotId"], str) or not release["snapshotId"].startswith("snap:"):
        raise HostFailure("static candidate snapshot ID is missing")
    durable_json(dist / "release.json", release)
    os.chmod(dist / "release.json", 0o644)
    digest = _tree_sha256(dist)
    return dist, digest


def _read_served_release(config: dict[str, Any]) -> dict[str, Any]:
    result = run(["/usr/bin/curl", "--fail", "--silent", "--show-error", "--max-time", "15",
                 config["siteReleaseUrl"]], timeout=20)
    try:
        release = json.loads(result.stdout)
    except ValueError as error:
        raise HostFailure("served /release.json is malformed") from error
    if not isinstance(release, dict):
        raise HostFailure("served /release.json is malformed")
    return release


def _served_release_matches(config: dict[str, Any], source_sha: str, operation_id: str,
                            digest: str) -> dict[str, Any]:
    release = _read_served_release(config)
    if (release.get("commit") != source_sha or release.get("operationId") != operation_id or
            release.get("staticTreeSha256") != digest):
        raise HostFailure("served /release.json does not identify the admitted static candidate")
    return release


def _reopen(config: dict[str, Any], state: RehearsalState, operation_id: str) -> None:
    state.assert_terminal_reopen_allowed(operation_id)
    if state._read_marker() is None:
        if not all(run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode == 0
                   for unit in config["writerUnits"]):
            raise HostFailure("committed writers are not active; retry static-publish to finalize")
        return
    _set_flag(config, False)
    _write_gate(config, False)
    run(["/usr/bin/systemctl", "start", *config["writerUnits"]], timeout=120)
    state.finalize(operation_id, lambda: all(
        run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode == 0
        for unit in config["writerUnits"]))


def _backup_manifest(config: dict[str, Any], operation_id: str, directory: Optional[Path] = None) -> dict[str, Any]:
    server_directory = Path(config["backupRoot"]) / operation_id
    is_offhost_copy = directory is not None
    directory = directory or server_directory
    try:
        manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        archive = directory / "backup.tar"
    except (OSError, ValueError) as error:
        raise HostFailure("operation has no complete immutable backup") from error
    if is_offhost_copy:
        try:
            host_manifest = json.loads((server_directory / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise HostFailure("server backup manifest is unavailable for off-host verification") from error
        expected_archive_sha = host_manifest.get("archiveSha256")
        if host_manifest.get("managedPdfStateSha256") != manifest.get("managedPdfStateSha256"):
            raise HostFailure("managed PDF backup history does not match the server manifest digest")
    else:
        expected_archive_sha = manifest.get("archiveSha256")
    if manifest.get("operationId") != operation_id or not SHA256_RE.fullmatch(expected_archive_sha or ""):
        raise HostFailure("backup manifest is not bound to the operation")
    if sha256_file(archive) != expected_archive_sha:
        raise HostFailure("server backup archive changed after capture")
    if (directory / "database.sqlite").exists() or "privateDocuments" in manifest:
        _verify_private_pdf_backup(directory, manifest)
    _verify_backup_managed_pdf_state(directory, manifest)
    return {**manifest, "archiveSha256": expected_archive_sha}


def _seal_staging_local_backup(config: dict[str, Any], state: RehearsalState,
                               operation_id: str, source_sha: str,
                               manifest: dict[str, Any], *, create: bool) -> None:
    """Bind the actual local recovery source to the durable operation journal."""
    if config.get("profile", "staging194") != "staging194":
        raise HostFailure("staging local backup policy is invalid for this profile")
    rows = [r for r in state._operation_rows(operation_id) if r.get("record") == "staging-local-backup-sealed"]
    path = Path(config["backupRoot"]) / operation_id / "manifest.json"
    expected = {"version": 1, "record": "staging-local-backup-sealed", "operationId": operation_id,
                "sourceSha": source_sha, "archiveSha256": manifest["archiveSha256"],
                "manifestSha256": sha256_file(path)}
    if not rows and create:
        state._append(expected)
    elif len(rows) != 1 or rows[0] != expected:
        raise HostFailure("local backup digest differs from its operation journal seal")


def _import_offhost_backup(config: dict[str, Any], operation_id: str, payload: bytes,
                           expected_sha256: str) -> Path:
    try:
        server_manifest = json.loads((Path(config["backupRoot"]) / operation_id / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("durable server backup manifest is unavailable for recovery import") from error
    if server_manifest.get("operationId") != operation_id or not SHA256_RE.fullmatch(server_manifest.get("archiveSha256", "")):
        raise HostFailure("durable server backup manifest is not bound to this recovery operation")
    if expected_sha256 != server_manifest["archiveSha256"]:
        raise HostFailure("off-host recovery archive is not the exact server-captured backup")
    if not SHA256_RE.fullmatch(expected_sha256) or sha256_file_bytes(payload) != expected_sha256:
        raise HostFailure("off-host recovery archive bytes do not match their supplied digest")
    operation_dir = Path(config["backupRoot"]) / operation_id
    if operation_dir.is_symlink() or not operation_dir.is_dir():
        raise HostFailure("operation backup directory is unavailable for verified recovery import")
    destination = operation_dir / "offhost-backup"
    if os.path.lexists(destination):
        if destination.is_symlink() or not (destination / "backup.tar").is_file():
            raise HostFailure("existing off-host recovery import belongs to different bytes")
        _backup_manifest(config, operation_id, destination)
        return destination
    temporary = operation_dir / f".offhost-backup.new-{os.getpid()}"
    temporary.mkdir(mode=0o700)
    try:
        with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as source:
            seen = set()
            for member in source.getmembers():
                relative = Path(member.name)
                if relative.is_absolute() or not member.name or any(part in (".", "..") for part in relative.parts):
                    raise HostFailure("off-host backup contains an unsafe path")
                name = relative.as_posix()
                if name in seen or not (member.isdir() or member.isfile()):
                    raise HostFailure("off-host backup has duplicate or unsupported members")
                seen.add(name)
                target = temporary / relative
                if target == temporary or temporary not in target.parents:
                    raise HostFailure("off-host backup member escapes its operation directory")
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True, mode=0o700)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    stream = source.extractfile(member)
                    if stream is None:
                        raise HostFailure("off-host backup contains an unreadable member")
                    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
                    with os.fdopen(fd, "wb") as output:
                        shutil.copyfileobj(stream, output)
                        output.flush()
                        os.fsync(output.fileno())
        manifest = json.loads((temporary / "manifest.json").read_text(encoding="utf-8"))
        media_bytes = (temporary / "media-manifest.json").read_bytes()
        database = temporary / "database.sqlite"
        if manifest.get("operationId") != operation_id or sha256_file(database) != manifest.get("databaseSha256"):
            raise HostFailure("off-host database bytes do not match the operation backup manifest")
        if sha256_file(temporary / "media-manifest.json") != manifest.get("mediaManifestSha256"):
            raise HostFailure("off-host media manifest bytes do not match the operation backup manifest")
        _verify_private_pdf_backup(temporary, manifest)
        if server_manifest.get("managedPdfStateSha256") != manifest.get("managedPdfStateSha256"):
            raise HostFailure("managed PDF backup history does not match the server manifest digest")
        _verify_backup_managed_pdf_state(temporary, manifest)
        registry = temporary / "historical-registry.json"
        registry_digest = manifest.get("historicalRegistrySha256")
        if registry_digest is not None or os.path.lexists(registry):
            raw = _cohort_file(registry)
            if sha256_file_bytes(raw) != registry_digest or not isinstance(json.loads(raw), list):
                raise HostFailure("off-host historical registry differs from the operation backup manifest")
        media_doc = json.loads(media_bytes)
        media = media_doc.get("media") if isinstance(media_doc, dict) else media_doc
        if not isinstance(media, list):
            raise HostFailure("off-host media manifest is malformed")
        for item in media:
            relative = Path(item.get("file", ""))
            if not item.get("file") or relative.is_absolute() or any(part in (".", "..") for part in relative.parts):
                raise HostFailure("off-host media inventory contains an unsafe path")
            copied = temporary / relative
            if copied.is_symlink() or not copied.is_file() or sha256_file(copied) != item.get("sha256") or copied.stat().st_size != item.get("size"):
                raise HostFailure("off-host media bytes do not match the captured inventory")
        import sqlite3
        checked = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            if checked.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise HostFailure("off-host database failed SQLite integrity verification")
        finally:
            checked.close()
        archive_fd = os.open(temporary / "backup.tar", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(archive_fd, "wb") as archive_file:
            archive_file.write(payload)
            archive_file.flush()
            os.fsync(archive_file.fileno())
        manifest["archiveSha256"] = expected_sha256
        durable_json(temporary / "manifest.json", manifest)
        os.replace(temporary, destination)
        fd = os.open(operation_dir, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return destination
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise


def _cms_update(config: dict[str, Any], state: RehearsalState, args: argparse.Namespace) -> dict[str, Any]:
    if _uses_staging194_temp(config):
        tempfile.tempdir = str(_validate_staging194_temporary_root(config))
    profile = config.get("profile", "staging194")
    op, sha = args.operation_id, args.source_sha
    requested_local = getattr(args, "staging_local_backup", False)
    local_continue = getattr(args, "staging_local_continue", False)
    if local_continue and not requested_local:
        raise HostFailure("staging local continuation requires the local backup policy")
    if (requested_local or local_continue) and config.get("profile", "staging194") != "staging194":
        raise HostFailure("staging local backup policy is restricted to staging194")
    prior_start = next((row for row in state._operation_rows(op) if row.get("record") == "start"), None)
    if prior_start and prior_start.get("backupPolicy") == "staging-local-v1" and config.get("profile", "staging194") != "staging194":
        raise HostFailure("staging local backup policy is invalid for this profile")
    if prior_start is None and local_continue:
        raise HostFailure("staging local continuation requires an existing operation")
    if prior_start is not None and prior_start.get("backupPolicy") == "staging-local-v1" and not requested_local:
        raise HostFailure("staging local backup policy must be supplied on continuation")
    if prior_start is not None and prior_start.get("backupPolicy") is None and local_continue:
        raise HostFailure("legacy backup policy cannot use staging local continuation")
    if prior_start is None and profile == "staging194" and hasattr(args, "staging_local_backup") and not requested_local:
        raise HostFailure("new staging194 operation requires the local backup policy")
    backup_policy = prior_start.get("backupPolicy") if prior_start else ("staging-local-v1" if requested_local else None)
    if backup_policy == "staging-local-v1" and getattr(args, "offhost_sha256", None):
        raise HostFailure("staging local backup policy cannot accept an off-host digest")
    if local_continue and not any(row.get("record") == "staging-local-backup-sealed" for row in state._operation_rows(op)):
        raise HostFailure("staging local continuation requires a journaled local backup seal")
    if not SHA_RE.fullmatch(sha):
        raise HostFailure("source SHA must be a full lowercase commit ID")
    try:
        provenance = json.loads(base64.b64decode(args.provenance_b64, validate=True))
    except (ValueError, TypeError) as error:
        raise HostFailure("source CI provenance is not valid base64 JSON") from error
    if profile in ("staging194", "production-paired"):
        _reconcile_paired_managed_pdf_state(config)
    expected_helper_identity = getattr(args, "expected_host_helper_identity", None)
    helper_artifact = None
    if expected_helper_identity is not None:
        if profile != "staging194":
            raise HostFailure("expected host helper identity is supported only for staging194 CMS update")
        helper_artifact = _trusted_host_helper_artifact(provenance, expected_helper_identity)
    elif profile == "staging194" and "hostHelperArtifact" in provenance:
        raise HostFailure("staging194 host helper provenance requires under-lock identity admission")
    if config.get("profile", "staging194") == "initial-prod":
        if op != INITIAL_PROD_OPERATION_ID:
            raise HostFailure("initial-prod accepts only its fixed single-use operation ID")
        if (provenance.get("ref") != "refs/heads/main" or provenance.get("sourceSha") != sha
                or provenance.get("event") != "push" or provenance.get("headBranch") != "main"
                or provenance.get("repository") != "pgorbachev/ikpk"
                or not isinstance(provenance.get("runId"), int) or provenance["runId"] <= 0
                or not isinstance(provenance.get("attempt"), int) or provenance["attempt"] <= 0):
            raise HostFailure("initial-prod source admission must bind exact canonical main push run")
    main_release_admission = _has_main_release_admission(provenance, sha)
    cms_artifact = None
    if profile in ("staging194", "production-paired"):
        _validate_paired_ci_workflows(sha, provenance)
        if profile == "production-paired" and not main_release_admission:
            raise HostFailure("production-paired source archive lacks stable Release and exact-main admission evidence")
        cms_artifact = _trusted_cms_artifact(provenance)
    try:
        phase = state.phase(op)
    except RehearsalRefusal as error:
        if (str(error) == "operation has no maintenance marker or terminal journal record"
                and prior_start is not None and state._read_marker() is None
                and prior_start.get("backupPolicy") == "staging-local-v1"
                and len(state._operation_rows(op)) == 1
                and not state._is_terminal(op)):
            phase = {"operationId": op, "sourceSha": prior_start.get("sourceSha"), "phase": "acquiring"}
        else:
            phase = None
    if phase and phase.get("sourceSha") not in (None, sha):
        raise HostFailure("operation ID is already bound to another source SHA")
    source_root = _candidate_root(config, sha, op)
    if phase:
        start_record = next((row for row in state._operation_rows(op) if row.get("record") == "start"), None)
        if profile in ("staging194", "production-paired"):
            if not start_record or start_record.get("cmsArtifact") != cms_artifact:
                raise HostFailure("operation journal CMS artifact identity differs from trusted provenance")
            if ((helper_artifact is not None or "hostHelperArtifact" in start_record)
                    and (start_record.get("hostHelperArtifact") != helper_artifact
                         or start_record.get("hostHelperRuntimeIdentity") != expected_helper_identity)):
                raise HostFailure("operation journal host helper identity differs from trusted provenance")
            _validate_prepared_cms_candidate(config, source_root, op, provenance,
                allow_runtime_updater=phase.get("phase") == "cms-activated")
    proof_record = next((row.get("proof") for row in state._operation_rows(op) if row.get("record") == "seminar-proof-admitted"), None)
    if proof_record is not None and proof_record != provenance.get("seminarProofArtifact"):
        raise HostFailure("seminar proof admission changed or was omitted on resume")
    if phase and phase.get("phase") == "cms-activated":
        if (source_root / "web/scripts/lib/historical-exceptions.ts").is_file():
            _historical_registry_environment(require_cohort=True, config=config)
        manifest = _backup_manifest(config, op)
        _verify_fence(config)
        _wait_health(config["cmsHealthUrl"], 1200)
        proof = _database_process_proof(_service_pid(config["cmsUnit"]), Path(config["cmsDatabase"]))
        if backup_policy == "staging-local-v1":
            _seal_staging_local_backup(config, state, op, sha, manifest, create=False)
            return {"operationId": op, "sourceSha": sha, "phase": "cms-activated",
                    "cmsDatabaseProof": proof, "backupPolicy": backup_policy}
        if not args.offhost_sha256:
            return {"operationId": op, "sourceSha": sha, "phase": "cms-activated",
                    "offhostBackupRequired": True, "backupSha256": manifest["archiveSha256"]}
        if args.offhost_sha256 != manifest["archiveSha256"]:
            raise HostFailure("operator-confirmed off-host backup digest differs from actual captured bytes")
        return {"operationId": op, "sourceSha": sha, "phase": "cms-activated",
                "backupSha256": manifest["archiveSha256"], "cmsDatabaseProof": proof}
    if phase is None:
        if args.offhost_sha256:
            raise HostFailure("off-host confirmation cannot precede initial source preparation and backup")
        state.assert_new_operation_allowed(op, sha)
        if not SHA256_RE.fullmatch(args.archive_sha256 or ""):
            raise HostFailure("source archive SHA-256 is required before acquisition")
        archive_bytes = sys.stdin.buffer.read()
        if not archive_bytes:
            raise HostFailure("admitted source archive is required before acquisition")
        if profile == "production-paired":
            source_root = _extract_source_archive(config, sha, op, archive_bytes, args.archive_sha256,
                                                 provenance, expected_ref="refs/heads/main")
        else:
            source_root = _extract_source_archive(config, sha, op, archive_bytes,
                                                 args.archive_sha256, provenance)
        del archive_bytes
        _prepare_cms_candidate(config, source_root, op, provenance)
    else:
        _validate_prepared_cms_candidate(config, source_root, op, provenance)
    if (_cms_artifact_path(source_root, op) / "scripts/verify-seminar-proof-artifact.py").is_file() and "seminarProofArtifact" not in provenance:
        raise HostFailure("reviewed seminar migration requires source-admitted proof before writer fencing")
    if "seminarProofArtifact" in provenance:
        proof_admission = _verify_seminar_proof(source_root, provenance)
        previous_proof = next((row.get("proof") for row in state._operation_rows(op) if row.get("record") == "seminar-proof-admitted"), None)
        rows = state._operation_rows(op)
        preproof_start_gap = (phase and phase.get("phase") in ("acquiring", "fenced")
                              and prior_start is not None and prior_start.get("backupPolicy") == "staging-local-v1"
                              and all(row.get("record") in ("start", "fenced-baseline") for row in rows))
        if phase and previous_proof != proof_admission and not (preproof_start_gap and previous_proof is None):
            raise HostFailure("seminar proof differs from durable root journal admission")
    site_workspace = None
    if profile == "production-paired" or (profile == "staging194" and config.get("siteBuildWorkspaceRoot")):
        site_workspace = _prepare_paired_site_workspace(config, source_root, sha, op)
    if profile in ("staging194", "production-paired"):
        _validate_prepared_cms_candidate(config, source_root, op, provenance)
    if profile == "staging194" and phase is not None:
        resumed_start = next((row for row in state._operation_rows(op) if row.get("record") == "start"), None)
        resumed_old_pair = resumed_start.get("oldPair") if resumed_start else None
        if not isinstance(resumed_old_pair, dict) or "cmsSourceEnvironment" not in resumed_old_pair:
            raise HostFailure("legacy staging194 operation lacks a source environment snapshot; recover it before activation")
    if profile == "staging194" and phase is None:
        _pre_fence_staging194_process(config)
    if helper_artifact is not None:
        phase = _start_acquisition(config, state, op, sha, cms_artifact=cms_artifact,
            host_helper_artifact=helper_artifact, host_helper_identity=expected_helper_identity,
            **({"backup_policy": backup_policy} if backup_policy else {}))
    elif cms_artifact is not None:
        phase = _start_acquisition(config, state, op, sha, cms_artifact=cms_artifact,
                                   **({"backup_policy": backup_policy} if backup_policy else {}))
    else:
        phase = _start_acquisition(config, state, op, sha,
                                   **({"backup_policy": backup_policy} if backup_policy else {}))
    if "seminarProofArtifact" in provenance and not any(row.get("record") == "seminar-proof-admitted" for row in state._operation_rows(op)):
        state._append({"version": 1, "record": "seminar-proof-admitted", "operationId": op, "sourceSha": sha, "proof": provenance["seminarProofArtifact"]})
    backup_manifest_path = Path(config["backupRoot"]) / op / "manifest.json"
    if not backup_manifest_path.exists():
        _verify_fence(config)
        manifest = _backup(config, op)
    else:
        manifest = _backup_manifest(config, op)
    if backup_policy == "staging-local-v1":
        _seal_staging_local_backup(config, state, op, sha, manifest, create=not local_continue)
        if not local_continue:
            return {"operationId": op, "sourceSha": sha, "phase": phase["phase"],
                    "disposableContinuationRequired": True, "backupPolicy": backup_policy}
    elif not args.offhost_sha256:
        return {"operationId": op, "sourceSha": sha, "phase": phase["phase"],
                "offhostBackupRequired": True, "backupSha256": manifest["archiveSha256"]}
    elif args.offhost_sha256 != manifest["archiveSha256"]:
        raise HostFailure("operator-confirmed off-host backup digest differs from actual captured bytes")
    start = next((row for row in state._operation_rows(op) if row.get("record") == "start"), None)
    if not start or not isinstance(start.get("oldPair", {}).get("cmsPath"), str):
        raise HostFailure("operation journal has no recorded old CMS release for migration provenance")
    if profile == "staging194":
        _preflight_staging194_source(config, source_root, sha, op)
    old_cms_root = Path(start["oldPair"]["cmsPath"])
    operation_root = _cms_artifact_path(source_root, op).parent
    receipt_path = operation_root / "receipt.json"
    organization_bindings = [row for row in state._operation_rows(op) if row.get("record") == "organization-seed-admitted"]
    if len(organization_bindings) > 1 or any(row.get("sourceSha") != sha for row in organization_bindings):
        raise HostFailure("organization seed journal binds a different or ambiguous source")
    organization_seed = organization_bindings[0] if organization_bindings else None
    submissions = [row["control"] for row in state._operation_rows(op) if row.get("record") in ("migration-review-admitted", "migration-review-submitted")]
    review_controls = _effective_migration_reviews(submissions, receipt_path)
    inherited_cohort = _admit_inherited_seminar_cohort(config, old_cms_root) if "seminarProofArtifact" in provenance else None
    inherited_result = {}
    control = None
    review_digest = getattr(args, "migration_review_sha256", None)
    if review_digest is not None:
        if not SHA256_RE.fullmatch(review_digest):
            raise HostFailure("migration review transport digest is invalid")
        raw = sys.stdin.buffer.read(MIGRATION_REVIEW_TRANSPORT_LIMIT + 1)
        if len(raw) > MIGRATION_REVIEW_TRANSPORT_LIMIT or hashlib.sha256(raw).hexdigest() != review_digest:
            raise HostFailure("migration review transport digest mismatch")
        try:
            control = json.loads(raw)
        except ValueError as error:
            raise HostFailure("migration review transport is not JSON") from error
        if not isinstance(control, dict) or control.get("operationId") != op or control.get("sourceSha") != sha:
            raise HostFailure("migration review transport belongs to a different operation")
        seed_binding = control.pop("organizationSeed", None)
        if seed_binding is not None:
            if profile not in ("staging194", "production-paired"):
                raise HostFailure("organization seed is restricted to the approved paired publication profiles")
            if organization_seed and organization_seed["seedSha256"] != seed_binding.get("seedSha256"):
                raise HostFailure("cannot replace an admitted organization seed")
            _store_organization_seed(operation_root, pwd.getpwnam(config["cmsUser"]), seed_binding, op)
            if not organization_seed:
                organization_seed = {"version": 1, "record": "organization-seed-admitted", "operationId": op,
                                     "sourceSha": sha, "seedSha256": seed_binding["seedSha256"]}
                state._append(organization_seed)
        if set(control) != {"operationId", "sourceSha"}:
            _migration_review_arguments(config, operation_root, op, sha, control)
            if inherited_cohort is not None:
                raise HostFailure("inherited cohort cannot accept replacement migration reviews")
            review_controls = _effective_migration_reviews(submissions, receipt_path, control)
            if control not in submissions:
                state._append({"version": 1, "record": "migration-review-submitted", "operationId": op, "sourceSha": sha, "control": control})
        else:
            control = None
    attempt = None
    if "seminarProofArtifact" in provenance:
        attempt = uuid.uuid4().hex
        state._append({"version": 1, "record": "migration-attempt-started", "operationId": op,
                       "sourceSha": sha, "attempt": attempt})
    migration_options = {"organization_seed": organization_seed} if organization_seed else {}
    if "seminarProofArtifact" in provenance:
        migrated = _install_migrated_database(config, source_root, op, old_cms_root, review_controls=review_controls, provenance=provenance, current_review=control, inherited_cohort=inherited_cohort, inherited_result=inherited_result, **migration_options)
    else:
        migrated = _install_migrated_database(config, source_root, op, old_cms_root, provenance=provenance, **migration_options)
    if isinstance(migrated, dict):
        if attempt is None:
            raise HostFailure("migration pause lacks an attempt")
        operation_root = _cms_artifact_path(source_root, op).parent
        with _migration_export_lock(operation_root) as verify_lock:
            capture = _capture_migration_pause(operation_root, op, sha, cms_uid=pwd.getpwnam(config["cmsUser"]).pw_uid, config=config)
            result_path = state.root / f"migration-pause-{attempt}.json"
            if os.path.lexists(result_path):
                raise HostFailure("migration pause result already exists")
            durable_json(result_path, migrated)
            result_sha = hashlib.sha256((json.dumps(migrated, sort_keys=True, separators=(",", ":")) + "\n").encode()).hexdigest()
            verify_lock()
            state._append({"version": 1, "record": "migration-pause-sealed", "operationId": op,
                           "sourceSha": sha, "attempt": attempt, "files": capture["files"],
                           "resultSha256": result_sha})
        return {"operationId": op, "sourceSha": sha, "phase": "fenced", **migrated}
    candidate_db, cms_release, cms_payload_sha = migrated
    capture = _create_capture_bundle(config, op, sha, source_root, candidate_db)
    if profile in ("staging194", "production-paired"):
        _validate_prepared_cms_candidate(config, source_root, op, provenance,
            allow_runtime_updater=True)
    cohort_options = ({"state": state, "operation_id": op, "cohort_admission": inherited_result} if inherited_result else {})
    registry_controls = [item["registryReview"] for item in review_controls if "registryReview" in item]
    if registry_controls:
        binding = json.loads(base64.b64decode(registry_controls[-1]["fileBase64"], validate=True))
        receipt_path = _cms_artifact_path(source_root, op).parent / "receipt.json"
        cohort_options = {"state": state, "operation_id": op, "cohort_admission": {"binding": binding,
            "receiptPath": str(receipt_path), "receiptSha256": sha256_file(receipt_path), "registryPath": binding["registryPath"]}}
    proof = _activate_cms(config, cms_release, candidate_db, capture, source_root, sha, site_workspace,
                          cms_artifact=cms_artifact, **cohort_options)
    _wait_health(config["cmsHealthUrl"], 1200)
    _verify_fence(config)
    state.mark_cms_activated(op)
    backup_evidence = ({"backupPolicy": backup_policy, "localBackupSha256": manifest["archiveSha256"]}
                       if backup_policy == "staging-local-v1" else {"backupSha256": manifest["archiveSha256"]})
    return {"operationId": op, "sourceSha": sha, "phase": "cms-activated", **backup_evidence,
            "captureDirectory": str(capture), "cmsDatabaseProof": proof, "cmsPayloadSha256": cms_payload_sha}


def _retain_payment_terms(tree: Path, source: Path, private: Path, release_id: str) -> None:
    """Bind immutable, non-served evidence to the current -> releases/<id> switch."""
    remote = _publication_remote()
    files = None
    if source != private / release_id:
        files = {name: _cohort_file(source / name, maximum=size)
                 for name, size in remote.PAYMENT_FILES.items()} if source.exists() else {}
    try:
        remote.retain_payment_terms(str(private), str(tree), release_id, files)
    except remote.Refusal as exc:
        raise HostFailure("missing or inconsistent payment terms") from exc


def _store_static(config: dict[str, Any], source_sha: str, operation_id: str, built: Path, digest: str) -> Path:
    root = Path(config["staticReleaseRoot"]).resolve(strict=True)
    destination = root / f"{source_sha}-{operation_id}"
    _retain_payment_terms(built, built.parent / ".payment-terms" / built.name,
                          root.parent / ".payment-terms", destination.name)
    if destination.exists():
        if destination.is_symlink() or _tree_sha256(destination) != digest:
            raise HostFailure("retained static release differs from this candidate")
        return destination
    temporary = root / f".{source_sha}.new-{os.getpid()}"
    if temporary.exists():
        shutil.rmtree(temporary)
    shutil.copytree(built, temporary, symlinks=False)
    if _tree_sha256(temporary) != digest:
        shutil.rmtree(temporary, ignore_errors=True)
        raise HostFailure("static release bytes changed while being retained")
    os.replace(temporary, destination)
    fd = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return destination



STATIC_MAIN_REQUIRED_JOBS = {
    "Capture content snapshot", "Unit and build tests", "Dependency update invariants",
    "Scripts unit tests", "Playwright smoke (desktop + mobile)",
}
STATIC_MAIN_ADDITIONAL_WORKFLOWS = ("Lint and Typecheck", "Security", "Lighthouse CI")


def _validate_paired_ci_workflows(source_sha: str, provenance: dict[str, Any],
                                  subject: str = "paired") -> None:
    if (not SHA_RE.fullmatch(source_sha) or provenance.get("repository") != "pgorbachev/ikpk"
            or provenance.get("ref") != "refs/heads/main" or provenance.get("sourceSha") != source_sha
            or provenance.get("workflow") != "Tests" or provenance.get("workflowName") != "Tests"
            or provenance.get("event") != "push" or provenance.get("headBranch") != "main"
            or provenance.get("status") != "completed" or provenance.get("conclusion") != "success"
            or type(provenance.get("runId")) is not int or provenance["runId"] <= 0
            or type(provenance.get("attempt")) is not int or provenance["attempt"] <= 0
            or provenance.get("requiredJobs") != sorted(STATIC_MAIN_REQUIRED_JOBS)):
        raise HostFailure(f"{subject} source provenance must bind exact-SHA successful main push CI")
    expected_url = f"https://github.com/pgorbachev/ikpk/actions/runs/{provenance['runId']}"
    if provenance.get("runUrl") != expected_url:
        raise HostFailure(f"{subject} Tests run URL does not match its exact run ID")
    additional = provenance.get("additionalWorkflows")
    if not isinstance(additional, list) or len(additional) != len(STATIC_MAIN_ADDITIONAL_WORKFLOWS):
        raise HostFailure(f"{subject} provenance must include Lint and Typecheck, Security, and Lighthouse CI")
    by_name = {proof.get("workflow"): proof for proof in additional if isinstance(proof, dict)}
    if set(by_name) != set(STATIC_MAIN_ADDITIONAL_WORKFLOWS):
        raise HostFailure(f"{subject} provenance is missing an exact main CI workflow proof")
    for workflow in STATIC_MAIN_ADDITIONAL_WORKFLOWS:
        proof = by_name[workflow]
        jobs = proof.get("requiredJobs")
        if (proof.get("headSha") != source_sha or proof.get("event") != "push"
                or proof.get("headBranch") != "main" or proof.get("status") != "completed"
                or proof.get("conclusion") != "success" or type(proof.get("runId")) is not int
                or proof["runId"] <= 0 or type(proof.get("attempt")) is not int or proof["attempt"] <= 0
                or not isinstance(jobs, list) or not jobs
                or any(not isinstance(job, str) or not job for job in jobs)
                or jobs != sorted(set(jobs))
                or proof.get("runUrl") != f"https://github.com/pgorbachev/ikpk/actions/runs/{proof['runId']}"):
            raise HostFailure(f"{subject} {workflow} proof does not bind successful exact-main jobs")


def _static_main_release_policy(config: dict[str, Any]) -> str:
    policy = config.get("staticMainReleasePolicy")
    if policy != "ci-only-approved":
        raise HostFailure("static-main requires the owner's explicit ci-only-approved policy")
    return policy


def _validate_static_main_admission(config: dict[str, Any], source_sha: str,
                                    provenance: dict[str, Any]) -> None:
    if config.get("profile", "staging194") not in ("staging194", "production-static"):
        raise HostFailure("static-main is bound to the staging194 or production-static host profile")
    policy = _static_main_release_policy(config)
    _validate_paired_ci_workflows(source_sha, provenance, subject="static-main")


def _static_main_cms_fingerprint(config: dict[str, Any]) -> dict[str, Any]:
    cms = _current_target(Path(config["currentCms"]))
    database = Path(config["cmsDatabase"]).resolve(strict=True)
    pid = _service_pid(config["cmsUnit"])
    process = _database_process_proof(pid, database)
    uploads = next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                   if item["prefix"] == "/uploads/")
    service = run(["/usr/bin/systemctl", "show", "--property=ActiveState", "--property=SubState",
                   "--property=MainPID", "--property=Environment", "--property=EnvironmentFiles",
                   "--property=FragmentPath", config["cmsUnit"]]).stdout
    env_paths = set(re.findall(r"(?:^|[=\s])(-?/[^\s]+) \(ignore_errors=(?:yes|no)\)", service))
    env_files = []
    for env_path in sorted(env_paths):
        path = Path(env_path.removeprefix("-"))
        try:
            env_files.append({"path": str(path.resolve(strict=True)), "sha256": sha256_file(path)})
        except OSError as error:
            raise HostFailure("CMS environment file disappeared during static-main fingerprinting") from error
    database_files = {}
    for suffix in ("", "-wal"):
        path = Path(str(database) + suffix)
        database_files[suffix or "database"] = sha256_file(path) if path.is_file() else None
    return {
        "cmsPath": str(cms),
        "cmsPayloadSha256": _cms_payload_sha256(cms, uploads),
        "cmsUnit": config["cmsUnit"],
        "cmsMainPid": pid,
        "cmsEnvironmentSha256": hashlib.sha256(service.encode()).hexdigest(),
        "cmsEnvironmentFiles": env_files,
        "databasePath": str(database),
        "databaseProcess": process,
        "databaseFiles": database_files,
        "uploadsRoot": str(uploads),
        "uploadsTreeSha256": _tree_sha256(uploads),
    }


def _static_main_protected_paths(config: dict[str, Any]) -> list[Path]:
    """Protect live CMS inputs from every unprivileged process in static-main."""
    current_cms = _current_target(Path(config["currentCms"]))
    database = Path(config["cmsDatabase"]).resolve(strict=True)
    uploads = next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                   if item["prefix"] == "/uploads/")
    service = run(["/usr/bin/systemctl", "show", "--property=EnvironmentFiles", "--property=FragmentPath",
                   "--property=DropInPaths", config["cmsUnit"]]).stdout
    paths = {current_cms, database.parent, uploads}
    if config.get("currentStatic"):
        paths.add(_current_target(Path(config["currentStatic"])))
    paths.update(Path(item.removeprefix("-")).resolve(strict=True)
                 for item in re.findall(r"(?:^|[=\s])(-?/[^\s]+) \(ignore_errors=(?:yes|no)\)", service))
    values = {}
    for line in service.splitlines():
        key, separator, value = line.partition("=")
        if separator:
            values[key] = value
    fragment = values.get("FragmentPath", "")
    if fragment.startswith("/"):
        paths.add(Path(fragment).resolve(strict=True))
    for item in values.get("DropInPaths", "").split():
        if item.startswith("/"):
            paths.add(Path(item).resolve(strict=True))
    protected = []
    for path in sorted(paths, key=str):
        if not path.is_absolute() or any(char.isspace() for char in str(path)):
            raise HostFailure("static-main protected path is not a safe absolute path")
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise HostFailure("static-main protected path is unavailable or unsafe")
        resolved = path.resolve(strict=True)
        if resolved != path:
            raise HostFailure("static-main protected path is not canonical")
        protected.append(path)
    return protected


def _readonly_database_snapshot(config: dict[str, Any], operation_root: Path) -> Path:
    import sqlite3
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    target = operation_root / "static-main-source.sqlite"
    if target.exists() or target.is_symlink():
        raise HostFailure("static-main read-only database snapshot already exists")
    source = sqlite3.connect(f"file:{live}?mode=ro", uri=True, timeout=10)
    destination = sqlite3.connect(str(target), timeout=10)
    try:
        before = source.execute("PRAGMA data_version").fetchone()[0]
        source.backup(destination)
        destination.commit()
        mode = destination.execute("PRAGMA journal_mode=DELETE").fetchone()[0]
        if str(mode).lower() != "delete":
            raise HostFailure("static-main private SQLite snapshot could not leave WAL mode")
        after = source.execute("PRAGMA data_version").fetchone()[0]
    finally:
        destination.close()
        source.close()
    if before != after:
        target.unlink(missing_ok=True)
        raise HostFailure("CMS database changed during the read-only SQLite snapshot")
    checked = sqlite3.connect(f"file:{target}?mode=ro", uri=True)
    try:
        if checked.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise HostFailure("static-main SQLite snapshot failed integrity_check")
    finally:
        checked.close()
    os.chmod(target, 0o440)
    return target


def _prepare_static_web_dependencies(config: dict[str, Any], source_root: Path,
                                     protected_paths: list[Path]) -> Path:
    web = source_root / "web"
    lockfile = web / "package-lock.json"
    if lockfile.is_symlink() or not lockfile.is_file():
        raise HostFailure("static-main web package lock is missing or unsafe")
    lock_sha = sha256_file(lockfile)
    dependencies = web / "node_modules"
    if os.path.lexists(dependencies):
        raise HostFailure("static-main web dependency path is already occupied")
    _run_as_cms(config, web, ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"], timeout=1800,
                read_only_path=protected_paths)
    if sha256_file(lockfile) != lock_sha:
        raise HostFailure("static-main npm ci changed the admitted web lockfile")
    return _validate_prepared_web_dependencies(source_root)


def _static_main_rows(state: RehearsalState, operation_id: str) -> list[dict[str, Any]]:
    return [row for row in state._operation_rows(operation_id)
            if row.get("operationKind") == "static-main"]


def _static_main_start(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return next((row for row in rows if row.get("record") == "static-main-start"), {})


def _static_main_prepared(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return next((row for row in rows if row.get("record") == "static-main-prepared"), {})


def _static_main_capture_root(config: dict[str, Any], rows: list[dict[str, Any]],
                              source_sha: str, operation_id: str) -> Path:
    start = _static_main_start(rows)
    prepared = _static_main_prepared(rows)
    if (not start or not prepared or start.get("sourceSha") != source_sha
            or prepared.get("sourceSha") != source_sha):
        raise HostFailure("static-main capture has no matching prepared operation")
    reference = start.get("reusedCapture")
    if reference is None:
        return _candidate_root(config, source_sha, operation_id) / ".staging193-rehearsal" / operation_id / "capture"
    if (not isinstance(reference, dict) or set(reference) != {"operationId", "sourceSha", "bundleDigest"}
            or prepared.get("reusedCapture") != reference
            or not isinstance(reference.get("operationId"), str)
            or not isinstance(reference.get("sourceSha"), str)
            or not isinstance(reference.get("bundleDigest"), str)):
        raise HostFailure("static-main reused capture reference differs from its durable preparation")
    try:
        RehearsalState._validate_identity(reference["operationId"], reference["sourceSha"])
    except RehearsalRefusal as error:
        raise HostFailure("static-main reused capture reference has an invalid identity") from error
    if not SHA256_RE.fullmatch(reference["bundleDigest"]):
        raise HostFailure("static-main reused capture reference has an invalid bundle digest")
    capture = (_candidate_root(config, reference["sourceSha"], reference["operationId"])
               / ".staging193-rehearsal" / reference["operationId"] / "capture")
    old_source_root = capture.parents[2]
    if (old_source_root.parent != Path(config["releaseRoot"]).resolve(strict=True)
            or old_source_root.is_symlink() or old_source_root.resolve(strict=True) != old_source_root):
        raise HostFailure("static-main reused capture escaped the configured operation store")
    for parent in (capture.parents[1], capture.parents[0], capture):
        if parent.is_symlink() or parent.resolve(strict=True) != parent:
            raise HostFailure("static-main reused capture path contains a symlink")
    manifest_path = capture / "manifest.json"
    if capture.is_symlink() or not capture.is_dir() or manifest_path.is_symlink() or not manifest_path.is_file():
        raise HostFailure("static-main selected sealed capture is unavailable")
    if sha256_file(manifest_path) != reference["bundleDigest"]:
        raise HostFailure("static-main selected sealed capture manifest changed after preparation")
    user = pwd.getpwnam(config["cmsUser"])
    _assert_owned_tree(capture, user.pw_uid, user.pw_gid, sealed=True)
    return capture


def _static_main_snapshot_inputs(snapshot_root: Path) -> list[Path]:
    snapshot = snapshot_root / "snapshot.json"
    if snapshot.is_symlink() or not snapshot.is_file():
        raise HostFailure("reused snapshot is missing its snapshot.json input")
    paths = [snapshot]
    for name in ("collapsible_panels.json", "url_map.csv"):
        path = snapshot_root / name
        if path.is_symlink():
            raise HostFailure("reused snapshot metadata contains a symlink")
        if path.exists():
            if not path.is_file():
                raise HostFailure("reused snapshot metadata is not a regular file")
            paths.append(path)
    media = snapshot_root / "media"
    if media.is_symlink() or not media.is_dir():
        raise HostFailure("reused snapshot is missing its immutable media store")
    paths.append(media)
    content = json.loads(snapshot.read_bytes()).get("content", {})
    managed_pdfs = snapshot_root / "managed-pdfs"
    if content.get("site_documents"):
        if managed_pdfs.is_symlink() or not managed_pdfs.is_dir():
            raise HostFailure("reused snapshot is missing its active PDF bytes")
        paths.append(managed_pdfs)
    return paths


def _static_main_snapshot_inputs_sha256(snapshot_root: Path) -> str:
    digest = hashlib.sha256()
    for root in _static_main_snapshot_inputs(snapshot_root):
        paths = [root, *sorted(root.rglob("*"), key=lambda item: item.relative_to(snapshot_root).as_posix())] \
            if root.is_dir() else [root]
        for path in paths:
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise HostFailure("reused snapshot input contains an unsafe filesystem object")
            if stat.S_ISREG(info.st_mode) and info.st_nlink != 1:
                raise HostFailure("reused snapshot input contains a multiply linked file")
            name = path.relative_to(snapshot_root).as_posix().encode()
            digest.update(name + b"\0")
            if stat.S_ISREG(info.st_mode):
                digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def _static_main_capture_projection_sha256(source_root: Path, uid: int, gid: int) -> str:
    digest = hashlib.sha256()
    for relative in (Path("web/scripts/lib/content-field-map.ts"),
                     Path("web/scripts/capture-content-snapshot.ts")):
        path = source_root / relative
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != uid or info.st_gid != gid):
            raise HostFailure("selected capture projection source is missing or unsafe")
        digest.update(relative.as_posix().encode() + b"\0")
        digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def _assert_owned_tree(root: Path, uid: int, gid: int, *, sealed: bool) -> None:
    if root.is_symlink() or not root.is_dir() or root.resolve(strict=True) != root:
        raise HostFailure("reused capture or snapshot root is missing, non-canonical, or unsafe")
    for path in (root, *root.rglob("*")):
        info = path.lstat()
        if info.st_uid != uid or info.st_gid != gid:
            raise HostFailure("reused capture or snapshot is not owned by the configured CMS user")
        if stat.S_ISLNK(info.st_mode):
            raise HostFailure("reused capture or snapshot contains a symlink")
        if stat.S_ISDIR(info.st_mode):
            if sealed and info.st_mode & 0o222:
                raise HostFailure("reused capture bundle contains a writable directory")
        elif stat.S_ISREG(info.st_mode):
            if info.st_nlink != 1 or (sealed and info.st_mode & 0o222):
                raise HostFailure("reused capture contains a writable or multiply linked file")
        else:
            raise HostFailure("reused capture or snapshot contains an unsupported filesystem object")


def _reusable_capture_evidence(rows: list[dict[str, Any]],
                               operation_id: str) -> Optional[tuple[dict[str, Any], dict[str, Any]]]:
    """Journal conditions of the reuse check: (start, prepared) of a prepared terminal operation, else None."""
    start = _static_main_start(rows)
    prepared = _static_main_prepared(rows)
    terminal = next((row for row in reversed(rows) if row.get("record") in
                     ("static-main-committed", "static-main-recovered", "static-main-rolled-back",
                      "static-main-rollback-intent", "static-main-rollback-completed")), None)
    if (not start or not prepared or not terminal
            or terminal.get("record") not in ("static-main-committed", "static-main-recovered")
            or start.get("operationId") != operation_id
            or prepared.get("operationId") != operation_id
            or terminal.get("operationId") != operation_id
            or start.get("sourceSha") != prepared.get("sourceSha")
            or start.get("sourceSha") != terminal.get("sourceSha")
            or not SHA_RE.fullmatch(start.get("sourceSha", ""))
            or prepared.get("cmsFingerprint") != start.get("cmsFingerprint")):
        return None
    return start, prepared


def _latest_capture_referent(history: list[dict[str, Any]], root: Path) -> set[Path]:
    """staging194: the one source tree holding the capture of the newest operation the reuse check would accept."""
    newest_first = dict.fromkeys(row.get("operationId") for row in reversed(history)
                                 if row.get("operationKind") == "static-main")
    for operation_id in newest_first:
        rows = [row for row in history
                if row.get("operationKind") == "static-main" and row.get("operationId") == operation_id]
        evidence = _reusable_capture_evidence(rows, operation_id)
        if evidence is None:
            continue
        reference = evidence[0].get("reusedCapture")
        if isinstance(reference, dict):
            return {root / f"{reference.get('sourceSha')}-{reference.get('operationId')}"}
        return {root / f"{evidence[0]['sourceSha']}-{operation_id}"}
    return set()


def _cleanup_static_sources(config: dict[str, Any], state: RehearsalState) -> dict[str, Any]:
    """production-static: remove the source trees of journal static-main operations; keep and report the rest."""
    if config.get("profile") != "production-static":
        return {}
    try:
        # History validation refuses while any operation is unfinished, so every operation below is terminal.
        history = state.read_journal_for_cleanup(validate_history=True)
    except RehearsalRefusal as error:
        raise HostFailure(str(error)) from error
    known = {f"{row.get('sourceSha')}-{row.get('operationId')}" for row in history
             if row.get("operationKind") == "static-main"}
    root = Path(config["releaseRoot"])
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise HostFailure("static source root is unsafe; cleanup refused")
    root = root.resolve(strict=True)
    if not getattr(shutil.rmtree, "avoids_symlink_attacks", False):
        raise HostFailure("safe symlink-resistant release removal is unavailable")
    mounts = _mount_points()
    removed, retained = [], []
    for candidate in sorted(root.iterdir()):
        try:
            if candidate.name not in known:
                raise HostFailure("not a static-main operation of this journal")
            _remove_release_tree(candidate, mounts)  # refuses symlinks, non-directories and mounts
            removed.append(str(candidate))
        except (HostFailure, OSError):
            retained.append(str(candidate))  # a partly removed known tree is retried on the next commit
    return {"removedStaticSources": removed, "retainedUnknownStaticSources": retained}


def _verify_reusable_static_capture(config: dict[str, Any], state: RehearsalState,
                                    capture_operation_id: str, source_root: Path,
                                    cms_fingerprint: dict[str, Any],
                                    protected_paths: list[Path]) -> dict[str, Any]:
    evidence = _reusable_capture_evidence(_static_main_rows(state, capture_operation_id), capture_operation_id)
    if evidence is None:
        raise HostFailure("selected capture is not a prepared terminal staging194 static-main operation")
    start, prepared = evidence
    if start.get("cmsFingerprint") != cms_fingerprint:
        raise HostFailure("current CMS fingerprint differs from the selected terminal capture")

    release_root = Path(config["releaseRoot"]).resolve(strict=True)
    old_source_root = _candidate_root(config, start["sourceSha"], capture_operation_id)
    if (old_source_root.parent != release_root or old_source_root.is_symlink()
            or not old_source_root.is_dir() or old_source_root.resolve(strict=True) != old_source_root):
        raise HostFailure("selected capture candidate is outside the configured operation store")
    old_operation_root = old_source_root / ".staging193-rehearsal" / capture_operation_id
    capture = old_operation_root / "capture"
    original_snapshot = old_source_root / "web/.snapshot"
    old_rehearsal_root = old_source_root / ".staging193-rehearsal"
    for path in (old_rehearsal_root, old_operation_root, capture,
                 old_source_root / "web", original_snapshot):
        if path.is_symlink() or not path.is_dir() or path.resolve(strict=True) != path:
            raise HostFailure("selected capture path is missing, non-canonical, or unsafe")

    user = pwd.getpwnam(config["cmsUser"])
    old_operation_info = old_operation_root.lstat()
    if (old_operation_info.st_uid != user.pw_uid or old_operation_info.st_gid != user.pw_gid
            or old_operation_info.st_mode & 0o077):
        raise HostFailure("selected capture operation directory has unsafe ownership or permissions")
    _assert_owned_tree(capture, user.pw_uid, user.pw_gid, sealed=True)
    _assert_owned_tree(original_snapshot, user.pw_uid, user.pw_gid, sealed=False)
    mapping_digest = _static_main_capture_projection_sha256(source_root, user.pw_uid, user.pw_gid)
    if _static_main_capture_projection_sha256(old_source_root, user.pw_uid, user.pw_gid) != mapping_digest:
        raise HostFailure("current CMS capture projection differs from the selected capture source")

    script = r'''import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [verifierPath, captureRoot, schemaRoot] = process.argv.slice(1);
const { verifyStaging193Bundle } = await import(pathToFileURL(verifierPath));
const verified = verifyStaging193Bundle(captureRoot, schemaRoot);
const captureBytes = readFileSync(join(captureRoot, 'manifest.json'));
process.stdout.write(JSON.stringify({ manifest: verified.manifest, proof: verified.proof,
  bundleDigest: createHash('sha256').update(captureBytes).digest('hex') }));
'''
    verifier_path = source_root / "scripts/lib/staging193-capture-bundle.mjs"
    node = config.get("nodeBinary", "/usr/bin/node")
    try:
        result = _run_as_cms(config, source_root,
            [node, "--input-type=module", "-e", script, str(verifier_path), str(capture),
             str(source_root / "cms/src")], timeout=300,
            read_only_path=[*protected_paths, capture, original_snapshot])
        verified = json.loads(result)
        manifest = verified["manifest"]
    except HostFailure as error:
        raise HostFailure(f"selected sealed capture or snapshot failed verification: {error}") from error
    except (OSError, ValueError, KeyError) as error:
        raise HostFailure("selected sealed capture or snapshot could not be verified") from error
    snapshot = json.loads((original_snapshot / "snapshot.json").read_text(encoding="utf-8"))
    if (manifest.get("operationId") != capture_operation_id
            or manifest.get("sourceSha") != start["sourceSha"]
            or manifest.get("host") != TARGET_HOST
            or manifest.get("siteUrl") != "https://194.226.99.10"
            or manifest.get("sourceId") != "demo193-cms"
            or snapshot.get("snapshotId") != prepared.get("snapshotId")):
        raise HostFailure("selected capture manifest does not match its terminal staging194 operation")
    reference = {"operationId": capture_operation_id, "sourceSha": start["sourceSha"],
                 "bundleDigest": verified["bundleDigest"]}
    return {"capture": capture, "sourceRoot": old_source_root, "snapshotRoot": original_snapshot,
            "snapshotId": snapshot["snapshotId"], "referenceDate": snapshot["referenceDate"],
            "reusedCapture": reference, "mappingDigest": mapping_digest,
            "snapshotInputsSha256": _static_main_snapshot_inputs_sha256(original_snapshot),
            "manifest": manifest}


def _static_main_prepare(config: dict[str, Any], state: RehearsalState, operation_id: str,
                         source_sha: str, provenance: dict[str, Any],
                         reuse_capture_operation_id: Optional[str] = None) -> dict[str, Any]:
    _validate_static_main_admission(config, source_sha, provenance)
    if state._read_marker() is not None:
        raise HostFailure("static-main refuses to run while a CMS maintenance marker exists")
    if config.get("profile") == "production-static":
        production_marker = Path("/var/lib/ikpk-rehearsal/initial-prod/maintenance.json")
        if production_marker.exists() or Path(config["maintenanceFlag"]).exists():
            raise HostFailure("production-static refuses to run while the production CMS maintenance marker exists")
    rows = _static_main_rows(state, operation_id)
    if rows:
        if _static_main_prepared(rows):
            prepared = _static_main_prepared(rows)
            start = _static_main_start(rows)
            selected_capture = (start.get("reusedCapture") or {}).get("operationId")
            if selected_capture != reuse_capture_operation_id:
                raise HostFailure("static-main retry changed its selected capture operation")
            committed = next((row for row in rows if row.get("record") == "static-main-committed"), None)
            if (committed is not None and committed.get("sourceSha") == source_sha
                    and not any(row.get("record") in ("static-main-rollback-intent", "static-main-rollback-completed")
                                for row in rows)):
                return {"operationId": operation_id, "sourceSha": source_sha, "phase": "committed",
                        "staticTreeSha256": committed["staticTreeSha256"], "snapshotId": committed.get("snapshotId")}
            return {"operationId": operation_id, "sourceSha": source_sha, "phase": "browser-check-required",
                    "staticTreeSha256": prepared["staticTreeSha256"], "snapshotId": prepared["snapshotId"]}
        raise HostFailure("static-main operation has incomplete durable state; use static-main-recover")
    state.assert_new_operation_allowed(operation_id, source_sha)
    source_root = _candidate_root(config, source_sha, operation_id)
    if source_root.is_symlink() or not source_root.is_dir():
        raise HostFailure("static-main source candidate is missing")
    marker = source_root / ".ikpk-rehearsal-ci.json"
    try:
        embedded = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("static-main source candidate lacks admitted provenance") from error
    if embedded != provenance:
        raise HostFailure("static-main source archive provenance differs from current admission")
    old_static = _current_target(Path(config["currentStatic"]))
    old_tree = _tree_sha256(old_static)
    cms_fingerprint = _static_main_cms_fingerprint(config)
    protected_paths = _static_main_protected_paths(config)
    reusable = None
    if reuse_capture_operation_id is not None:
        try:
            RehearsalState._validate_identity(reuse_capture_operation_id)
        except RehearsalRefusal as error:
            raise HostFailure("selected capture operation ID has invalid characters") from error
        reusable = _verify_reusable_static_capture(config, state, reuse_capture_operation_id,
            source_root, cms_fingerprint, protected_paths)
    start = {"version": 1, "record": "static-main-start", "operationKind": "static-main",
             "operationId": operation_id, "sourceSha": source_sha, "provenance": provenance,
             "oldStaticPath": str(old_static), "oldStaticTreeSha256": old_tree,
             "cmsFingerprint": cms_fingerprint, "configSha256": _config_sha256(config)}
    if reusable is not None:
        start.update({"reusedCapture": reusable["reusedCapture"],
                      "captureMappingSha256": reusable["mappingDigest"],
                      "snapshotId": reusable["snapshotId"],
                      "referenceDate": reusable["referenceDate"],
                      "snapshotInputsSha256": reusable["snapshotInputsSha256"]})
    state._append(start)
    operation_root = source_root / ".staging193-rehearsal" / operation_id
    operation_root.mkdir(mode=0o700, parents=True, exist_ok=False)
    user = pwd.getpwnam(config["cmsUser"])
    os.chown(operation_root, user.pw_uid, user.pw_gid)
    os.chmod(operation_root, 0o700)
    if reusable is None:
        database_snapshot = _readonly_database_snapshot(config, operation_root)
        os.chown(database_snapshot, user.pw_uid, user.pw_gid)
        capture = _create_capture_bundle(config, operation_id, source_sha, source_root, database_snapshot,
                                         read_only_paths=protected_paths)
        manifest = json.loads((capture / "manifest.json").read_text(encoding="utf-8"))
        if manifest.get("sourceSha") != source_sha or manifest.get("operationId") != operation_id:
            raise HostFailure("static-main sealed CMS capture is not bound to this main source")
    else:
        capture = reusable["capture"]
        snapshot_target = source_root / "web/.snapshot"
        if snapshot_target.exists() or snapshot_target.is_symlink():
            raise HostFailure("new static-main source already contains snapshot input")
        snapshot_target.mkdir(mode=0o750)
        for source_input in _static_main_snapshot_inputs(reusable["snapshotRoot"]):
            destination = snapshot_target / source_input.relative_to(reusable["snapshotRoot"])
            if source_input.is_dir():
                shutil.copytree(source_input, destination, copy_function=shutil.copy2)
            else:
                shutil.copy2(source_input, destination)
        for path in [snapshot_target, *snapshot_target.rglob("*")]:
            if path.is_symlink():
                raise HostFailure("materialized reused snapshot contains a symlink")
            os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
            if path.is_dir():
                os.chmod(path, 0o750 if path == snapshot_target else 0o550)
            elif path.is_file():
                os.chmod(path, 0o440)
            else:
                raise HostFailure("materialized reused snapshot contains an unsupported object")
        snapshot_input_paths = _static_main_snapshot_inputs(snapshot_target)
        if _static_main_snapshot_inputs_sha256(snapshot_target) != reusable["snapshotInputsSha256"]:
            raise HostFailure("materialized reused snapshot differs from the original bytes")
        _assert_owned_tree(snapshot_target, user.pw_uid, user.pw_gid, sealed=False)
        protected_paths.extend([capture, reusable["snapshotRoot"], *snapshot_input_paths])
    _prepare_static_web_dependencies(config, source_root, protected_paths)
    if reusable is not None:
        verifier = source_root / "scripts/lib/verify-reused-staging193-snapshot.ts"
        tsx = source_root / "web/node_modules/.bin/tsx"
        verified_snapshot = _run_as_cms(config, source_root,
            [str(tsx), str(verifier), str(capture), str(snapshot_target),
             str(source_root / "cms/src"), reuse_capture_operation_id,
             reusable["reusedCapture"]["sourceSha"], reusable["snapshotId"]], timeout=300,
            read_only_path=protected_paths)
        try:
            snapshot_proof = json.loads(verified_snapshot)
        except ValueError as error:
            raise HostFailure("reused snapshot verifier returned invalid evidence") from error
        if (snapshot_proof.get("snapshotId") != reusable["snapshotId"]
                or snapshot_proof.get("referenceDate") != reusable["referenceDate"]
                or snapshot_proof.get("bundleDigest") != reusable["reusedCapture"]["bundleDigest"]):
            raise HostFailure("reused snapshot verifier disagrees with durable capture evidence")
    chat_loader = INITIAL_PROD_CHAT_LOADER_SRC if config.get("profile") == "production-static" else STAGING194_CHAT_LOADER_SRC
    built, digest = _build_static(config, source_root, capture, read_only_paths=protected_paths,
                                  chat_loader_src=chat_loader, operation_id=operation_id,
                                  reused_capture=reusable["reusedCapture"] if reusable else None,
                                  reuse_snapshot=reusable is not None)
    if (reusable is not None
            and _static_main_snapshot_inputs_sha256(source_root / "web/.snapshot")
            != reusable["snapshotInputsSha256"]):
        raise HostFailure("static-main build changed reused snapshot identity bytes")
    if (_current_target(Path(config["currentStatic"])) != old_static
            or _tree_sha256(old_static) != old_tree):
        raise HostFailure("static-main old static release changed during candidate preparation")
    release = _store_static(config, source_sha, operation_id, built, digest)
    release_info = json.loads((release / "release.json").read_text(encoding="utf-8"))
    if (release_info.get("commit") != source_sha or release_info.get("operationId") != operation_id
            or release_info.get("reusedCapture") != (reusable["reusedCapture"] if reusable else None)):
        raise HostFailure("static-main release declaration differs from the admitted main source")
    _static_main_managed_pdf_admission(config, release)
    prepared_record = {"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
                       "operationId": operation_id, "sourceSha": source_sha, "staticTreeSha256": digest,
                       "snapshotId": release_info.get("snapshotId"), "cmsFingerprint": cms_fingerprint}
    if reusable is not None:
        if release_info.get("snapshotId") != reusable["snapshotId"]:
            raise HostFailure("static-main reused snapshot ID changed during build")
        prepared_record.update({"reusedCapture": reusable["reusedCapture"],
                                "captureMappingSha256": reusable["mappingDigest"],
                                "referenceDate": reusable["referenceDate"],
                                "snapshotInputsSha256": reusable["snapshotInputsSha256"]})
    state._append(prepared_record)
    return {"operationId": operation_id, "sourceSha": source_sha, "phase": "browser-check-required",
            "staticTreeSha256": digest, "snapshotId": release_info.get("snapshotId")}


def _static_main_rollback(config: dict[str, Any], state: RehearsalState, start: dict[str, Any],
                          candidate: Path, *, terminal_record: str = "static-main-rolled-back",
                          details: Optional[dict[str, Any]] = None,
                          after_switch: Optional[Callable[[], None]] = None,
                          automatic: bool = False) -> None:
    pointer = Path(config["currentStatic"])
    if _current_target(pointer) != candidate.resolve(strict=True):
        raise HostFailure("static-main rollback refused because currentStatic no longer points to this candidate")
    try:
        old = Path(start["oldStaticPath"]).resolve(strict=True)
    except OSError as error:
        raise HostFailure("static-main rollback target expired/unavailable; no switch was attempted") from error
    if _tree_sha256(old) != start.get("oldStaticTreeSha256"):
        raise HostFailure("static-main rollback target differs from the exact old static tree")
    if automatic:
        _assert_static_main_automatic_rollback_pdf_compatible(config, candidate, old)
    _switch_static_pointer(config, pointer, old, Path(config["staticReleaseRoot"]))
    if _current_target(pointer) != old:
        raise HostFailure("static-main rollback did not restore the old static tree")
    if after_switch is not None:
        after_switch()
    record = {"version": 1, "record": terminal_record, "operationKind": "static-main",
              "operationId": start["operationId"], "sourceSha": start["sourceSha"],
              "restoredStaticPath": str(old)}
    if details:
        record.update(details)
    state._append(record)


def _static_main_rollback_committed(config: dict[str, Any], state: RehearsalState, operation_id: str,
                                   operator_name: Optional[str], reason: Optional[str],
                                   before_intent: Optional[Callable[[], None]] = None) -> dict[str, Any]:
    if (not isinstance(operator_name, str) or not operator_name.strip() or len(operator_name) > 120
            or any(ord(char) < 32 or ord(char) == 127 for char in operator_name)):
        raise HostFailure("committed static rollback requires a valid operator name")
    if (not isinstance(reason, str) or not reason.strip() or len(reason) > 1000
            or any(ord(char) < 32 or ord(char) == 127 for char in reason)):
        raise HostFailure("committed static rollback requires a valid reason")
    rows = _static_main_rows(state, operation_id)
    start = _static_main_start(rows)
    committed = next((row for row in rows if row.get("record") == "static-main-committed"), None)
    if not start or not committed or committed.get("sourceSha") != start.get("sourceSha"):
        raise HostFailure("committed static rollback requires a matching durable release record")
    source_sha = start["sourceSha"]
    candidate = Path(config["staticReleaseRoot"]) / f"{source_sha}-{operation_id}"
    try:
        old = Path(start["oldStaticPath"]).resolve(strict=True)
    except OSError as error:
        raise HostFailure("static-main rollback target expired/unavailable; no rollback intent was written") from error
    if candidate.is_symlink() or not candidate.is_dir():
        raise HostFailure("committed static rollback candidate is missing or unsafe")
    candidate_digest = _tree_sha256(candidate)
    committed_digest = committed.get("staticTreeSha256")
    prepared = _static_main_prepared(rows)
    if (not isinstance(committed_digest, str) or candidate_digest != committed_digest
            or prepared.get("staticTreeSha256") != committed_digest):
        raise HostFailure("committed static rollback candidate differs from its release evidence")
    old_digest = _tree_sha256(old)
    if old_digest != start.get("oldStaticTreeSha256"):
        raise HostFailure("committed static rollback target differs from the exact old static tree")
    details = {"operator": operator_name.strip(), "reason": reason.strip(),
               "candidateStaticPath": str(candidate.resolve(strict=True)),
               "candidateStaticTreeSha256": candidate_digest,
               "committedStaticTreeSha256": committed_digest,
               "oldStaticPath": str(old), "oldStaticTreeSha256": old_digest,
               "snapshotId": committed.get("snapshotId")}
    completed = next((row for row in rows if row.get("record") == "static-main-rollback-completed"), None)
    if completed:
        if any(completed.get(key) != value for key, value in details.items()):
            raise HostFailure("committed static rollback was already completed with different evidence")
        _finish_static_main_managed_pdf_commit(config, old, old_digest)
        return {"operationId": operation_id, "phase": "rolled-back", "restoredStaticPath": str(old)}
    intent = next((row for row in rows if row.get("record") == "static-main-rollback-intent"), None)
    if intent and any(intent.get(key) != value for key, value in details.items()):
        raise HostFailure("committed static rollback intent has different operator or release evidence")
    pointer = Path(config["currentStatic"])
    current = _current_target(pointer)
    if not intent:
        if current != candidate.resolve(strict=True):
            raise HostFailure("static-main rollback refused because currentStatic no longer points to this candidate")
        _static_main_managed_pdf_admission(config, old)
        if before_intent is not None:
            before_intent()
        state._append({"version": 1, "record": "static-main-rollback-intent", "operationKind": "static-main",
                       "operationId": operation_id, "sourceSha": source_sha, **details})
    if current == candidate.resolve(strict=True):
        _static_main_rollback(config, state, start, candidate,
                              terminal_record="static-main-rollback-completed", details=details,
                              after_switch=lambda: _finish_static_main_managed_pdf_commit(config, old, old_digest))
    elif current == old:
        # A prior invocation may have switched the pointer and crashed before recording completion.
        if _current_target(pointer) != old or _tree_sha256(old) != old_digest:
            raise HostFailure("committed static rollback target changed before durable completion")
        _finish_static_main_managed_pdf_commit(config, old, old_digest)
        state._append({"version": 1, "record": "static-main-rollback-completed", "operationKind": "static-main",
                       "operationId": operation_id, "sourceSha": source_sha,
                       "restoredStaticPath": str(old), **details})
    else:
        raise HostFailure("static-main recovery refused to replace a newer foreign static pointer")
    return {"operationId": operation_id, "phase": "rolled-back", "restoredStaticPath": str(old)}


def _static_main_accept_expired_rollback(config: dict[str, Any], state: RehearsalState,
                                         operation_id: str, operator_name: str,
                                         reason: str) -> dict[str, Any]:
    """Durably accept loss of a missing staging rollback tree without switching current."""
    if (not isinstance(operator_name, str) or not operator_name.strip() or len(operator_name) > 120
            or any(ord(char) < 32 or ord(char) == 127 for char in operator_name)):
        raise HostFailure("expired static rollback requires a valid operator name")
    if (not isinstance(reason, str) or not reason.strip() or len(reason) > 1000
            or any(ord(char) < 32 or ord(char) == 127 for char in reason)):
        raise HostFailure("expired static rollback requires a valid reason")
    if config.get("profile", "staging194") != "staging194":
        raise HostFailure("accepting an expired static rollback is restricted to staging194")

    try:
        history = state.read_journal_for_cleanup(validate_history=True)
    except RehearsalRefusal as error:
        raise HostFailure(str(error)) from error
    rows = [row for row in history if row.get("operationId") == operation_id]
    start = next((row for row in rows if row.get("record") == "static-main-start"), None)
    prepared = next((row for row in rows if row.get("record") == "static-main-prepared"), None)
    switch = next((row for row in rows if row.get("record") == "static-main-switch-intent"), None)
    committed = next((row for row in rows if row.get("record") == "static-main-committed"), None)
    if (not start or not prepared or not switch or not committed
            or start.get("operationKind") != "static-main"
            or start.get("sourceSha") != committed.get("sourceSha")
            or start.get("sourceSha") != prepared.get("sourceSha")
            or start.get("sourceSha") != switch.get("sourceSha")
            or any(row.get("record") in ("static-main-rollback-intent", "static-main-rollback-completed",
                                           "static-main-rolled-back", "static-main-recovered") for row in rows)):
        raise HostFailure("expired static rollback requires one matching committed operation")

    release_root = Path(config["staticReleaseRoot"])
    if release_root.is_symlink() or not release_root.is_dir():
        raise HostFailure("static release root is unavailable or unsafe")
    release_root = release_root.resolve(strict=True)
    source_sha = start["sourceSha"]
    old_path_value = start.get("oldStaticPath")
    old_digest = start.get("oldStaticTreeSha256")
    candidate = release_root / f"{source_sha}-{operation_id}"
    old = Path(old_path_value) if isinstance(old_path_value, str) else Path(".")
    try:
        old_parent = old.parent.resolve(strict=True)
    except OSError as error:
        raise HostFailure("expired static rollback target parent is unavailable") from error
    if (not isinstance(old_path_value, str) or not old.is_absolute()
            or old != Path(os.path.normpath(old_path_value)) or old_parent != release_root
            or old == candidate or old.name in ("", ".", "..")
            or not isinstance(old_digest, str) or not SHA256_RE.fullmatch(old_digest)):
        raise HostFailure("expired static rollback target identity is malformed or outside the release root")
    if (switch.get("oldStaticPath") != old_path_value
            or switch.get("candidateStaticPath") != str(candidate)
            or switch.get("staticTreeSha256") != prepared.get("staticTreeSha256")
            or committed.get("staticTreeSha256") != prepared.get("staticTreeSha256")
            or committed.get("snapshotId") != prepared.get("snapshotId")):
        raise HostFailure("expired static rollback journal identity is inconsistent")
    if (candidate.is_symlink() or not candidate.is_dir()
            or candidate.resolve(strict=True) != candidate):
        raise HostFailure("committed static candidate is missing or unsafe")
    candidate_digest = _tree_sha256(candidate)
    if (not isinstance(committed.get("staticTreeSha256"), str)
            or candidate_digest != committed.get("staticTreeSha256")):
        raise HostFailure("current static candidate differs from its committed tree digest")
    release_file = candidate / "release.json"
    try:
        release_info_stat = release_file.lstat()
        if not stat.S_ISREG(release_info_stat.st_mode) or release_info_stat.st_nlink != 1:
            raise HostFailure("current static candidate metadata is unsafe")
        release_info = json.loads(release_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise HostFailure("current static candidate metadata is unavailable or malformed") from error
    if (not isinstance(release_info, dict) or release_info.get("commit") != source_sha
            or release_info.get("operationId") != operation_id
            or release_info.get("staticTreeSha256") != candidate_digest
            or release_info.get("snapshotId") != committed.get("snapshotId")):
        raise HostFailure("current static candidate metadata differs from committed journal identity")
    pointer = Path(config["currentStatic"])
    if _current_target(pointer) != candidate:
        raise HostFailure("static rollback expiry refused because currentStatic no longer points to this candidate")

    try:
        old.lstat()
    except FileNotFoundError:
        pass
    except OSError as error:
        raise HostFailure("expired static rollback target cannot be inspected") from error
    else:
        raise HostFailure("static rollback target still exists; expiry was not recorded")

    audit = {"version": 1, "record": "static-main-rollback-expired", "operationKind": "static-main",
             "operationId": operation_id, "sourceSha": source_sha,
             "oldStaticPath": old_path_value, "oldStaticTreeSha256": old_digest,
             "candidateStaticPath": str(candidate), "candidateStaticTreeSha256": candidate_digest,
             "committedStaticTreeSha256": committed["staticTreeSha256"],
             "snapshotId": committed.get("snapshotId"), "targetState": "absent",
             "operator": operator_name.strip(), "reason": reason.strip()}
    existing = [row for row in rows if row.get("record") == "static-main-rollback-expired"]
    if existing:
        if len(existing) != 1 or any(existing[0].get(key) != value for key, value in audit.items()):
            raise HostFailure("expired static rollback evidence already exists with different details")
    else:
        state._append(audit)
    return {"operationId": operation_id, "phase": "rollback-target-expired",
            "oldStaticPath": old_path_value, "oldStaticTreeSha256": old_digest,
            "currentStaticPath": str(candidate), "currentStaticTreeSha256": candidate_digest}


def _static_main_commit(config: dict[str, Any], state: RehearsalState, operation_id: str,
                        source_sha: str, provenance: dict[str, Any], browser_digest: str) -> dict[str, Any]:
    _validate_static_main_admission(config, source_sha, provenance)
    rows = _static_main_rows(state, operation_id)
    start = _static_main_start(rows)
    prepared = _static_main_prepared(rows)
    if not start or not prepared or start.get("sourceSha") != source_sha or start.get("provenance") != provenance:
        raise HostFailure("static-main browser acceptance has no matching durable prepared operation")
    if any(row.get("record") in ("static-main-rollback-intent", "static-main-rollback-completed")
           for row in rows):
        raise HostFailure("static-main operation cannot be committed after rollback has started")
    if any(row.get("record") == "static-main-committed" for row in rows):
        candidate = Path(config["staticReleaseRoot"]) / f"{source_sha}-{operation_id}"
        committed = next(row for row in rows if row.get("record") == "static-main-committed")
        _finish_static_main_managed_pdf_commit(config, candidate, committed.get("staticTreeSha256"))
        return {"operationId": operation_id, "sourceSha": source_sha, "phase": "committed"}
    if any(row.get("record") in ("static-main-recovered", "static-main-rolled-back") for row in rows):
        raise HostFailure("static-main operation is terminal after recovery or rollback")
    candidate = Path(config["staticReleaseRoot"]) / f"{source_sha}-{operation_id}"
    if candidate.is_symlink() or not candidate.is_dir():
        raise HostFailure("static-main retained candidate is missing")
    digest = _tree_sha256(candidate)
    if browser_digest != digest or prepared.get("staticTreeSha256") != digest:
        raise HostFailure("static-main browser digest differs from the durable candidate")
    if _config_sha256(config) != start.get("configSha256"):
        raise HostFailure("staging configuration changed during static-main acceptance")
    if _static_main_cms_fingerprint(config) != start.get("cmsFingerprint"):
        raise HostFailure("CMS fingerprint changed during static-main acceptance")
    pointer = Path(config["currentStatic"])
    old_static = Path(start["oldStaticPath"]).resolve(strict=True)
    if (_current_target(pointer) != old_static
            or _tree_sha256(old_static) != start.get("oldStaticTreeSha256")):
        raise HostFailure("static-main old-pointer compare-and-swap failed")
    _pdf_session, managed_admission = _static_main_managed_pdf_admission(config, candidate)
    if managed_admission and config.get("sitePublicationMarker"):
        _validate_managed_payment_tree(_pdf_session, candidate)
    state._append({"version": 1, "record": "static-main-switch-intent", "operationKind": "static-main",
                   "operationId": operation_id, "sourceSha": source_sha,
                   "oldStaticPath": start["oldStaticPath"], "candidateStaticPath": str(candidate),
                   "staticTreeSha256": digest})
    if managed_admission:
        _prepare_managed_upload_locations(config, managed_admission)
    _switch_static_pointer(config, pointer, candidate, Path(config["staticReleaseRoot"]))
    if _current_target(pointer) != candidate.resolve(strict=True):
        raise HostFailure("static-main candidate did not become currentStatic")
    state._append({"version": 1, "record": "static-main-switched", "operationKind": "static-main",
                   "operationId": operation_id, "sourceSha": source_sha, "staticTreeSha256": digest})
    try:
        _finish_static_main_managed_pdf_commit(config, candidate, digest)
        _wait_health(config["siteHealthUrl"], 120)
        served = _served_release_matches(config, source_sha, operation_id, digest)
        if served.get("snapshotId") != prepared.get("snapshotId"):
            raise HostFailure("served static-main snapshot ID differs from the accepted candidate")
        for url in config.get("siteProbeUrls", []):
            response = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                            "--max-time", "15", url], timeout=20)
            if response.stdout.strip() != "200":
                raise HostFailure(f"static-main served route probe failed: {url}")
        capture_root = _static_main_capture_root(config, rows, source_sha, operation_id)
        media_doc = json.loads((capture_root / "media-manifest.json").read_text(encoding="utf-8"))
        media_inventory = media_doc.get("media") if isinstance(media_doc, dict) else None
        if not isinstance(media_inventory, list) or not media_inventory:
            raise HostFailure("static-main sealed capture has no media inventory for serving probes")
        retired_routes = set(managed_admission.get("retired", [])) if managed_admission else set()
        if managed_admission and config.get("sitePublicationMarker"):
            _verify_managed_pdf_serving(config, managed_admission)
        else:
            for retired_url in sorted(retired_routes):
                response = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                                "--max-time", "15", config["siteBaseUrl"].rstrip("/")
                                + quote(retired_url, safe="/%")], timeout=20)
                if response.returncode or response.stdout.strip() not in ("404", "410"):
                    raise HostFailure(f"retired managed PDF route is not absent after activation: {retired_url}")
        for item in media_inventory:
            media_url = item.get("url") if isinstance(item, dict) else None
            if not isinstance(media_url, str) or not media_url.startswith(("/uploads/", "/media/")):
                raise HostFailure("static-main sealed media inventory has an invalid public URL")
            if media_url in retired_routes:
                continue
            response = run(["/usr/bin/curl", "--fail", "--silent", "--show-error", "--output", "/dev/null",
                            "--max-time", "15", config["siteBaseUrl"].rstrip("/") + quote(media_url, safe="/%")], timeout=20)
            if response.returncode:
                raise HostFailure(f"static-main captured media is not served after activation: {media_url}")
        if _static_main_cms_fingerprint(config) != start.get("cmsFingerprint"):
            raise HostFailure("CMS fingerprint changed during static-main activation")
        if _current_target(pointer) != candidate.resolve(strict=True):
            raise HostFailure("static-main currentStatic changed during served-release probes")
    except Exception as error:
        _static_main_rollback(config, state, start, candidate, automatic=True,
                              after_switch=lambda: _finish_static_main_managed_pdf_commit(
                                  config, old_static, start["oldStaticTreeSha256"]))
        raise HostFailure(f"static-main activation failed and the old static tree was restored: {error}") from error
    state._append({"version": 1, "record": "static-main-committed", "operationKind": "static-main",
                   "operationId": operation_id, "sourceSha": source_sha, "staticTreeSha256": digest,
                   "snapshotId": prepared.get("snapshotId")})
    _finish_static_main_managed_pdf_commit(config, candidate, digest)
    return {"operationId": operation_id, "sourceSha": source_sha, "phase": "committed",
            "staticTreeSha256": digest, "snapshotId": prepared.get("snapshotId")}


def _static_main_export(config: dict[str, Any], state: RehearsalState, operation_id: str,
                        source_sha: str) -> bytes:
    rows = _static_main_rows(state, operation_id)
    prepared = _static_main_prepared(rows)
    if not prepared or prepared.get("sourceSha") != source_sha:
        raise HostFailure("static-main export requires its exact prepared candidate")
    release = Path(config["staticReleaseRoot"]) / f"{source_sha}-{operation_id}"
    candidate = _candidate_root(config, source_sha, operation_id)
    snapshot = candidate / "web/.snapshot/snapshot.json"
    capture_root = _static_main_capture_root(config, rows, source_sha, operation_id)
    capture_manifest = capture_root / "manifest.json"
    for required in (snapshot, capture_manifest):
        if required.is_symlink() or not required.is_file():
            raise HostFailure("static-main sealed snapshot proof is unavailable")
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:") as archive:
        for path in sorted(release.rglob("*")):
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode):
                raise HostFailure("static-main release contains a non-regular object")
            archive.add(path, arcname="static/" + path.relative_to(release).as_posix(), recursive=False)
        archive.add(snapshot, arcname="snapshot/snapshot.json", recursive=False)
        archive.add(capture_manifest, arcname="snapshot/capture-manifest.json", recursive=False)
    return buffer.getvalue()


def _static_main_recover(config: dict[str, Any], state: RehearsalState, operation_id: str, *,
                         rollback_committed: bool = False, operator_name: Optional[str] = None,
                         reason: Optional[str] = None,
                         accept_expired_rollback: bool = False,
                         before_rollback_intent: Optional[Callable[[], None]] = None) -> dict[str, Any]:
    rows = _static_main_rows(state, operation_id)
    start = _static_main_start(rows)
    if not start:
        raise HostFailure("static-main recovery has no matching durable operation")
    if any(row.get("record") == "static-main-committed" for row in rows):
        committed = next(row for row in rows if row.get("record") == "static-main-committed")
        candidate = Path(config["staticReleaseRoot"]) / f"{start['sourceSha']}-{operation_id}"
        rollback_started = any(row.get("record") == "static-main-rollback-intent" for row in rows)
        current = _current_target(Path(config["currentStatic"]))
        candidate_target = candidate.resolve(strict=True)
        old_path = Path(start["oldStaticPath"])
        old_target = old_path.resolve(strict=True) if old_path.exists() else None
        if rollback_started and current == old_target:
            old = Path(start["oldStaticPath"]).resolve(strict=True)
            if _tree_sha256(old) != start.get("oldStaticTreeSha256"):
                raise HostFailure("static-main rollback target differs from the exact old static tree")
            _finish_static_main_managed_pdf_commit(config, old, start["oldStaticTreeSha256"])
        elif current == candidate_target:
            if _tree_sha256(candidate_target) != committed.get("staticTreeSha256"):
                raise HostFailure("committed static recovery candidate differs from the exact journal tree")
            if rollback_committed:
                if old_target is None:
                    raise HostFailure("static-main rollback target expired/unavailable; no rollback intent was written")
                _assert_static_main_automatic_rollback_pdf_compatible(config, candidate, old_target)
            _finish_static_main_managed_pdf_commit(config, candidate, committed.get("staticTreeSha256"))
        elif not (rollback_committed or accept_expired_rollback):
            raise HostFailure("static-main recovery refused because currentStatic no longer points to this candidate")
        if accept_expired_rollback:
            return _static_main_accept_expired_rollback(config, state, operation_id,
                                                        operator_name or "", reason or "")
        if any(row.get("record") == "static-main-rollback-expired" for row in rows):
            if rollback_committed:
                raise HostFailure("committed rollback is forbidden after the rollback target was accepted as expired")
            return {"operationId": operation_id, "phase": "rollback-target-expired"}
        if rollback_committed:
            return _static_main_rollback_committed(config, state, operation_id, operator_name, reason,
                                                   before_rollback_intent)
        if any(row.get("record") == "static-main-rollback-completed" for row in rows):
            return {"operationId": operation_id, "phase": "rolled-back"}
        return {"operationId": operation_id, "phase": "committed"}
    if accept_expired_rollback:
        raise HostFailure("expired static rollback requires a matching committed operation")
    if rollback_committed:
        raise HostFailure("committed static rollback requires a matching durable release record")
    if any(row.get("record") in ("static-main-recovered", "static-main-rolled-back") for row in rows):
        return {"operationId": operation_id, "phase": "recovered"}
    intent = next((row for row in rows if row.get("record") == "static-main-switch-intent"), None)
    pointer = Path(config["currentStatic"])
    current = _current_target(pointer)
    try:
        old = Path(start["oldStaticPath"]).resolve(strict=True)
    except OSError as error:
        raise HostFailure("static-main rollback target expired/unavailable; recovery cannot switch") from error
    if intent:
        candidate = Path(intent["candidateStaticPath"]).resolve(strict=True)
        if current == candidate:
            expected_digest = intent.get("staticTreeSha256")
            if not isinstance(expected_digest, str) or _tree_sha256(candidate) != expected_digest:
                raise HostFailure("static-main recovery candidate differs from the exact switch-intent tree")
            _finish_static_main_managed_pdf_commit(config, candidate, intent["staticTreeSha256"])
            try:
                _static_main_rollback(config, state, start, candidate, automatic=True,
                                      after_switch=lambda: _finish_static_main_managed_pdf_commit(
                                          config, old, start["oldStaticTreeSha256"]))
            except HostFailure as error:
                if "rollback refused because it would restore retired managed PDF routes" not in str(error) \
                        and "previous release has no managed PDF proof" not in str(error):
                    raise
                _wait_health(config["siteHealthUrl"], 120)
                _served_release_matches(config, start["sourceSha"], operation_id, expected_digest)
                if config.get("sitePublicationMarker"):
                    pdf_state = _static_main_managed_pdf_session(config).managed_pdf_state_value()
                    if pdf_state and pdf_state["committed"]["generation"] > 0:
                        _verify_managed_pdf_serving(config, pdf_state["committed"])
                state._append({"version": 1, "record": "static-main-recovered", "operationKind": "static-main",
                               "operationId": operation_id, "sourceSha": start["sourceSha"],
                               "restoredStaticPath": str(candidate), "staticTreeSha256": expected_digest,
                               "recovery": "kept-activated-release-after-rollback-refusal"})
                return {"operationId": operation_id, "phase": "recovered", "currentStaticPath": str(candidate)}
        elif current != old:
            raise HostFailure("static-main recovery refused to replace a newer foreign static pointer")
        else:
            if _tree_sha256(old) != start.get("oldStaticTreeSha256"):
                raise HostFailure("static-main recovery target differs from the exact old static tree")
            _finish_static_main_managed_pdf_commit(config, old, start["oldStaticTreeSha256"])
    elif current != old:
        raise HostFailure("static-main recovery found an unjournaled currentStatic change")
    state._append({"version": 1, "record": "static-main-recovered", "operationKind": "static-main",
                   "operationId": operation_id, "sourceSha": start["sourceSha"],
                   "restoredStaticPath": str(old)})
    return {"operationId": operation_id, "phase": "recovered"}


def _production_migration_static_proof(config: dict[str, Any], state: RehearsalState, operation_id: str,
                                       source_sha: str, snapshot: Path, capture_manifest: Path,
                                       static_digest: str) -> Optional[dict[str, Any]]:
    if config.get("profile") != "production-paired":
        return None
    rows = state._operation_rows(operation_id)
    intents = [row for row in rows if row.get("record") == "historical-cohort-intent"]
    if not intents:
        return None
    selected = [row for row in rows if row.get("record") == "historical-cohort-selected"]
    if len(intents) != 1 or len(selected) != 1:
        raise HostFailure("production migration has no uniquely selected cohort")
    intent = intents[0]
    binding = intent["binding"]
    manifest = selected[0]["manifest"]
    if (intent.get("sourceSha") != source_sha or selected[0].get("sourceSha") != source_sha
            or manifest.get("receiptSha256") != intent["receiptSha256"]
            or any(manifest.get(key) != binding[key] for key in (
                "operationId", "sourceCommit", "candidateDatabaseSha256", "registrySha256", "migrationPlanDigest"))):
        raise HostFailure("production migration selected cohort differs from its journal binding")
    source_root = _candidate_root(config, source_sha, operation_id)
    receipt_path = _cms_artifact_path(source_root, operation_id).parent / "receipt.json"
    try:
        receipt_bytes = _cohort_file(receipt_path)
        receipt = json.loads(receipt_bytes)
    except (OSError, ValueError) as error:
        raise HostFailure("selected production migration receipt is unreadable") from error
    if (sha256_file_bytes(receipt_bytes) != intent["receiptSha256"]
            or receipt.get("registryBinding") != binding
            or receipt.get("operationId") != operation_id or receipt.get("sourceCommitSha") != source_sha):
        raise HostFailure("selected production migration receipt differs from the journal")
    backup = _backup_manifest(config, operation_id)
    fresh = intent.get("freshComposition")
    if receipt.get("inheritedCohort") is not None:
        if receipt.get("compositionAudit", {}).get("mode") != "inherited-cohort":
            raise HostFailure("inherited production migration lacks its sealed cohort audit")
        records = [row for row in rows if row.get("record") == "organization-seed-admitted"]
        has_organization_proof = isinstance(fresh, dict) and fresh.get("mode") == "organization-content-seed-v1"
        if (bool(records) or "organizationSeed" in receipt) != has_organization_proof:
            raise HostFailure("selected organization seed lacks its dedicated migration proof")
        if fresh is None:
            return None
        if has_organization_proof:
            if (len(records) != 1 or records[0].get("operationId") != operation_id or records[0].get("sourceSha") != source_sha
                    or not SHA256_RE.fullmatch(str(records[0].get("seedSha256")))
                    or receipt.get("organizationSeed", {}).get("binding", {}).get("seedSha256") != records[0]["seedSha256"]
                    or fresh.get("sourceDatabaseSha256") != binding["sourceDatabaseSha256"]
                    or fresh.get("audit") != {"passed": True, "operationId": operation_id,
                                             "seedSha256": records[0]["seedSha256"],
                                             "candidateDatabaseSha256": binding["candidateDatabaseSha256"]}):
                raise HostFailure("organization migration proof differs from the admitted seed and audited database")
        else:
            is_book = fresh.get("mode") == "book-seller-seed-v1"
            seed = fresh.get("bookSellerSeed") if is_book else fresh.get("studentDocumentForm")
            expected_step = "book-seller-page-v1" if is_book else "student-document-form-v1"
            after_form = fresh.get("mode") == "occurrence-start-time-after-form-v1"
            with_occurrence = after_form or fresh.get("mode") == "student-form-and-occurrence-start-time-v1"
            if (with_occurrence != ("occurrenceStartTime" in fresh)
                    or (with_occurrence and not _reviewed_occurrence_ledger(fresh["occurrenceStartTime"]))
                    or not isinstance(seed, dict) or after_form != ("inheritedOperationId" in seed)
                    or (after_form and seed["inheritedOperationId"] in (None, "", operation_id))
                    or fresh.get("mode") not in ("book-seller-seed-v1", "student-document-form-v1",
                                                 "student-form-and-occurrence-start-time-v1", "occurrence-start-time-after-form-v1")
                    or seed.get("stepId") != expected_step
                    or seed.get("receiptSha256") != intent["receiptSha256"]
                    or seed.get("planSha256") != binding["migrationPlanDigest"]
                    or seed.get("sourceDatabaseSha256") != binding["sourceDatabaseSha256"]
                    or seed.get("candidateDatabaseSha256") != binding["candidateDatabaseSha256"]
                    or not SHA256_RE.fullmatch(str(seed.get("stepSha256", "")))
                    or not SHA256_RE.fullmatch(str(seed.get("lineageId", "")))
                    or (not is_book and (not isinstance(seed.get("ledgerResult"), dict)
                        or type(seed["ledgerResult"].get("updatedRows")) is not int
                        or seed["ledgerResult"]["updatedRows"] not in (0, 1, 2)))):
                raise HostFailure("inherited content migration attestation differs from its source, plan, receipt, or candidate")
        if (fresh.get("backupArchiveSha256") != backup["archiveSha256"]
                or fresh.get("backupDatabaseSha256") != backup["databaseSha256"]
                or fresh.get("backupMediaManifestSha256") != backup["mediaManifestSha256"]):
            raise HostFailure("inherited content migration proof differs from the verified backup")
        source_live_sha = intent.get("sourceLiveSha256")
        post_checkpoint_live_sha = backup.get("postCheckpointLiveSha256")
        if (not SHA256_RE.fullmatch(str(source_live_sha or ""))
                or not SHA256_RE.fullmatch(str(post_checkpoint_live_sha or ""))
                or source_live_sha != post_checkpoint_live_sha):
            raise HostFailure("inherited content migration proof differs from the verified post-checkpoint live database")
        capture_bytes = _cohort_file(capture_manifest)
        capture = json.loads(capture_bytes)
        projected = json.loads(_cohort_file(snapshot, maximum=100 * 1024 * 1024))
        target = fresh.get("targetProjection")
        if (capture.get("operationId") != operation_id or capture.get("sourceSha") != source_sha
                or capture.get("profile") != "production-static"
                or capture.get("databaseSha256") != binding["candidateDatabaseSha256"]
                or not isinstance(target, dict)
                or target != _production_target_projection(projected, capture_bytes,
                    _cohort_file(capture_manifest.with_name("media-manifest.json")))
                or (not has_organization_proof and not isinstance(fresh.get("publicProjection"), dict))):
            raise HostFailure("inherited migration capture differs from its audited public projection")
        composition = {**fresh, "backupArchiveSha256": backup["archiveSha256"],
            "backupDatabaseSha256": backup["databaseSha256"],
            "backupMediaManifestSha256": backup["mediaManifestSha256"],
            "sourceLiveSha256": source_live_sha,
            "targetProjection": target}
        return {
            "version": 1, "operationId": operation_id, "sourceSha": source_sha,
            "runId": capture.get("runId"), "attempt": capture.get("attempt"),
            "receiptSha256": intent["receiptSha256"], "captureSha256": sha256_file_bytes(capture_bytes),
            "staticTreeSha256": static_digest, "registrySha256": binding["registrySha256"],
            "migrationPlanDigest": binding["migrationPlanDigest"],
            "sourceDatabaseSha256": binding["sourceDatabaseSha256"], "composition": composition,
        }
    if not isinstance(fresh, dict) or not isinstance(fresh.get("stageSnapshots"), dict):
        raise HostFailure("fresh production migration has no independent composition proof")
    if (fresh.get("compositionContractDigest") != receipt.get("compositionReview", {}).get("expectedContractDigest")
            or len(fresh["stageSnapshots"]) != 4
            or any(receipt.get("stageSnapshots", {}).get(step, {}).get("snapshotFingerprint") != digest
                   for step, digest in fresh["stageSnapshots"].items())):
        raise HostFailure("fresh production migration stages differ from independently audited evidence")
    stages_root = receipt_path.parent / "stage-snapshots"
    for step, accepted in fresh["stageSnapshots"].items():
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", step):
            raise HostFailure("fresh production stage has an invalid identity")
        stage = stages_root / f"{operation_id}.{step}.db"
        if (receipt["stageSnapshots"][step]["path"] != str(stage)
                or any(os.path.lexists(str(stage) + suffix) for suffix in ("-wal", "-shm", "-journal"))):
            raise HostFailure("fresh production stage path or SQLite sidecars changed")
        raw = _cohort_file(stage, maximum=1024 * 1024 * 1024)
        actual = sha256_file_bytes(json.dumps([sha256_file_bytes(raw), None], separators=(",", ":")).encode())
        if actual != accepted:
            raise HostFailure("fresh production stage bytes changed after independent audit")
    if (fresh.get("backupArchiveSha256") != backup["archiveSha256"]
            or fresh.get("backupDatabaseSha256") != backup["databaseSha256"]
            or fresh.get("backupMediaManifestSha256") != backup["mediaManifestSha256"]):
        raise HostFailure("fresh production migration proof differs from the verified backup")
    capture_bytes = _cohort_file(capture_manifest)
    capture = json.loads(capture_bytes)
    projected = json.loads(_cohort_file(snapshot, maximum=100 * 1024 * 1024))
    target = fresh["targetProjection"]
    if (capture.get("operationId") != operation_id or capture.get("sourceSha") != source_sha
            or capture.get("profile") != "production-static"
            or capture.get("databaseSha256") != binding["candidateDatabaseSha256"]
            or target != _production_target_projection(projected, capture_bytes,
                                                       _cohort_file(capture_manifest.with_name("media-manifest.json")))):
        raise HostFailure("static snapshot differs from the independently checked target projection")
    return {
        "version": 1, "operationId": operation_id, "sourceSha": source_sha,
        "runId": capture.get("runId"), "attempt": capture.get("attempt"),
        "receiptSha256": intent["receiptSha256"], "captureSha256": sha256_file_bytes(capture_bytes),
        "staticTreeSha256": static_digest, "registrySha256": binding["registrySha256"],
        "migrationPlanDigest": binding["migrationPlanDigest"], "composition": fresh,
    }


def _static_publish(config: dict[str, Any], state: RehearsalState, args: argparse.Namespace) -> dict[str, Any]:
    op, sha = args.operation_id, args.source_sha
    phase = state.phase(op)
    if phase.get("sourceSha") != sha:
        raise HostFailure("static publication source SHA differs from the operation journal")
    if phase["phase"] == "committed":
        _reopen(config, state, op)
        return {"operationId": op, "sourceSha": sha, "phase": "committed"}
    if phase["phase"] != "cms-activated" and phase["phase"] != "new-pair-accepted":
        raise HostFailure("static publication requires an accepted CMS update under the same operation ID")
    source_root = _candidate_root(config, sha, op)
    if source_root.is_symlink() or not source_root.is_dir():
        raise HostFailure("admitted source candidate is missing")
    _verify_fence(config)
    built = source_root / ("web/dist" if config.get("profile") in ("initial-prod", "production-paired")
                          else "web/dist-demo193")
    if not args.browser_digest:
        retained = Path(config["staticReleaseRoot"]) / f"{sha}-{op}"
        if os.path.lexists(retained):
            if retained.is_symlink() or not retained.is_dir():
                raise HostFailure("retained static candidate is not a real directory")
            try:
                retained_info = json.loads((retained / "release.json").read_text(encoding="utf-8"))
                snapshot = json.loads((source_root / "web/.snapshot/snapshot.json").read_text(encoding="utf-8"))
                capture = json.loads((source_root / ".staging193-rehearsal" / op / "capture/manifest.json")
                                     .read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise HostFailure("retained static candidate lacks its operation-bound snapshot proof") from error
            digest = _tree_sha256(retained)
            snapshot_id = snapshot.get("snapshotId")
            expected_capture_profile = ("production-static" if config.get("profile") == "production-paired"
                                         else config.get("profile", "staging194"))
            if (retained_info.get("commit") != sha or retained_info.get("operationId") != op
                    or retained_info.get("staticTreeSha256") != digest
                    or not isinstance(snapshot_id, str) or not snapshot_id.startswith("snap:")
                    or retained_info.get("snapshotId") != snapshot_id
                    or snapshot.get("captureProof", {}).get("captureId") != op
                    or capture.get("operationId") != op or capture.get("sourceSha") != sha
                    or capture.get("profile", "staging194") != expected_capture_profile):
                raise HostFailure("retained static candidate differs from its sealed operation capture")
            return {"operationId": op, "sourceSha": sha, "phase": "browser-check-required",
                    "staticTreeSha256": digest, "snapshotId": snapshot_id}
        if phase["phase"] == "cms-activated" or not built.is_dir():
            capture = source_root / ".staging193-rehearsal" / op / "capture"
            if capture.is_symlink() or not capture.is_dir():
                raise HostFailure("sealed CMS capture is missing before static build")
            if config.get("profile", "staging194") == "staging194":
                built, built_digest = _build_static(config, source_root, capture, operation_id=op,
                                                    staging194_registration_links=True)
            else:
                built, built_digest = _build_static(config, source_root, capture, operation_id=op)
        else:
            built_digest = _tree_sha256(built)
        digest = built_digest
        release = _store_static(config, sha, op, built, digest)
        return {"operationId": op, "sourceSha": sha, "phase": "browser-check-required",
                "staticTreeSha256": digest, "snapshotId": json.loads((release / "release.json").read_text(encoding="utf-8")).get("snapshotId")}
    release = Path(config["staticReleaseRoot"]) / f"{sha}-{op}"
    if release.is_symlink() or not release.is_dir():
        raise HostFailure("retained static release is missing before browser acceptance")
    digest = _tree_sha256(release)
    if args.browser_digest != digest:
        raise HostFailure("browser acceptance digest differs from the served static candidate")
    if config.get("profile", "staging194") == "staging194":
        try:
            metadata = json.loads((release / "release.json").read_text(encoding="utf-8"))
            snapshot_path = source_root / "web/.snapshot/snapshot.json"
            snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
            registration_proof = json.loads((release / ".ikpk-registration-proof.json").read_text(encoding="utf-8"))
            if (metadata["commit"] != sha or metadata["operationId"] != op or metadata["staticTreeSha256"] != digest
                    or metadata["snapshotId"] != snapshot["snapshotId"]
                    or registration_proof["snapshotFileSha256"] != sha256_file(snapshot_path)):
                raise ValueError("snapshot proof mismatch")
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise HostFailure("paired staging194 registration snapshot proof changed before switch") from error
    start = next((row for row in state._operation_rows(op) if row.get("record") == "start"), None)
    if not start:
        raise HostFailure("operation journal has no source admission record")
    if start.get("oldPair", {}).get("configSha256") != _config_sha256(config):
        raise HostFailure("staging configuration changed after the operation began")
    provenance = json.loads((_candidate_root(config, sha, op) / ".ikpk-rehearsal-ci.json").read_text(encoding="utf-8"))
    if provenance.get("sourceSha") != sha or provenance.get("repository") != "pgorbachev/ikpk":
        raise HostFailure("static candidate provenance no longer matches the pinned source identity")
    capture_root = source_root / ".staging193-rehearsal" / op / "capture"
    _production_migration_static_proof(config, state, op, sha, source_root / "web/.snapshot/snapshot.json",
                                       capture_root / "manifest.json", digest)
    operation_rows = state._operation_rows(op)
    prior_switch_intent = next((row for row in operation_rows
                                if row.get("record") == "paired-static-switch-intent"
                                and row.get("candidateStaticPath") == str(release.resolve(strict=True))
                                and row.get("staticTreeSha256") == digest), None)
    try:
        already_switched = _current_target(Path(config["currentStatic"])) == release.resolve(strict=True)
    except HostFailure:
        already_switched = False
    _prepare_paired_pdf_directories(config, state, op, release, digest)
    pdf_session, managed_admission = _admit_paired_managed_pdf_candidate(
        config, release, digest, reconcile=not (already_switched and prior_switch_intent is not None))
    if managed_admission and managed_admission.get("managed"):
        if prior_switch_intent is None:
            state._append({"version": 1, "record": "paired-static-switch-intent", "operationKind": "paired",
                           "operationId": op, "sourceSha": sha, "candidateStaticPath": str(release.resolve()),
                           "staticTreeSha256": digest,
                           "retiredManagedPdfRoutes": managed_admission["retired"]})
        _prepare_managed_upload_locations(config, managed_admission)
    _switch_static_pointer(config, Path(config["currentStatic"]), release,
                           Path(config["staticReleaseRoot"]))
    if _current_target(Path(config["currentStatic"])) != release.resolve(strict=True):
        raise HostFailure("paired static candidate did not become currentStatic")
    retired_routes = set()
    if managed_admission and managed_admission.get("managed"):
        _finish_paired_managed_pdf_commit(config, release, digest)
        pdf_state = pdf_session.managed_pdf_state_value()
        _verify_managed_pdf_serving(config, pdf_state["committed"])
        retired_routes.update(pdf_state["committed"]["retired"])
        state._append({"version": 1, "record": "paired-static-switched", "operationKind": "paired",
                       "operationId": op, "sourceSha": sha, "candidateStaticPath": str(release.resolve()),
                       "staticTreeSha256": digest,
                       "retiredManagedPdfRoutes": managed_admission["retired"]})
    _wait_health(config["cmsHealthUrl"], 1200)
    cms_proof = _database_process_proof(_service_pid(config["cmsUnit"]), Path(config["cmsDatabase"]))
    _wait_health(config["siteHealthUrl"], 1200)
    served = _served_release_matches(config, sha, op, digest)
    candidate_release = json.loads((release / "release.json").read_text(encoding="utf-8"))
    if served.get("snapshotId") != candidate_release.get("snapshotId"):
        raise HostFailure("served release snapshot ID differs from the accepted candidate")
    for url in config.get("siteProbeUrls", []):
        response = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                        "--max-time", "15", url], timeout=20)
        if response.stdout.strip() != "200":
            raise HostFailure(f"served route probe failed: {url}")
    capture_root = source_root / ".staging193-rehearsal" / op / "capture"
    media_inventory = json.loads((capture_root / "media-manifest.json").read_text(encoding="utf-8")).get("media")
    if not isinstance(media_inventory, list) or not media_inventory:
        raise HostFailure("sealed CMS media inventory is unavailable for post-switch serving checks")
    from urllib.parse import quote
    for item in media_inventory:
        media_url = item.get("url") if isinstance(item, dict) else None
        if not isinstance(media_url, str) or not media_url.startswith(("/uploads/", "/media/")):
            raise HostFailure("sealed CMS media inventory has an invalid public URL")
        if media_url in retired_routes:
            continue
        response = run(["/usr/bin/curl", "--silent", "--output", "/dev/null", "--write-out", "%{http_code}",
                        "--max-time", "15", config["siteBaseUrl"].rstrip("/") + quote(media_url, safe="/%")], timeout=20)
        if response.stdout.strip() not in ("200", "304"):
            raise HostFailure(f"captured media is not served after static switch: {media_url}")
    marker = state._read_marker() or {}
    if not marker.get("newPairAccepted"):
        cms_root = _current_target(Path(config["currentCms"]))
        media_uploads = next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                             if item["prefix"] == "/uploads/")
        capture_manifest = json.loads((capture_root / "manifest.json").read_text(encoding="utf-8"))
        backup_manifest = json.loads((Path(config["backupRoot"]) / op / "manifest.json").read_text(encoding="utf-8"))
        state.accept_new_pair(op, {"sourceSha": sha, "cmsSha": sha,
                                   "cmsPayloadSha256": _cms_payload_sha256(cms_root, media_uploads),
                                   "staticSha": sha, "staticTreeSha256": digest,
                                   "cmsDatabaseSha256": capture_manifest["databaseSha256"],
                                   "cmsMediaManifestSha256": capture_manifest["mediaManifestSha256"],
                                   "cmsCaptureBundleSha256": _tree_sha256(capture_root),
                                   "oldDatabaseSha256": backup_manifest["databaseSha256"],
                                   "oldMediaManifestSha256": backup_manifest["mediaManifestSha256"],
                                   "configSha256": _config_sha256(config),
                                   "snapshotId": served.get("snapshotId"), "cmsDatabaseProof": cms_proof})
    state.commit(op)
    _reopen(config, state, op)
    return {"operationId": op, "sourceSha": sha, "phase": "committed", "staticTreeSha256": digest,
            "cmsDatabaseProof": cms_proof}


def _export_static(config: dict[str, Any], state: RehearsalState, operation_id: str,
                   source_sha: str) -> bytes:
    phase = state.phase(operation_id)
    if phase.get("sourceSha") != source_sha or phase.get("phase") not in ("cms-activated", "new-pair-accepted"):
        raise HostFailure("static export requires the matching fenced CMS operation")
    release = Path(config["staticReleaseRoot"]) / f"{source_sha}-{operation_id}"
    if release.is_symlink() or not release.is_dir():
        raise HostFailure("retained static candidate is unavailable for off-host acceptance")
    candidate = _candidate_root(config, source_sha, operation_id)
    snapshot = candidate / "web/.snapshot/snapshot.json"
    capture_manifest = candidate / ".staging193-rehearsal" / operation_id / "capture/manifest.json"
    for required in (snapshot, capture_manifest):
        if required.is_symlink() or not required.is_file():
            raise HostFailure("sealed source snapshot proof is unavailable for off-host acceptance")
    proof = _production_migration_static_proof(config, state, operation_id, source_sha,
                                              snapshot, capture_manifest, _tree_sha256(release))
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:") as archive:
        for path in sorted(release.rglob("*")):
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode):
                raise HostFailure("retained static candidate contains a non-regular object")
            archive.add(path, arcname="static/" + path.relative_to(release).as_posix(), recursive=False)
        archive.add(snapshot, arcname="snapshot/snapshot.json", recursive=False)
        archive.add(capture_manifest, arcname="snapshot/capture-manifest.json", recursive=False)
        if proof is not None:
            payload = json.dumps(proof, separators=(",", ":")).encode()
            info = tarfile.TarInfo("snapshot/production-migration-proof.json")
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
    return buffer.getvalue()


def _restore_media(config: dict[str, Any], backup_dir: Path, manifest: dict[str, Any]) -> None:
    entries = manifest.get("media")
    if not isinstance(entries, list):
        raise HostFailure("backup media manifest is malformed")
    roots = {entry["prefix"]: Path(entry["path"]) for entry in config["mediaRoots"]}
    uploads = roots.get("/uploads/")
    if uploads is None:
        raise HostFailure("configured /uploads/ restore root is unavailable")
    uploads = uploads.resolve(strict=True)
    if uploads.is_symlink() or not uploads.is_dir():
        raise HostFailure("configured uploads restore root must be a real directory")
    validated: list[tuple[str, Path, Path, dict[str, Any]]] = []
    for item in entries:
        prefix = next((value for value in roots if item.get("url", "").startswith(value)), None)
        if not prefix or item.get("originalName") != item["url"][len(prefix):]:
            raise HostFailure("backup media path does not match configured URL roots")
        relative = Path(item["originalName"])
        if relative.is_absolute() or any(part in (".", "..") for part in relative.parts):
            raise HostFailure("backup media path is unsafe")
        source = backup_dir / item["file"]
        if not source.is_file() or source.is_symlink() or sha256_file(source) != item["sha256"]:
            raise HostFailure("backup media bytes failed digest verification")
        validated.append((prefix, relative, source, item))
    for path in sorted(uploads.rglob("*"), key=lambda item: len(item.parts), reverse=True):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise HostFailure("current uploads tree contains an unsafe object")
        path.unlink() if path.is_file() else path.rmdir()
    for prefix, relative, source, item in validated:
        # /media/ is served from the selected immutable static release. Recovery
        # restores its old bytes by switching the static pointer, never by writing
        # through current/media (which could resolve to the candidate release).
        if prefix == "/media/":
            continue
        destination = uploads / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        os.chmod(destination, int(item["mode"]))
        os.chown(destination, int(item["uid"]), int(item["gid"]))


def _verify_staging_local_recovery(config: dict[str, Any], state: RehearsalState,
                                   operation_id: str, source_sha: str,
                                   directory: Path, manifest: dict[str, Any]) -> None:
    """Verify every source before any local restore changes the live pair."""
    import sqlite3
    _seal_staging_local_backup(config, state, operation_id, source_sha, manifest, create=False)
    archive_path = directory / "backup.tar"
    if (directory.is_symlink() or archive_path.is_symlink() or not archive_path.is_file()
            or (directory / "manifest.json").is_symlink()
            or (directory / "media").is_symlink()
            or (directory / "private-pdfs").is_symlink()):
        raise HostFailure("local backup archive is unsafe")
    try:
        with tarfile.open(archive_path, "r:") as archive:
            members = [item for item in archive.getmembers() if item.name == "manifest.json"]
            if len(members) != 1 or not members[0].isfile() or members[0].size > 16 * 1024 * 1024:
                raise HostFailure("local backup archive manifest is unsafe")
            archived = json.load(archive.extractfile(members[0]))
        if archived != {k: v for k, v in manifest.items() if k != "archiveSha256"}:
            raise HostFailure("local backup manifest differs from sealed archive")
        database = directory / "database.sqlite"
        if database.is_symlink() or not database.is_file() or sha256_file(database) != manifest.get("databaseSha256"):
            raise HostFailure("local backup database digest differs")
        db = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise HostFailure("local backup database integrity failed")
        finally:
            db.close()
        media_manifest = directory / "media-manifest.json"
        if media_manifest.is_symlink() or sha256_file(media_manifest) != manifest.get("mediaManifestSha256"):
            raise HostFailure("local backup media manifest digest differs")
        if json.loads(media_manifest.read_text(encoding="utf-8")) != {"media": manifest.get("media")}:
            raise HostFailure("local backup media inventory differs")
        _verify_private_pdf_backup(directory, manifest)
        roots = {item["prefix"]: Path(item["path"]) for item in config["mediaRoots"]}
        uploads = roots.get("/uploads/")
        if uploads is None or uploads.is_symlink() or not uploads.is_dir():
            raise HostFailure("local backup uploads target is unsafe")
        for item in manifest["media"]:
            prefix = next((p for p in roots if item.get("url", "").startswith(p)), None)
            if not prefix or item.get("originalName") != item["url"][len(prefix):]:
                raise HostFailure("local backup media path differs")
            rel, source_rel = Path(item["originalName"]), Path(item["file"])
            if (rel.is_absolute() or source_rel.is_absolute() or any(p in (".", "..") for p in rel.parts)
                    or any(p in (".", "..") for p in source_rel.parts) or source_rel.parent != Path("media")):
                raise HostFailure("local backup media path is unsafe")
            source = directory / source_rel
            if (source.is_symlink() or not source.is_file() or source.stat().st_size != item["size"]
                    or sha256_file(source) != item["sha256"]):
                raise HostFailure("local backup media digest differs")
        for entry in uploads.rglob("*"):
            if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
                raise HostFailure("live uploads contain an unsafe object")
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, tarfile.TarError) as error:
        raise HostFailure(f"local backup integrity verification failed: {error}") from error


def _capture_private_documents(config: dict[str, Any], database: Path, destination: Path,
                               *, active_only: bool = False) -> list[dict]:
    try:
        vault = Path(config["cmsDatabase"]).resolve(strict=True).parent / LIVE_DIRECTORY
        return copy_private_pdfs(database, vault, destination, expected_uid=pwd.getpwnam(config["cmsUser"]).pw_uid,
                                 active_only=active_only)
    except (OSError, ValueError) as error:
        raise HostFailure(f"private PDF capture failed: {error}") from error


def _verify_private_pdf_backup(directory: Path, manifest: dict[str, Any]) -> None:
    try:
        verify_private_pdf_backup(directory, manifest.get("privateDocuments", []))
    except (OSError, ValueError) as error:
        raise HostFailure(f"private PDF backup verification failed: {error}") from error


def _restore_private_documents(config: dict[str, Any], backup_dir: Path, manifest: dict[str, Any]) -> None:
    if not manifest.get("privateDocuments"):
        return
    try:
        vault = Path(config["cmsDatabase"]).resolve(strict=True).parent / LIVE_DIRECTORY
        user = pwd.getpwnam(config["cmsUser"])
        restore_private_pdfs(backup_dir, manifest.get("privateDocuments", []), vault, user.pw_uid, user.pw_gid)
    except (OSError, ValueError) as error:
        raise HostFailure(f"private PDF restore failed: {error}") from error


def _recover(config: dict[str, Any], state: RehearsalState, operation_id: str,
             *, stage_only: bool = False, expected_fingerprint: str | None = None,
             finalize_restore_fingerprint: str | None = None) -> dict[str, Any]:
    if any(row.get("operationKind") == "static-main" for row in state._operation_rows(operation_id)):
        raise HostFailure("static-main operation cannot enter CMS/database recovery")
    if state._is_committed(operation_id):
        raise HostFailure("recovery is closed after global commit; retry static-publish to finalize")
    start = next((row for row in state._operation_rows(operation_id) if row.get("record") == "start"), None)
    if not start:
        raise HostFailure("operation has no journaled old pair")
    local_backup = start.get("backupPolicy") == "staging-local-v1"
    if local_backup and config.get("profile", "staging194") != "staging194":
        raise HostFailure("staging local backup policy is invalid for this profile")
    if local_backup:
        local_manifest = Path(config["backupRoot"]) / operation_id / "manifest.json"
        if not local_manifest.is_file():
            raise HostFailure("local backup manifest is unavailable; recovery cannot reopen writers")
    old_pair = _effective_old_pair(state, operation_id)
    if (config.get("profile", "staging194") in ("staging194", "production-paired")
            and {"staticReleaseRoot", "currentStatic"}.issubset(config)
            and isinstance(old_pair.get("staticPath"), str)):
        current_static = _current_target(Path(config["currentStatic"]))
        old_static = Path(old_pair["staticPath"]).resolve(strict=True)
        if current_static != old_static:
            try:
                _assert_paired_automatic_rollback_pdf_compatible(config, current_static, old_static)
            except HostFailure as rollback_refusal:
                rows = state._operation_rows(operation_id)
                switch_intent = next((row for row in rows
                                      if row.get("record") == "paired-static-switch-intent"
                                      and row.get("operationId") == operation_id
                                      and row.get("sourceSha") == start.get("sourceSha")
                                      and row.get("candidateStaticPath") == str(current_static)), None)
                candidate = Path(config["staticReleaseRoot"]) / f"{start['sourceSha']}-{operation_id}"
                phase = state.phase(operation_id)
                if (switch_intent is None or candidate.resolve(strict=True) != current_static
                        or _tree_sha256(current_static) != switch_intent.get("staticTreeSha256")
                        or phase.get("phase") not in ("cms-activated", "new-pair-accepted")):
                    raise rollback_refusal
                try:
                    # The accepted candidate already owns the public pointer. Finish B
                    # through the ordinary paired checks; never restore an old release
                    # whose managed routes have now been retired.
                    result = _static_publish(config, state, argparse.Namespace(
                        operation_id=operation_id, source_sha=start["sourceSha"],
                        browser_digest=switch_intent["staticTreeSha256"]))
                    if result.get("phase") != "committed":
                        raise HostFailure("switched candidate did not complete its durable paired commit")
                    return {**result, "recoveryOutcome": "verified-forward-commit"}
                except Exception as error:
                    raise HostFailure(f"paired managed PDF rollback is incompatible and forward recovery of the switched candidate failed: {error}") from error
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    already_recovered = state._is_recovered(operation_id)
    staging194_previous_environment = None
    if config.get("profile", "staging194") == "staging194":
        if "cmsSourceEnvironment" in old_pair:
            _assert_staging194_source_env_effective(config)
            _staging194_cms_source_env(config)
            journaled_environment = old_pair["cmsSourceEnvironment"]
            if (not isinstance(journaled_environment, dict)
                    or not set(STAGING194_CMS_SOURCE_ENV_KEYS).issubset(journaled_environment)):
                raise HostFailure("operation journal has an invalid prior staging194 source environment")
            staging194_previous_environment = {
                key: journaled_environment[key] for key in STAGING194_CMS_SOURCE_ENV_KEYS}
            if any(not isinstance(value, str) or not value or "\n" in value or "\r" in value
                   for value in staging194_previous_environment.values()):
                raise HostFailure("operation journal has invalid staging194 source environment values")
            _assert_staging194_workspace_ready(config, staging194_previous_environment["IKPK_BUILD_WORKSPACE"])
    paired_uploads = None
    if config.get("profile") == "production-paired":
        paired_uploads = next((Path(item["path"]).resolve(strict=True) for item in config.get("mediaRoots", [])
                               if item.get("prefix") == "/uploads/"), None)

    def old_pair_content_matches() -> bool:
        if config.get("profile") != "production-paired":
            return True
        expected_payload = old_pair.get("cmsPayloadSha256")
        expected_media = old_pair.get("mediaStateSha256")
        return (paired_uploads is not None and isinstance(expected_payload, str) and isinstance(expected_media, str)
                and _cms_payload_sha256(_current_target(Path(config["currentCms"])), paired_uploads) == expected_payload
                and _media_state_sha256(_media_inventory(config)) == expected_media)

    def reopen_old_pair() -> bool:
        _restore_historical_cohort(config, state, operation_id)
        if str(_current_target(Path(config["currentCms"]))) != old_pair["cmsPath"]:
            raise HostFailure("old CMS release is not selected during recovery reopen")
        if not old_pair_content_matches():
            raise HostFailure("restored CMS and media payload differs from the journaled old pair")
        old_static = _current_target(Path(config["currentStatic"]))
        if _tree_sha256(old_static) != old_pair["staticTreeSha256"]:
            raise HostFailure("restored static pointer does not identify the recorded old bytes")
        if config.get("profile", "staging194") in ("staging194", "production-paired"):
            _finish_paired_managed_pdf_commit(config, old_static, old_pair["staticTreeSha256"])
            _restore_paired_pdf_directories(config, state, operation_id, old_static)
        if config.get("profile") == "production-paired":
            previous_environment = old_pair.get("cmsSourceEnvironment")
            if not isinstance(previous_environment, dict) or set(previous_environment) != set(PAIRED_CMS_ENV_KEYS):
                raise HostFailure("operation journal lacks the prior CMS source environment")
            _write_paired_cms_source_env(config, previous_environment)
        elif config.get("profile", "staging194") == "staging194":
            if "cmsSourceEnvironment" in old_pair:
                _write_staging194_cms_source_env(config, staging194_previous_environment)
        run(["/usr/bin/systemctl", "start", config["cmsUnit"]], timeout=120)
        _wait_health(config["cmsHealthUrl"], 1200)
        if config.get("profile", "staging194") == "staging194" and staging194_previous_environment is not None:
            _assert_staging194_process_source_env(config, staging194_previous_environment)
        _database_process_proof(_service_pid(config["cmsUnit"]), live)
        _wait_health(config["siteHealthUrl"], 1200)
        _set_flag(config, False)
        _write_gate(config, False)
        run(["/usr/bin/systemctl", "start", *config["writerUnits"]], timeout=120)
        return all(run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode == 0
                   for unit in [config["cmsUnit"], *config["writerUnits"]])

    def verify_restored_cohort(database_sha: str) -> bool:
        if (sha256_file(live) != database_sha
                or str(_current_target(Path(config['currentCms']))) != old_pair['cmsPath']
                or _tree_sha256(_current_target(Path(config['currentStatic']))) != old_pair['staticTreeSha256']
                or not old_pair_content_matches()):
            return False
        _restore_historical_cohort(config, state, operation_id, verified_database_sha256=database_sha)
        return True

    prepared = next((row for row in state._operation_rows(operation_id)
                     if row.get("record") == "restore-prepared"), None)
    if finalize_restore_fingerprint is not None:
        if config.get("profile") != "production-paired" or not prepared:
            raise HostFailure("restore finalize requires a staged production-paired restore")
        fingerprint = finalize_restore_fingerprint
        if (not CONTENT_FINGERPRINT_RE.fullmatch(str(fingerprint)) or prepared.get("fingerprint") != fingerprint or
                prepared.get("databaseSha256") != sha256_file(live) or
                prepared.get("operationId") != operation_id):
            raise HostFailure("restore finalize identity or restored database changed")
        offhost_dir = Path(config["backupRoot"]) / operation_id / "offhost-backup"
        manifest = _backup_manifest(config, operation_id, offhost_dir)
        expected_media_sha = _media_state_sha256(manifest.get("media", []))
        if (manifest.get("mediaManifestSha256") != prepared.get("mediaManifestSha256") or
                expected_media_sha != prepared.get("mediaStateSha256") or
                _media_state_sha256(_media_inventory(config)) != expected_media_sha):
            raise HostFailure("restored CMS media bytes or permissions differ from the staged operation backup")
        state.recover(operation_id, lambda: verify_restored_cohort(prepared['databaseSha256']), reopen_old_pair)
        return {"operationId": operation_id, "phase": "recovered", "restoredPair": old_pair,
                "restoreFingerprint": fingerprint}

    if stage_only and prepared:
        if (prepared.get("databaseSha256") != sha256_file(live) or
                prepared.get("fingerprint") != expected_fingerprint):
            raise HostFailure("staged restore database bytes changed; refusing retry")
        _restore_historical_cohort(config, state, operation_id)
        return {"operationId": operation_id, "phase": "restore-staged", "restoredPair": old_pair,
                "databaseSha256": prepared["databaseSha256"]}
    if already_recovered:
        # The durable recovered row is the restore boundary. A retry may only reopen and
        # finalize, even if the prior process died after some writers had already restarted.
        state.recover(operation_id, lambda: False, reopen_old_pair)
        return {"operationId": operation_id, "phase": "recovered", "restoredPair": old_pair}

    cohort_restored = next((row for row in state._operation_rows(operation_id)
                            if row.get('record') == 'historical-cohort-restored'), None)
    if (cohort_restored is not None and not stage_only
            and config.get('profile') != 'production-paired'):
        _restore_historical_cohort(config, state, operation_id)
        state.recover(operation_id, lambda: verify_restored_cohort(cohort_restored['databaseSha256']), reopen_old_pair)
        return {'operationId': operation_id, 'phase': 'recovered', 'restoredPair': old_pair}

    # A production seal can also come from unchanged-pair recovery. Re-enter
    # that full read-only proof below; imported/prepared restores still require
    # provenance finalization and cannot take this path.
    if config.get("profile") == "production-paired" and not stage_only:
        imported_backup = Path(config["backupRoot"]) / operation_id / "offhost-backup"
        if prepared or imported_backup.exists():
            raise HostFailure("production backup is imported or restore is prepared; resume staged restore and provenance finalize")

    _start_acquisition(config, state, operation_id, start["sourceSha"], recovery=True)
    _write_gate(config, True)
    _verify_fence(config)
    _stop_writers(config)
    state.confirm_fence(operation_id, lambda: all(
        run(["/usr/bin/systemctl", "is-active", unit], check=False).returncode != 0
        for unit in config["writerUnits"]))
    state.require_restore_allowed(operation_id)
    backup_dir = Path(config["backupRoot"]) / operation_id
    server_manifest = backup_dir / "manifest.json"
    offhost_dir = backup_dir / "offhost-backup"
    live = Path(config["cmsDatabase"]).resolve(strict=True)
    if config.get("profile") == "production-paired" and server_manifest.exists() and not stage_only:
        phase = state.phase(operation_id).get("phase")
        if phase in ("fenced", "acquiring"):
            # Provenance admission can fail after backup but before CMS activation. If
            # exact old bytes and pointers are still live, reopen without a false restore
            # event or rewriting a database that was never changed.
            baseline = next((row.get("oldPair") for row in state._operation_rows(operation_id)
                             if row.get("record") == "fenced-baseline"), None)
            unchanged = False
            try:
                checkpoint_manifest = json.loads(server_manifest.read_text(encoding="utf-8"))
                checkpoint_database = backup_dir / "database.sqlite"
                import sqlite3
                _assert_no_database_handles(live)
                checked = sqlite3.connect(str(checkpoint_database))
                try:
                    backup_integrity = checked.execute("PRAGMA integrity_check").fetchone()[0]
                finally:
                    checked.close()
                unchanged = (isinstance(baseline, dict) and
                    isinstance(checkpoint_manifest.get("databaseSha256"), str) and
                    sha256_file(checkpoint_database) == checkpoint_manifest.get("databaseSha256") and
                    backup_integrity == "ok" and
                    sha256_file(live) == checkpoint_manifest.get("postCheckpointLiveSha256") and
                    str(_current_target(Path(config["currentCms"]))) == baseline.get("cmsPath") and
                    str(_current_target(Path(config["currentStatic"]))) == baseline.get("staticPath") and
                    _tree_sha256(_current_target(Path(config["currentStatic"]))) == baseline.get("staticTreeSha256") and
                    _media_state_sha256(_media_inventory(config)) == baseline.get("mediaStateSha256") and
                    _cms_payload_sha256(_current_target(Path(config["currentCms"])),
                        next(Path(item["path"]).resolve(strict=True) for item in config["mediaRoots"]
                             if item["prefix"] == "/uploads/")) == baseline.get("cmsPayloadSha256"))
            except (OSError, ValueError, sqlite3.Error, StopIteration):
                unchanged = False
            if unchanged:
                _record_historical_recovery_baseline(config, state, operation_id, old_pair)
                state.recover(operation_id, lambda: verify_restored_cohort(sha256_file(live)), reopen_old_pair)
                return {"operationId": operation_id, "phase": "recovered", "restoredPair": old_pair,
                        "dataRestored": False}
    if server_manifest.exists():
        if local_backup:
            manifest = _backup_manifest(config, operation_id)
            _verify_staging_local_recovery(config, state, operation_id, start["sourceSha"], backup_dir, manifest)
        else:
            if not offhost_dir.is_dir() or offhost_dir.is_symlink():
                raise HostFailure("explicit recovery requires the actual verified off-host backup bytes")
            manifest = _backup_manifest(config, operation_id, offhost_dir)
            backup_dir = offhost_dir
        database = backup_dir / "database.sqlite"
        if sha256_file(database) != manifest["databaseSha256"]:
            raise HostFailure("old database backup bytes fail their captured digest")
        import sqlite3
        checked = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            if checked.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise HostFailure("old database backup failed SQLite integrity verification")
        finally:
            checked.close()
        _record_historical_recovery_baseline(config, state, operation_id, old_pair)
        _assert_no_database_handles(live)
        if cohort_restored is None:
            _copy_atomic(database, live)
        elif sha256_file(live) != manifest['databaseSha256']:
            raise HostFailure('sealed restored historical cohort changed before staging')
        _restore_private_documents(config, backup_dir, manifest)
        _restore_media(config, backup_dir, manifest)
        _switch_pointer(Path(config["currentCms"]), Path(old_pair["cmsPath"]), Path(config["releaseRoot"]))
        _switch_static_pointer(config, Path(config["currentStatic"]), Path(old_pair["staticPath"]),
                               Path(config["staticReleaseRoot"]))
        expected_database_sha = manifest["databaseSha256"]
    else:
        # No destructive work starts before the final backup. If acquisition was interrupted
        # before it completed, preserve any editor writes that landed before the fence closed.
        import sqlite3
        _assert_no_database_handles(live)
        checked = sqlite3.connect(f"file:{live}?mode=ro", uri=True)
        try:
            if checked.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise HostFailure("live database is not intact after interrupted acquisition")
        finally:
            checked.close()
        if str(_current_target(Path(config["currentCms"]))) != old_pair["cmsPath"]:
            raise HostFailure("CMS code changed before backup; restore requires an intact old release")
        if str(_current_target(Path(config["currentStatic"]))) != old_pair["staticPath"]:
            raise HostFailure("static code changed before backup; restore requires the old release")
        _record_historical_recovery_baseline(config, state, operation_id, old_pair)
        expected_database_sha = sha256_file(live)
    if stage_only:
        if (config.get("profile") != "production-paired" or not server_manifest.exists() or
                not isinstance(expected_fingerprint, str) or not CONTENT_FINGERPRINT_RE.fullmatch(expected_fingerprint)):
            raise HostFailure("staged restore requires the verified production backup")
        if (any(row.get('record') == 'historical-cohort-baseline' for row in state._operation_rows(operation_id))
                and not verify_restored_cohort(expected_database_sha)):
            raise HostFailure('staged historical cohort restore did not verify')
        state._append({"version": 1, "record": "restore-prepared", "operationId": operation_id,
                       "sourceSha": start["sourceSha"], "databaseSha256": expected_database_sha,
                       "staticTreeSha256": old_pair["staticTreeSha256"], "fingerprint": expected_fingerprint,
                       "mediaManifestSha256": manifest["mediaManifestSha256"],
                       "mediaStateSha256": _media_state_sha256(manifest.get("media", []))})
        return {"operationId": operation_id, "phase": "restore-staged", "restoredPair": old_pair,
                "databaseSha256": expected_database_sha}
    state.recover(operation_id, lambda: verify_restored_cohort(expected_database_sha), reopen_old_pair)
    return {"operationId": operation_id, "phase": "recovered", "restoredPair": old_pair}


def _status_or_idle_if_fresh(state: RehearsalState, operation_id: str,
                            config: dict[str, Any]) -> dict[str, Any]:
    try:
        return state.phase(operation_id)
    except RehearsalRefusal as error:
        if str(error) != "operation has no maintenance marker or terminal journal record":
            raise
        history = state.read_journal_for_cleanup()
        rows = [row for row in history if row.get("operationId") == operation_id]
        if (state._read_marker() is None and len(rows) == 1 and rows[0].get("record") == "start"
                and rows[0].get("backupPolicy") == "staging-local-v1"
                and state._unfinished_operation_ids(history) == {operation_id}
                and SHA_RE.fullmatch(rows[0].get("sourceSha", ""))):
            return {"operationId": operation_id, "sourceSha": rows[0]["sourceSha"],
                    "phase": "acquiring", "backupPolicy": "staging-local-v1"}
        history = state.read_journal_for_cleanup(validate_history=True)
        if (state._read_marker() is not None
                or any(row.get("operationId") == operation_id for row in history)
                or state._unfinished_operation_ids(history)
                or os.path.lexists(config["maintenanceFlag"])):
            raise
        if _read_site_publication_marker(config) is not None:
            raise HostFailure("site publication marker exists; operation status is unknown")
        return {"operationId": operation_id, "phase": "idle"}


def dispatch(args: argparse.Namespace) -> dict[str, Any]:
    if os.geteuid() != 0:
        raise HostFailure("host command must run through the installed root-owned entrypoint")
    if args.action != "cleanup-site":
        RehearsalState._validate_identity(args.operation_id, getattr(args, "source_sha", None))
    profile = getattr(args, "profile", "staging194")
    accept_expired_rollback = getattr(args, "accept_expired_rollback", False)
    if accept_expired_rollback and (profile != "staging194" or args.action != "static-main-recover"
                                    or getattr(args, "rollback_committed", False)):
        raise HostFailure("accepting an expired static rollback is restricted to staging194 recovery")
    expected_installed_cms_sha = getattr(args, "expected_installed_cms_sha", None)
    if expected_installed_cms_sha is not None:
        if profile != "staging194" or args.action != "static-main":
            raise HostFailure("expected installed CMS SHA is supported only for staging194 static-main")
        if not isinstance(expected_installed_cms_sha, str) or not SHA_RE.fullmatch(expected_installed_cms_sha):
            raise HostFailure("expected installed CMS SHA must be a full lowercase commit ID")
    expected_helper_identity = getattr(args, "expected_host_helper_identity", None)
    if expected_helper_identity is not None:
        if (profile != "staging194" or args.action != "cms-update"
                or not isinstance(expected_helper_identity, str)
                or not SHA256_RE.fullmatch(expected_helper_identity)):
            raise HostFailure("expected host helper identity is restricted to staging194 cms-update")
        prelocked_fd = getattr(args, "_publication_lock_fd", None)
        if type(prelocked_fd) is not int or prelocked_fd < 0:
            raise HostFailure("paired host helper requires the publication lock before helper import")
    config_path = (INITIAL_PROD_CONFIG_PATH if profile == "initial-prod" else
                   PRODUCTION_STATIC_CONFIG_PATH if profile == "production-static" else
                   PRODUCTION_PAIRED_CONFIG_PATH if profile == "production-paired" else CONFIG_PATH)
    config = (_root_config(config_path, expected_profile=profile, validate_temporary_root=False)
              if args.action == "cleanup-site" else
              _root_config(config_path, expected_profile=profile))
    cleanup_marker_snapshot = None
    if args.action == "cleanup-site":
        config, profile, cleanup_marker_snapshot = _select_cleanup_profile(config, profile)
    # cleanup-site writes only to explicitly configured state/marker paths; its
    # systemd unit uses PrivateTmp, so the host's shared staging temp root is
    # intentionally not visible or needed here.
    if args.action != "cleanup-site":
        _configure_profile_temp(config)
    if profile == "production-static" and args.action not in (
            "static-main", "static-main-recover", "export-static-main", "status", "cleanup-site"):
        raise HostFailure("production-static permits only static-main publication and recovery")
    if profile == "production-paired" and args.action not in (
            "cms-update", "static-publish", "export-backup", "export-static", "export-migration-pause", "recover", "restore",
            "finalize-recover", "status", "cleanup-site"):
        raise HostFailure("production-paired permits only paired CMS update, static publish, and recovery")
    if profile == "initial-prod" and args.action == "recover":
        raise HostFailure("initial-prod recovery is disabled; keep the production fence closed for owner direction")
    if (profile == "initial-prod" and args.action not in ("validate-config", "cleanup-site")
            and args.operation_id != INITIAL_PROD_OPERATION_ID):
        raise HostFailure("initial-prod accepts only its fixed single-use operation ID")
    if getattr(args, "space_preflight", False):
        operation_kind = getattr(args, "space_preflight_for", None)
        if args.action != "status" or operation_kind not in ("cms-update", "static-main"):
            raise HostFailure("space preflight is available only through status")
        return _space_preflight(config, args.operation_id, operation_kind)
    state = RehearsalState(Path(config["stateDir"]))
    prelocked_fd = getattr(args, "_publication_lock_fd", None)
    if args.action != "status" and args.action not in DESTINATION_LOCKED_ACTIONS:
        raise HostFailure("host action has no destination lock policy")
    destination_lock = (nullcontext() if args.action == "status" else
        _destination_publication_lock(config, prelocked_fd=prelocked_fd))
    preview_workspaces = args.action == "cleanup-site" and getattr(args, "preview_workspaces", False)
    operation_lock = state.lock(create=False) if preview_workspaces else state.lock()
    with destination_lock, operation_lock:
        if profile == "staging194" and args.action == "cms-update":
            try:
                admitted_provenance = json.loads(base64.b64decode(args.provenance_b64, validate=True))
            except (AttributeError, ValueError, TypeError) as error:
                raise HostFailure("source CI provenance is not valid base64 JSON") from error
            has_helper_evidence = isinstance(admitted_provenance, dict) and "hostHelperArtifact" in admitted_provenance
            if (has_helper_evidence != (expected_helper_identity is not None)):
                raise HostFailure("host helper provenance and under-lock identity admission must be supplied together")
            if expected_helper_identity is not None:
                _trusted_host_helper_artifact(admitted_provenance, expected_helper_identity)
        if expected_helper_identity is not None and _host_helper_runtime_identity() != expected_helper_identity:
            raise HostFailure("installed host helper identity changed before the destination lock was acquired")
        try:
            # The ordinary journal reader repairs torn tails. Validate before
            # any dispatch path (including status/export) can call it.
            history = state.read_journal_for_cleanup()
        except RehearsalRefusal as error:
            raise HostFailure(str(error)) from error
        if args.action == "static-main" and expected_installed_cms_sha is not None:
            installed_cms_sha = _staging194_current_cms_source_sha(config, state)
            if installed_cms_sha != expected_installed_cms_sha:
                raise HostFailure("installed CMS source SHA is unknown or differs from the expected revision")
        unfinished = RehearsalState._unfinished_operation_ids(history)
        marker = _read_site_publication_marker(config)
        if accept_expired_rollback:
            matching_expiry_audit = any(
                row.get("operationId") == args.operation_id
                and row.get("record") == "static-main-rollback-expired"
                for row in history)
            marker_matches = (marker is not None and marker.get("profile") == "staging194"
                              and marker.get("operationId") == args.operation_id
                              and marker.get("phase") == "cleanup-pending")
            if not marker_matches and not (marker is None and matching_expiry_audit):
                raise HostFailure("expired rollback acceptance requires this operation's cleanup-pending marker")
            if not getattr(args, "operator", None) or not getattr(args, "reason", None):
                raise HostFailure("expired rollback acceptance requires --operator and --reason")
        recovery_actions = ("recover", "restore", "finalize-recover", "static-main-recover")
        matching_rows = [row for row in history if row.get("operationId") == getattr(args, "operation_id", None)]
        if (args.action in recovery_actions and marker is not None
                and marker.get("phase") == "active" and marker.get("profile") == profile
                and marker.get("operationId") == getattr(args, "operation_id", None)
                and not matching_rows and not unfinished):
            if args.action == "recover":
                if getattr(args, "backup_sha256", None) is not None or getattr(args, "restore_fingerprint", None) is not None:
                    raise HostFailure("marker-only recovery cannot import or finalize a restore")
            elif args.action == "static-main-recover":
                if (getattr(args, "rollback_committed", False)
                        or getattr(args, "accept_expired_rollback", False)
                        or getattr(args, "operator", None) is not None
                        or getattr(args, "reason", None) is not None):
                    raise HostFailure("marker-only recovery has no committed rollback evidence")
            else:
                raise HostFailure("marker-only recovery is supported only for recover actions")
            _assert_site_refresh_idle(config)
            _clear_site_publication_marker(config, args.operation_id)
            return {"operationId": args.operation_id, "phase": "recovered"}
        state_writers = ("cms-update", "static-publish", "recover", "restore", "finalize-recover",
                         "static-main", "static-main-recover", "cleanup-site")
        if args.action in state_writers:
            _assert_site_refresh_idle(config, allow_interrupted=(
                args.action == "recover" and args.operation_id in unfinished))
            committed_main = any(row.get("operationId") == getattr(args, "operation_id", None)
                                 and row.get("record") == "static-main-committed"
                                 and row.get("operationKind") == "static-main" for row in history)
            prepared_restore = any(row.get("operationId") == getattr(args, "operation_id", None)
                                   and row.get("record") == "restore-prepared" for row in history)
            has_paired_start = any(row.get("operationId") == getattr(args, "operation_id", None)
                                   and row.get("record") == "start"
                                   and row.get("operationKind") != "static-main" for row in history)
            has_static_main_start = any(row.get("operationId") == getattr(args, "operation_id", None)
                                        and row.get("record") == "static-main-start"
                                        and row.get("operationKind") == "static-main" for row in history)
            marker_continuation = (
                (args.action in ("cms-update", "static-publish", "recover", "restore") and has_paired_start)
                or (args.action in ("static-main", "static-main-recover") and has_static_main_start)
                or (args.action == "finalize-recover" and profile == "production-paired" and prepared_restore))
            _assert_site_publication_admission(
                config, profile, args.action, getattr(args, "operation_id", None),
                unfinished,
                allow_cleanup_pending_rollback=(args.action == "static-main-recover"
                    and getattr(args, "rollback_committed", False) is True and committed_main),
                allow_cleanup_pending_expiry=(args.action == "static-main-recover"
                    and accept_expired_rollback and profile == "staging194" and committed_main),
                allow_cleanup_pending_finalize=(args.action == "finalize-recover"
                    and profile == "production-paired" and prepared_restore
                    and isinstance(getattr(args, "restore_fingerprint", None), str)
                    and CONTENT_FINGERPRINT_RE.fullmatch(args.restore_fingerprint)),
                allow_marker_recreation=marker_continuation)
        if args.action == "cleanup-site":
            if _read_site_publication_marker(config) != cleanup_marker_snapshot:
                raise HostFailure("site-publication marker changed while housekeeping was acquiring locks; retry required")
            if preview_workspaces:
                if marker is not None and marker["phase"] == "active":
                    raise HostFailure("active publication prevents workspace preview")
                return {"status": "preview", **_cleanup_workspace_scope(config, state, preview=True)}
            result: dict[str, Any] = {}
            workspace_error = None
            try:
                _consume_site_cleanup_request(config)
                result = dict(_cleanup_site_releases(config, state, None))
                workspace, workspace_error = _workspace_step(config, state)
                result.update(workspace)
                result["removedCmsReleases"] = _cleanup_cms_releases(config, state)
            except (HostFailure, RehearsalRefusal, OSError, ValueError) as error:
                message = "; ".join(filter(None, (workspace_error, str(error))))
                _record_workspace_run(config, state, "timer", result, message)
                raise HostFailure(message) from error
            _record_workspace_run(config, state, "timer", result, workspace_error)
            if workspace_error is not None:
                raise HostFailure(workspace_error)
            return {"status": "succeeded", **result}
        rows = state._operation_rows(args.operation_id)
        if (args.action in ("recover", "restore", "static-publish", "finalize-recover")
                and rows and rows[-1].get("record") == "migration-pause-sealed"):
            state._append({"version": 1, "record": "migration-pause-invalidated",
                           "operationId": args.operation_id, "sourceSha": rows[-1]["sourceSha"]})
            rows = state._operation_rows(args.operation_id)
        static_main_owned = any(row.get("operationKind") == "static-main" for row in rows)
        if static_main_owned and args.action in ("cms-update", "static-publish", "recover", "restore", "finalize-recover"):
            raise HostFailure("static-main operations require static-main-recover; CMS recovery is forbidden")
        if args.action == "static-main":
            try:
                provenance = json.loads(base64.b64decode(args.provenance_b64, validate=True))
            except (ValueError, TypeError) as error:
                raise HostFailure("static-main source provenance is not valid base64 JSON") from error
            _validate_static_main_admission(config, args.source_sha, provenance)
            if args.browser_digest:
                result = _static_main_commit(config, state, args.operation_id, args.source_sha,
                                             provenance, args.browser_digest)
                if result.get("phase") == "committed":
                    result.update(_cleanup_after_commit(config, state, args.operation_id))
                return result
            if rows:
                result = _static_main_prepare(config, state, args.operation_id, args.source_sha, provenance,
                                              args.reuse_capture_operation_id)
                if result.get("phase") == "committed":
                    result.update(_cleanup_after_commit(config, state, args.operation_id))
                return result
            if not SHA256_RE.fullmatch(args.archive_sha256 or ""):
                raise HostFailure("static-main source archive SHA-256 is required before preparation")
            archive_bytes = sys.stdin.buffer.read()
            if not archive_bytes:
                raise HostFailure("static-main source archive is required before preparation")
            if hashlib.sha256(archive_bytes).hexdigest() != args.archive_sha256:
                raise HostFailure("static-main source archive SHA-256 does not match")
            _write_site_publication_marker(config, args.operation_id)
            source_root = _extract_source_archive(config, args.source_sha, args.operation_id, archive_bytes,
                                                  args.archive_sha256, provenance, "refs/heads/main")
            del archive_bytes
            return _static_main_prepare(config, state, args.operation_id, args.source_sha, provenance,
                                        args.reuse_capture_operation_id)
        if args.action == "export-static-main":
            return {"_bytes": _static_main_export(config, state, args.operation_id, args.source_sha)}
        if args.action == "static-main-recover":
            if accept_expired_rollback:
                if getattr(args, "operator", None) is None or getattr(args, "reason", None) is None:
                    raise HostFailure("expired rollback acceptance requires --operator and --reason")
                result = _static_main_recover(config, state, args.operation_id,
                    accept_expired_rollback=True, operator_name=args.operator, reason=args.reason)
                if marker is None:
                    return {**result, "idempotent": True}
                cleanup = _cleanup_after_commit(config, state, args.operation_id)
                if cleanup.get("cleanupPending"):
                    return {**result, **cleanup, "phase": "rollback-target-expired-cleanup-pending"}
                _clear_site_publication_marker(config, args.operation_id)
                return {**result, "cleanup": cleanup}
            if args.rollback_committed:
                if not args.operator or not args.reason:
                    raise HostFailure("committed static rollback requires --operator and --reason")
                def prepare_rollback_marker() -> None:
                    marker_now = _read_site_publication_marker(config)
                    if marker_now is None:
                        _write_site_publication_marker(config, args.operation_id)
                    elif (marker_now.get("profile") != profile
                          or marker_now.get("operationId") != args.operation_id):
                        raise HostFailure("another site publication owns the shared marker")
                result = _static_main_recover(config, state, args.operation_id, rollback_committed=True,
                                              operator_name=args.operator, reason=args.reason,
                                              before_rollback_intent=prepare_rollback_marker)
                if result.get("phase") == "rolled-back":
                    _clear_site_publication_marker(config, args.operation_id)
                return result
            if args.operator is not None or args.reason is not None:
                raise HostFailure("--operator and --reason require --rollback-committed")
            result = _static_main_recover(config, state, args.operation_id)
            if result.get("phase") == "recovered":
                _clear_site_publication_marker(config, args.operation_id)
            elif result.get("phase") in ("committed", "rollback-target-expired"):
                cleanup = _cleanup_after_commit(config, state, args.operation_id)
                if cleanup.get("cleanupPending"):
                    result.update(cleanup)
                    if result.get("phase") == "rollback-target-expired":
                        result["phase"] = "rollback-target-expired-cleanup-pending"
                else:
                    if result.get("phase") == "rollback-target-expired":
                        _clear_site_publication_marker(config, args.operation_id)
                        result["cleanup"] = cleanup
                    else:
                        result.update(cleanup)
            return result
        if args.action == "export-migration-pause":
            if profile not in ("staging194", "production-paired"):
                raise HostFailure("migration pause export is restricted to paired profiles")
            seal = _latest_migration_pause(rows)
            if seal.get("sourceSha") != args.source_sha or state.phase(args.operation_id).get("phase") != "fenced":
                raise HostFailure("migration pause does not match the fenced operation")
            operation_root = _cms_artifact_path(_candidate_root(config, args.source_sha, args.operation_id), args.operation_id).parent
            with _migration_export_lock(operation_root) as verify_lock:
                captured = _capture_migration_pause(operation_root, args.operation_id, args.source_sha, include_bytes=True, cms_uid=pwd.getpwnam(config["cmsUser"]).pw_uid, config=config)
                if captured["files"] != seal["files"]:
                    raise HostFailure("migration pause differs from its durable seal")
                result_path = state.root / f"migration-pause-{seal['attempt']}.json"
                result_info = result_path.lstat()
                if (not stat.S_ISREG(result_info.st_mode) or result_info.st_uid != 0 or result_info.st_nlink != 1
                        or stat.S_IMODE(result_info.st_mode) != 0o600):
                    raise HostFailure("sealed migration result is unsafe")
                result_fd = os.open(result_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                try:
                    opened = os.fstat(result_fd)
                    if (opened.st_dev, opened.st_ino) != (result_info.st_dev, result_info.st_ino):
                        raise HostFailure("sealed migration result changed during open")
                    with os.fdopen(result_fd, "rb", closefd=False) as source:
                        result_data = source.read()
                    if hashlib.sha256(result_data).hexdigest() != seal["resultSha256"]:
                        raise HostFailure("sealed migration result changed")
                finally:
                    os.close(result_fd)
                output = io.BytesIO()
                with tarfile.open(fileobj=output, mode="w") as archive:
                    manifest = json.dumps({"operationId": args.operation_id, "sourceSha": args.source_sha,
                        "attempt": seal["attempt"], "resultSha256": seal["resultSha256"],
                        "files": seal["files"]}, sort_keys=True).encode()
                    for name, raw in [("manifest.json", manifest), ("result.json", result_data), *sorted(captured["bytes"].items())]:
                        info = tarfile.TarInfo(name)
                        info.mode, info.size = 0o600, len(raw)
                        archive.addfile(info, io.BytesIO(raw))
                verify_lock()
                return {"_bytes": output.getvalue()}
        if args.action == "export-backup":
            start = next((row for row in state._operation_rows(args.operation_id) if row.get("record") == "start"), None)
            if start and start.get("backupPolicy") == "staging-local-v1":
                raise HostFailure("staging local backup policy prohibits off-host backup export")
            manifest = _backup_manifest(config, args.operation_id)
            return {"_stream": str(Path(config["backupRoot"]) / args.operation_id / "backup.tar"),
                    "sha256": manifest["archiveSha256"]}
        if args.action == "export-static":
            return {"_bytes": _export_static(config, state, args.operation_id, args.source_sha)}
        if args.action in ("recover", "restore"):
            backup_sha = getattr(args, "backup_sha256", None)
            start = next((row for row in state._operation_rows(args.operation_id) if row.get("record") == "start"), None)
            if backup_sha and start and start.get("backupPolicy") == "staging-local-v1":
                raise HostFailure("staging local backup policy refuses off-host recovery import")
            if profile == "production-paired" and args.action == "recover" and backup_sha:
                raise HostFailure("production-paired backup recovery must use the local provenance operator")
            if backup_sha:
                payload = sys.stdin.buffer.read()
                _import_offhost_backup(config, args.operation_id, payload, backup_sha)
                del payload
            if profile == "production-paired" and args.action == "restore":
                result = _recover(config, state, args.operation_id, stage_only=True,
                                  expected_fingerprint=args.restore_fingerprint)
            else:
                result = _recover(config, state, args.operation_id)
            return _finish_recovery_terminal(config, state, args.operation_id, result)
        if args.action == "finalize-recover":
            result = _recover(config, state, args.operation_id,
                              finalize_restore_fingerprint=args.restore_fingerprint)
            return _finish_recovery_terminal(config, state, args.operation_id, result)
        if args.action == "cms-update":
            return _cms_update(config, state, args)
        if args.action == "static-publish":
            result = _static_publish(config, state, args)
            if result.get("phase") == "committed":
                result.update(_cleanup_after_commit(config, state, args.operation_id))
            return result
        if args.action == "status":
            if profile == "production-paired":
                try:
                    phase = state.phase(args.operation_id)
                except RehearsalRefusal:
                    if state._read_marker() is not None or state._operation_rows(args.operation_id):
                        raise
                    return {"operationId": args.operation_id, "phase": "idle", "oldPair": _old_pair(config)}
                start = next((row for row in state._operation_rows(args.operation_id) if row.get("record") == "start"), None)
                if start and isinstance(start.get("oldPair"), dict):
                    phase["oldPair"] = start["oldPair"]
            elif profile == "staging194":
                phase = _status_or_idle_if_fresh(state, args.operation_id, config)
                start = next((row for row in state._operation_rows(args.operation_id) if row.get("record") == "start"), None)
                if start and "backupPolicy" in start:
                    phase["backupPolicy"] = start["backupPolicy"]
                if start and "hostHelperRuntimeIdentity" in start:
                    phase["hostHelperRuntimeIdentity"] = start["hostHelperRuntimeIdentity"]
            else:
                phase = state.phase(args.operation_id)
            return phase
    raise HostFailure("unsupported bounded host action")


def main(argv: Optional[list[str]] = None, *, publication_lock_fd: Optional[int] = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", choices=("staging194", "initial-prod", "production-static", "production-paired"), default="staging194")
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("validate-config")
    cleanup = sub.add_parser("cleanup-site")
    cleanup.add_argument("--preview-workspaces", action="store_true")
    for name in ("cms-update", "static-publish", "static-main"):
        command = sub.add_parser(name)
        command.add_argument("--operation-id", required=True)
        command.add_argument("--source-sha", required=True)
        if name in ("cms-update", "static-main"):
            command.add_argument("--archive-sha256")
            command.add_argument("--provenance-b64", required=True)
            if name == "cms-update":
                command.add_argument("--offhost-sha256")
                command.add_argument("--staging-local-backup", action="store_true")
                command.add_argument("--staging-local-continue", action="store_true")
                command.add_argument("--migration-review-sha256")
                command.add_argument("--expected-host-helper-identity")
            else:
                command.add_argument("--browser-digest")
            if name == "static-main":
                command.add_argument("--reuse-capture-operation-id")
                command.add_argument("--expected-installed-cms-sha")
        else:
            command.add_argument("--browser-digest")
    for name in ("export-backup", "export-static", "export-static-main", "export-migration-pause", "recover", "restore",
                 "finalize-recover", "static-main-recover", "status"):
        command = sub.add_parser(name)
        command.add_argument("--operation-id", required=True)
        if name in ("export-static", "export-static-main", "export-migration-pause"):
            command.add_argument("--source-sha", required=True)
        if name in ("recover", "restore"):
            command.add_argument("--backup-sha256")
        if name == "restore":
            command.add_argument("--restore-fingerprint", required=True)
        if name == "finalize-recover":
            command.add_argument("--restore-fingerprint", required=True)
        if name == "static-main-recover":
            command.add_argument("--rollback-committed", action="store_true")
            command.add_argument("--accept-expired-rollback", action="store_true")
            command.add_argument("--operator")
            command.add_argument("--reason")
        if name == "status":
            command.add_argument("--space-preflight", action="store_true")
            command.add_argument("--space-preflight-for", choices=("cms-update", "static-main"))
    args = parser.parse_args(argv)
    args._publication_lock_fd = publication_lock_fd
    try:
        if args.action == "validate-config":
            if os.geteuid() != 0:
                raise HostFailure("host config validation must run through the installed root-owned entrypoint")
            config_path = (INITIAL_PROD_CONFIG_PATH if args.profile == "initial-prod" else
                           PRODUCTION_STATIC_CONFIG_PATH if args.profile == "production-static" else
                           PRODUCTION_PAIRED_CONFIG_PATH if args.profile == "production-paired" else CONFIG_PATH)
            config = _root_config(config_path, expected_profile=args.profile)
            if args.profile == "staging194":
                tempfile.tempdir = str(_validate_staging194_temporary_root(config))
            for key in ("stateDir", "releaseRoot", "staticReleaseRoot", "backupRoot"):
                path = Path(config[key])
                if not path.is_dir() or path.is_symlink():
                    raise HostFailure(f"configured directory is unavailable or unsafe: {key}")
            database_path = Path(config["cmsDatabase"])
            database_info = database_path.lstat()
            if not stat.S_ISREG(database_info.st_mode):
                raise HostFailure("configured SQLite database is not a regular file")
            database = database_path.resolve(strict=True)
            for item in config["mediaRoots"]:
                path = Path(item["path"])
                if path.is_symlink() or not path.is_dir():
                    raise HostFailure("configured external media directory is unavailable")
            _current_target(Path(config["currentCms"]))
            _current_target(Path(config["currentStatic"]))
            if args.profile in ("staging194", "production-static", "production-paired"):
                _database_process_proof(_service_pid(config["cmsUnit"]), database)
            print(json.dumps({"configuration": str(config_path), "profile": args.profile, "valid": True}, sort_keys=True))
            return 0
        result = dispatch(args)
        if "_bytes" in result:
            sys.stdout.buffer.write(result["_bytes"])
            return 0
        if "_stream" in result:
            with open(result["_stream"], "rb") as source:
                shutil.copyfileobj(source, sys.stdout.buffer)
            return 0
        print(json.dumps(result, sort_keys=True))
        return 0
    except (HostFailure, RehearsalRefusal, OSError) as error:
        print(f"ikpk-rehearsal: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
