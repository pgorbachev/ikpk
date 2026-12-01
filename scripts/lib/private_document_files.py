"""Copy and verify private PDF files bound to a SQLite snapshot."""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import stat
import tempfile
from contextlib import closing
from pathlib import Path

KEY = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
DIGEST = re.compile(r"[a-f0-9]{64}")
MAX_BYTES = 10 * 1024 * 1024
BACKUP_DIRECTORY = "private-pdfs"
LIVE_DIRECTORY = "private-documents"


def private_pdf_versions(database: Path, *, active_only: bool = False) -> list[dict]:
    try:
        with closing(sqlite3.connect(database.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as db:
            if not db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='site_document_versions'").fetchone():
                return []
            query = "SELECT storage_key, sha_256, file_size FROM site_document_versions"
            if active_only:
                query += " WHERE id IN (SELECT site_document_version_id FROM site_documents_active_version_lnk)"
            rows = db.execute(query + " ORDER BY storage_key").fetchall()
    except sqlite3.Error as error:
        raise ValueError("private PDF version metadata is unreadable") from error
    keys = set()
    entries = []
    for key, digest, size in rows:
        if (not isinstance(key, str) or not KEY.fullmatch(key) or key in keys
                or not isinstance(digest, str) or not DIGEST.fullmatch(digest)
                or type(size) is not int or not 5 <= size <= MAX_BYTES):
            raise ValueError("private PDF version metadata is invalid or duplicated")
        keys.add(key)
        entries.append({"storageKey": key, "sha256": digest, "size": size})
    return entries


def private_directory(path: Path, expected_uid: int | None = None):
    info = path.lstat()
    if (path.resolve(strict=True) != path or not stat.S_ISDIR(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o700
            or (expected_uid is not None and info.st_uid != expected_uid)):
        raise ValueError("private PDF directory has unsafe identity or permissions")


def _verified_bytes(path: Path, entry: dict, expected_uid: int | None = None) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600
                or (expected_uid is not None and info.st_uid != expected_uid)):
            raise ValueError("private PDF file has unsafe identity or permissions")
        if info.st_size != entry["size"]:
            raise ValueError("private PDF file size differs from the SQLite record")
        contents = source.read(entry["size"] + 1)
    if (len(contents) != entry["size"] or not contents.startswith(b"%PDF-")
            or hashlib.sha256(contents).hexdigest() != entry["sha256"]):
        raise ValueError("private PDF signature or digest differs from the SQLite record")
    return contents


def _sync_directory(path: Path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_private_pdfs(database: Path, vault: Path, destination: Path, *,
                      expected_uid: int, active_only: bool = False) -> list[dict]:
    entries = private_pdf_versions(database, active_only=active_only)
    if not entries:
        return []
    private_directory(vault, expected_uid)
    target = destination / BACKUP_DIRECTORY
    target.mkdir(mode=0o700)
    target.chmod(0o700)
    for entry in entries:
        contents = _verified_bytes(vault / entry["storageKey"], entry, expected_uid)
        fd = os.open(target / entry["storageKey"], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as out:
            out.write(contents)
            out.flush()
            os.fsync(out.fileno())
    _sync_directory(target)
    return entries


def verify_private_pdf_backup(directory: Path, declared: object) -> list[dict]:
    entries = private_pdf_versions(directory / "database.sqlite")
    if declared != entries:
        raise ValueError("private PDF backup inventory differs from the SQLite versions")
    source = directory / BACKUP_DIRECTORY
    if not entries and not os.path.lexists(source):
        return []
    private_directory(source)
    if {member.name for member in source.iterdir()} != {entry["storageKey"] for entry in entries}:
        raise ValueError("private PDF backup input has missing or unrelated files")
    for entry in entries:
        _verified_bytes(source / entry["storageKey"], entry)
    return entries


def restore_private_pdfs(directory: Path, declared: object, vault: Path, uid: int, gid: int):
    entries = verify_private_pdf_backup(directory, declared)
    if not entries:
        return
    private_directory(vault, uid)
    missing = []
    for entry in entries:
        target = vault / entry["storageKey"]
        if os.path.lexists(target):
            _verified_bytes(target, entry, uid)
        else:
            missing.append(entry)
    for entry in missing:
        contents = _verified_bytes(directory / BACKUP_DIRECTORY / entry["storageKey"], entry)
        with tempfile.NamedTemporaryFile(dir=vault, prefix=".restoring-", delete=False) as temporary:
            path = Path(temporary.name)
            try:
                if os.geteuid() == 0:
                    os.fchown(temporary.fileno(), uid, gid)
                temporary.write(contents)
                temporary.flush()
                os.fsync(temporary.fileno())
                os.replace(path, vault / entry["storageKey"])
            finally:
                path.unlink(missing_ok=True)
    if missing:
        _sync_directory(vault)
