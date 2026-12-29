"""One SSH session owns the host lock and the complete publication transaction.

Stdin: a JSON header line, followed (for stage) by exact-length raw file bodies.
Stdout: JSON replies only. No retained release code is imported or executed.
"""
import base64
from contextlib import contextmanager
import fcntl
import fnmatch
import hashlib
import json
import os
import re
import resource
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.request
import uuid

MAX_RETAINED_FILES = 100000
MAX_RETAINED_BYTES = 16 * 1024 ** 3
RETAINED_CHUNK_BYTES = 1024 ** 2
MAX_MANIFEST_BYTES = 8 * 1024 ** 2 - 128
MAX_NGINX_BYTES = 2 * 1024 ** 2
MAX_REDIRECT_BYTES = 1024 ** 2
MAX_READINESS_BYTES = 64 * 1024
MAX_MANAGED_PDF_STATE_BYTES = 4 * 1024 * 1024
PROBE_TIMEOUT = 10
HOST_PUBLICATION_MARKER = "/var/lib/ikpk-rehearsal/site-publication/host-publication.json"


class Refusal(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refusal(message)


def validate_publication_lock(path, fd):
    """Accept only the pre-provisioned CMS lock inode, never create or repair it."""
    try:
        opened = os.fstat(fd)
        named = os.lstat(path)
    except OSError as error:
        raise Refusal("shared CMS publication lock changed or is unavailable") from error
    require(stat.S_ISREG(opened.st_mode) and opened.st_uid == os.geteuid()
            and stat.S_IMODE(opened.st_mode) == 0o600 and opened.st_nlink == 1,
            "shared CMS publication lock must be a CMS-owned 0600 regular single-link file")
    require(stat.S_ISREG(named.st_mode) and named.st_uid == os.geteuid()
            and stat.S_IMODE(named.st_mode) == 0o600 and named.st_nlink == 1
            and (opened.st_dev, opened.st_ino) == (named.st_dev, named.st_ino),
            "shared CMS publication lock path no longer names its validated inode")


def site_refresh_state_path(root, destination):
    if os.path.realpath(root) == "/var/www/ikpk":
        if destination == "prod":
            return "/var/www/ikpk/shared/site-refresh/state.json"
        if destination == "stand":
            return "/var/lib/ikpk-cms-prototype193/staging/site-refresh194/state/state.json"
        raise Refusal("unknown IKPK publication profile")
    return os.path.join(root, "shared", "site-refresh", "state.json")


def reply(value=None, error=None, active_operation=None):
    payload = {"ok": error is None}
    payload["value" if error is None else "error"] = value if error is None else error
    if active_operation is not None:
        payload["activeOperation"] = active_operation
    print(json.dumps(payload, ensure_ascii=True), flush=True)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    temporary = path + "." + uuid.uuid4().hex
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        sync_dir(os.path.dirname(path))
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def read_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as source:
        return json.load(source)


def regular_directory(path):
    require(stat.S_ISDIR(os.lstat(path).st_mode), "symlink or invalid release directory")


def remove_release(parent_fd, name):
    # Anchor every traversal to a descriptor and never follow retained-tree links.
    directory_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        with os.scandir(directory_fd) as entries:
            for entry in entries:
                info = os.stat(entry.name, dir_fd=directory_fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    remove_release(directory_fd, entry.name)
                else:
                    require(stat.S_ISREG(info.st_mode), "symlink or invalid member during retention pruning")
                    os.unlink(entry.name, dir_fd=directory_fd)
    finally:
        os.close(directory_fd)
    os.rmdir(name, dir_fd=parent_fd)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, url):
        return None


def limit_nginx_output():
    # The dump goes to an anonymous file: neither memory nor disk grows without bound.
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_NGINX_BYTES + 1, MAX_NGINX_BYTES + 1))


def valid_id(value):
    # Host static-main release directories are exactly <full source SHA>-<operation ID>.
    # Keep bare IDs capped at 128 characters; only this derived host identity may be longer.
    host_release_id = (isinstance(value, str) and re.fullmatch(
        r"[a-f0-9]{40}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value))
    require(isinstance(value, str) and (host_release_id or re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value)), "invalid release ID")
    return value


def valid_digest(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value), "invalid tree digest")
    return value


def canonical_pdf_route(value):
    require(isinstance(value, str) and value.startswith("/") and not value.startswith("//"),
            "managed PDF route must be an absolute local path")
    require("?" not in value and "#" not in value and "\\" not in value and "%" not in value,
            "managed PDF route contains query, fragment, escape, or traversal syntax")
    parts = value[1:].split("/")
    require(parts and all(part not in ("", ".", "..") for part in parts),
            "managed PDF route is not canonical")
    require(unicodedata.normalize("NFC", value) == value
            and all(all(char in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-"
                         or unicodedata.category(char)[0] in ("L", "N") for char in part)
                    for part in parts),
            "managed PDF route contains unsupported path characters")
    require(parts[-1].lower().endswith(".pdf"), "managed PDF route must name a PDF")
    return value[1:]


def managed_pdf_manifest(release, *, allow_payment_disabled_offer=False):
    path = os.path.join(release, ".ikpk-managed-pdfs.json")
    if not os.path.lexists(path):
        return None
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 1024 * 1024,
                "managed PDF manifest is not a bounded regular file")
        raw = source.read(1024 * 1024 + 1)
    require(len(raw) <= 1024 * 1024, "managed PDF manifest exceeds limit")
    try:
        manifest = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_json_object)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise Refusal("invalid managed PDF manifest JSON") from error
    require(isinstance(manifest, dict) and set(manifest) == {"version", "active", "offerUrl"}
            and type(manifest["version"]) is int and manifest["version"] == 1
            and isinstance(manifest["active"], list) and manifest["active"],
            "invalid managed PDF manifest shape")
    routes = set()
    for item in manifest["active"]:
        require(isinstance(item, dict) and set(item) == {"url", "sha256", "aliases"}
                and isinstance(item["aliases"], list), "invalid managed PDF entry")
        url = item["url"]
        relative = canonical_pdf_route(url)
        require(relative not in routes, "duplicate managed PDF URL")
        routes.add(relative)
        valid_digest(item["sha256"])
        for alias in item["aliases"]:
            alias_relative = canonical_pdf_route(alias)
            require(alias_relative not in routes, "duplicate managed PDF alias")
            routes.add(alias_relative)
    if manifest["offerUrl"] is None and allow_payment_disabled_offer:
        pass
    else:
        require(isinstance(manifest["offerUrl"], str) and manifest["offerUrl"] in
                {item["url"] for item in manifest["active"]},
                "signed offer URL is not an active managed PDF")
    for item in manifest["active"]:
        relative = canonical_pdf_route(item["url"])
        file_path = member_path(release, relative)
        try:
            file_fd = os.open(file_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError as error:
            raise Refusal("managed PDF route file is missing or unreadable") from error
        with os.fdopen(file_fd, "rb") as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode), "managed PDF route is not a regular file")
            digest = hashlib.sha256()
            prefix = source.read(5)
            require(prefix == b"%PDF-", "managed PDF file is missing the PDF signature")
            digest.update(prefix)
            while True:
                block = source.read(1024 * 1024)
                if not block:
                    break
                digest.update(block)
        require(digest.hexdigest() == item["sha256"], "managed PDF file digest mismatch")
    return manifest


def unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate key in managed PDF manifest JSON")
        result[key] = value
    return result


def member_path(root, name):
    require(isinstance(name, str) and name and not name.startswith("/") and "\\" not in name and "\0" not in name,
            "invalid relative release path")
    parts = name.split("/")
    require(all(part not in ("", ".", "..") for part in parts), "release path escapes tree")
    return os.path.join(root, *parts)


def tree_digest(root):
    regular_directory(root)
    files = []

    def walk(directory):
        with os.scandir(directory) as entries:
            for entry in entries:
                require(not entry.is_symlink(), "symlink in retained tree")
                if entry.is_dir(follow_symlinks=False):
                    walk(entry.path)
                else:
                    require(entry.is_file(follow_symlinks=False), "invalid retained tree member")
                    files.append(os.path.relpath(entry.path, root))
    walk(root)
    require(files, "empty release tree")
    digest = hashlib.sha256()
    # JS Array.sort uses UTF-16 code units, including for non-BMP filenames.
    for name in sorted(files, key=lambda item: item.encode("utf-16-be")):
        fd = os.open(member_path(root, name), os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as source:
            size = os.fstat(source.fileno()).st_size
            encoded = name.encode("utf-8")
            digest.update(str(len(encoded)).encode() + b":" + encoded + str(size).encode() + b":")
            while True:
                block = source.read(1024 * 1024)
                if not block:
                    break
                digest.update(block)
    return digest.hexdigest()


PAYMENT_FILES = {"manifest.json": 65536, "offer.pdf": 7500000, "privacy.txt": 7500000, "pages.sha256": 64}


def read_payment_file(path, limit, owner=None):
    require(os.path.realpath(path) == path, "noncanonical payment terms path")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit,
                "invalid payment terms file")
        if owner:
            require((info.st_uid, info.st_gid) == owner and stat.S_IMODE(info.st_mode) == 0o640,
                    "unsafe payment terms file permissions")
        data = source.read(limit + 1)
        require(len(data) == info.st_size, "payment terms file changed")
        return data


def retain_payment_terms(private, tree, release_id, files=None):
    """Stage private evidence or verify an existing copy when preparing and switching."""
    try:
        page = os.path.join(tree, "oplata", "index.html")
        html = read_payment_file(page, 20 * 1024 * 1024) if os.path.lexists(page) else b""
        marker = b'data-terms-revision='
        folder = os.path.join(private, valid_id(release_id))
        if marker not in html:
            require(not files and not os.path.lexists(folder)
                    and not re.search(rb'data-payment-role="(?:prod|stand)"', html), "missing payment terms marker")
            return None
        match = re.search(rb'data-terms-revision="([0-9a-f]{64})"', html)
        require(match and html.count(marker) == 1, "invalid payment terms revision")
        revision = match[1].decode()
        parent = os.lstat(private)
        require(os.path.realpath(private) == private and stat.S_ISDIR(parent.st_mode)
                and parent.st_uid == os.geteuid() and not parent.st_mode & 0o027,
                "unsafe payment terms root")
        existing = os.path.lexists(folder)
        if existing:
            info = os.lstat(folder)
            owner = (parent.st_uid, parent.st_gid)
            require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o750
                    and (info.st_uid, info.st_gid) == owner, "unsafe payment terms directory")
            retained = {name: read_payment_file(os.path.join(folder, name), limit, owner)
                        for name, limit in PAYMENT_FILES.items()}
            require(files is None or files == retained, "retained payment terms mismatch")
            files = retained
        require(files and files.keys() == PAYMENT_FILES.keys()
                and all(0 < len(files[name]) <= limit for name, limit in PAYMENT_FILES.items()),
                "missing or invalid payment terms upload")
        manifest = json.loads(files["manifest.json"], object_pairs_hook=unique_json_object)
        fields = ("offerText", "consentText", "offerLabel", "privacyLabel", "offerUrl", "privacyUrl")
        require(isinstance(manifest, dict) and isinstance(manifest.get("mailEnabled"), bool)
                and all(isinstance(manifest.get(key), str) and manifest[key].strip() for key in fields)
                and manifest["privacyUrl"] == "/politika-konfidencialnosti"
                and json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode() == files["manifest.json"]
                and len(files["offer.pdf"]) + len(files["privacy.txt"]) <= 7500000
                and hashlib.sha256(files["manifest.json"]).hexdigest() == revision
                and hashlib.sha256(files["offer.pdf"]).hexdigest() == manifest.get("offerSha256")
                and hashlib.sha256(files["privacy.txt"]).hexdigest() == manifest.get("privacySha256")
                and files["offer.pdf"].startswith(b"%PDF-") and files["privacy.txt"].strip(),
                "payment terms digest or content mismatch")
        policy = read_payment_file(os.path.join(tree, "politika-konfidencialnosti", "index.html"), 20 * 1024 * 1024)
        hashes = hashlib.sha256(html).hexdigest() + hashlib.sha256(policy).hexdigest()
        require(hashlib.sha256(hashes.encode()).hexdigest().encode() == files["pages.sha256"],
                "payment terms HTML mismatch")
        url = manifest.get("offerUrl")
        require(isinstance(url, str) and re.fullmatch(
                r"/documents/(?:site/[a-f0-9]{64}|publichnaya-oferta-s-pechatyu)\.pdf", url)
                and read_payment_file(os.path.join(tree, url[1:]), PAYMENT_FILES["offer.pdf"]) == files["offer.pdf"],
                "payment terms differ from public offer")
        if not existing:
            with tempfile.TemporaryDirectory(dir=private, prefix=".terms-") as staging:
                candidate = os.path.join(staging, "bundle")
                os.mkdir(candidate, 0o700)
                for name, data in files.items():
                    with open(os.path.join(candidate, name), "xb") as output:
                        output.write(data)
                        output.flush()
                        os.fchown(output.fileno(), -1, parent.st_gid)
                        os.fchmod(output.fileno(), 0o640)
                        os.fsync(output.fileno())
                os.chown(candidate, -1, parent.st_gid)
                os.chmod(candidate, 0o750)
                sync_dir(candidate)
                os.rename(candidate, folder)
                sync_dir(private)
        return revision
    except (OSError, ValueError) as error:
        raise Refusal("missing or unreadable payment terms") from error


@contextmanager
def payment_switch(private):
    """Wait for POST admissions using the old release before replacing current."""
    if not os.path.lexists(private):
        yield
        return
    descriptor = os.open(private, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


class PublicationSession:
    def __init__(self, root, destination, *, allow_payment_disabled_offer=False, managed_upload_locations=False):
        require(os.path.isabs(root) and root != "/", "invalid destination root")
        regular_directory(root)
        self.root = os.path.realpath(root)
        self.destination = destination
        self.allow_payment_disabled_offer = allow_payment_disabled_offer
        self.managed_upload_locations = managed_upload_locations
        self.releases = os.path.join(self.root, "releases")
        if os.path.lexists(self.releases):
            regular_directory(self.releases)
        self.pending = os.path.join(self.root, ".publication-pending.json")
        self.preparation = os.path.join(self.root, ".publication-preparation.json")
        self.current = os.path.join(self.root, "current")
        self.managed_pdf_state = os.path.join(self.root, ".managed-pdf-state.json")
        self.managed_pdf_seals = os.path.join(self.root, ".managed-pdf-sealed")
        self.private_terms = os.path.join(self.root, ".payment-terms")
        self.staged = {}
        self.prepared = None
        self.previous_current = None
        self.retained = {}
        self.active_operation = None

    def managed_pdf_manifest(self, release):
        return managed_pdf_manifest(release,
                                    allow_payment_disabled_offer=self.allow_payment_disabled_offer)
    def assert_site_refresh_idle(self):
        self.assert_host_publication_idle()
        state = site_refresh_state_path(self.root, self.destination)
        parent = os.path.dirname(state)
        require(os.path.isdir(parent) and not os.path.islink(parent),
                "CMS site-refresh state directory is unavailable")
        legacy_lock = state + ".lock"
        try:
            os.lstat(legacy_lock)
        except FileNotFoundError:
            pass
        else:
            raise Refusal("legacy CMS site-refresh lock exists; operator recovery is required")
        try:
            before = os.lstat(state)
        except FileNotFoundError:
            return
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1,
                "CMS site-refresh state is unsafe; publication refused")
        try:
            fd = os.open(state, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as source:
                opened = os.fstat(source.fileno())
                require((opened.st_dev, opened.st_ino) == (before.st_dev, before.st_ino)
                        and opened.st_nlink == 1 and opened.st_size <= 1024 * 1024,
                        "CMS site-refresh state changed or exceeds its size limit")
                record = json.loads(source.read(1024 * 1024 + 1))
        except (OSError, ValueError, UnicodeError) as error:
            raise Refusal("CMS site-refresh state is unreadable; publication refused") from error
        require(isinstance(record, dict) and record.get("status") in ("idle", "succeeded", "failed"),
                "CMS refresh, Restore, or interrupted operation is unresolved")
        worker_pid = record.get("workerPid")
        if worker_pid is not None:
            require(type(worker_pid) is int and 2 <= worker_pid <= 2147483647,
                    "CMS site-refresh worker identity is invalid")
            try:
                os.kill(worker_pid, 0)
            except ProcessLookupError:
                pass
            except (PermissionError, OSError) as error:
                raise Refusal("CMS site-refresh worker state is ambiguous") from error
            else:
                raise Refusal("CMS site-refresh worker is still active")
        elif record.get("phase"):
            try:
                with os.scandir("/proc") as entries:
                    for entry in entries:
                        if not entry.name.isdecimal():
                            continue
                        try:
                            command = open(os.path.join(entry.path, "cmdline"), "rb").read()
                        except OSError:
                            continue
                        if b"site-refresh-worker.js" in command or (b"executeRefresh()" in command and b"site-refresh" in command):
                            raise Refusal("legacy CMS site-refresh worker is still active")
            except OSError as error:
                raise Refusal("cannot inspect legacy CMS site-refresh workers") from error

    def assert_host_publication_idle(self):
        if os.path.realpath(self.root) != "/var/www/ikpk":
            return
        directory = os.path.dirname(HOST_PUBLICATION_MARKER)
        try:
            parent = os.lstat(directory)
        except OSError as error:
            raise Refusal("host publication marker directory is unavailable") from error
        require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == 0 and stat.S_IMODE(parent.st_mode) == 0o750,
                "host publication marker directory is unsafe")
        if parent.st_gid not in {os.getgid(), *os.getgroups()}:
            raise Refusal("host publication marker directory is not readable by this publisher")
        try:
            before = os.lstat(HOST_PUBLICATION_MARKER)
        except FileNotFoundError:
            return
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_uid == 0
                and before.st_gid == parent.st_gid and stat.S_IMODE(before.st_mode) == 0o640,
                "host publication marker is unsafe")
        try:
            fd = os.open(HOST_PUBLICATION_MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as source:
                opened = os.fstat(source.fileno())
                require((opened.st_dev, opened.st_ino) == (before.st_dev, before.st_ino)
                        and opened.st_nlink == 1 and opened.st_size <= 65536,
                        "host publication marker changed or exceeds its size limit")
                marker = json.loads(source.read(65537))
        except (OSError, ValueError, UnicodeError) as error:
            raise Refusal("host publication marker is unreadable") from error
        require(isinstance(marker, dict) and marker.get("version") == 1
                and isinstance(marker.get("operationId"), str)
                and isinstance(marker.get("profile"), str)
                and marker.get("phase") in ("active", "cleanup-pending"),
                "host publication marker is invalid")
        raise Refusal("host publication is unresolved; recover it before SSH publication")

    def shared_directory(self):
        return os.open(os.path.join(self.root, "shared"), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

    def read_redirects(self, directory_fd):
        fd = os.open("nginx-redirects.conf", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode), "redirect fragment is not a regular file")
            require(info.st_size <= MAX_REDIRECT_BYTES, "redirect fragment exceeds limit")
            data = source.read(MAX_REDIRECT_BYTES + 1)
            require(len(data) <= MAX_REDIRECT_BYTES, "redirect fragment exceeds limit")
            return data

    def inspect_serving(self):
        shared_fd = self.shared_directory()
        try:
            redirects = self.read_redirects(shared_fd)
        finally:
            os.close(shared_fd)
        with tempfile.TemporaryFile() as output:
            try:
                result = subprocess.run(["/usr/bin/sudo", "-n", "/usr/sbin/nginx", "-T"],
                                        stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
                                        shell=False, timeout=PROBE_TIMEOUT, preexec_fn=limit_nginx_output)
            except (OSError, subprocess.SubprocessError):
                raise Refusal("nginx inspection unavailable")
            require(result.returncode == 0, "nginx inspection failed")
            output.seek(0)
            nginx_dump = output.read(MAX_NGINX_BYTES + 1)
        require(nginx_dump and len(nginx_dump) <= MAX_NGINX_BYTES, "empty or oversized nginx inspection")
        return {"nginxDump": nginx_dump.decode("utf-8"), "redirects": redirects.decode("utf-8")}

    def verify_redirect_binding(self, dump):
        # nginx -T emits the loaded files. Parse directives with comments/quotes and
        # block scope: a matching basename or an include in another vhost is not proof.
        lexer = shlex.shlex(dump, posix=True, punctuation_chars="{};")
        lexer.whitespace_split = True
        stack = [{"header": [], "directives": []}]
        blocks = []
        directive = []
        for token in lexer:
            tokens = list(token) if token and all(char in "{};" for char in token) else [token]
            for part in tokens:
                if part == "{":
                    require(directive, "invalid nginx block")
                    block = {"header": directive, "directives": []}
                    stack.append(block)
                    blocks.append(block)
                    directive = []
                elif part == "}":
                    require(len(stack) > 1 and not directive, "invalid nginx block boundary")
                    stack.pop()
                elif part == ";":
                    require(directive, "invalid nginx directive")
                    stack[-1]["directives"].append(directive)
                    directive = []
                else:
                    directive.append(part)
        require(len(stack) == 1 and not directive, "incomplete nginx configuration")
        target_root = ["root", self.current]
        target_include = ["include", os.path.join(self.root, "shared", "nginx-redirects.conf")]
        servers = [block for block in blocks if block["header"] == ["server"]]
        matching = [block for block in servers if target_root in block["directives"]]
        require(matching, "nginx destination root/current binding missing")
        require(all(block["directives"].count(target_include) == 1 for block in matching),
                "nginx redirect include binding missing for destination")
        # Dumped snippets are separate top-level text, not expanded into callers.
        # Count every potential consumer, including wrapper and wildcard includes.
        files = re.findall(r"^# configuration file (.+):$", dump, re.MULTILINE)
        prefix = os.path.dirname(files[0]) if files else "/etc/nginx"
        fragment = target_include[1]
        aliases = {fragment, os.path.realpath(fragment)}
        aliases.update(path for path in files if os.path.realpath(path) == os.path.realpath(fragment))
        consumers = []
        for block in [stack[0], *blocks]:
            for item in block["directives"]:
                if len(item) != 2 or item[0] != "include":
                    continue
                pattern = os.path.normpath(item[1] if os.path.isabs(item[1]) else os.path.join(prefix, item[1]))
                if any(fnmatch.fnmatchcase(path, candidate) for path in aliases
                       for candidate in (pattern, os.path.realpath(pattern))):
                    consumers.append((block, item))
        require(len(consumers) == len(matching) and
                all(block in matching and item == target_include for block, item in consumers),
                "nginx redirect include shared or ambiguous across destinations")

    def nginx_command(self, reload=False):
        argv = (["/usr/bin/sudo", "-n", "/bin/systemctl", "reload", "nginx"] if reload else
                ["/usr/bin/sudo", "-n", "/usr/sbin/nginx", "-t"])
        label = "nginx reload" if reload else "nginx configuration validation"
        try:
            result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, shell=False, timeout=PROBE_TIMEOUT)
        except (OSError, subprocess.SubprocessError):
            raise Refusal(label + " unavailable")
        require(result.returncode == 0, label + " failed")

    def redirect_evidence(self, release):
        shared_fd = self.shared_directory()
        try:
            old = self.read_redirects(shared_fd)
        finally:
            os.close(shared_fd)
        deploy_fd = os.open(os.path.join(release, "deploy"), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            new = self.read_redirects(deploy_fd)
        finally:
            os.close(deploy_fd)
        observation = self.inspect_serving()
        self.verify_redirect_binding(observation["nginxDump"])
        require(observation["redirects"].encode("utf-8") == old, "redirect config changed during inspection")
        return {name: {"bytes": base64.b64encode(data).decode("ascii"),
                       "digest": hashlib.sha256(data).hexdigest()} for name, data in (("old", old), ("new", new))}

    def replace_redirects(self, preparation, desired):
        if preparation is None:
            return
        evidence = preparation.get("redirects")
        if evidence is None:
            return
        require(isinstance(evidence, dict) and set(evidence) == {"old", "new"}, "invalid redirect evidence")
        values = {}
        for name, item in evidence.items():
            require(isinstance(item, dict) and isinstance(item.get("bytes"), str)
                    and len(item["bytes"]) <= 4 * ((MAX_REDIRECT_BYTES + 2) // 3), "invalid redirect evidence")
            data = base64.b64decode(item["bytes"], validate=True)
            require(len(data) <= MAX_REDIRECT_BYTES and hashlib.sha256(data).hexdigest() == item.get("digest"),
                    "redirect evidence digest mismatch")
            values[name] = data
        directory_fd = self.shared_directory()
        temporary = ".redirects-" + uuid.uuid4().hex
        try:
            current = self.read_redirects(directory_fd)
            require(current in values.values(), "unexpected redirect configuration drift")
            if current == values[desired]:
                return
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=directory_fd)
            with os.fdopen(fd, "wb") as output:
                os.fchmod(output.fileno(), 0o644)
                output.write(values[desired])
                output.flush()
                os.fsync(output.fileno())
            require(self.read_redirects(directory_fd) == current, "redirect configuration changed before replacement")
            os.replace(temporary, "nginx-redirects.conf", src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
            os.fsync(directory_fd)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
            os.close(directory_fd)

    def payment_readiness(self):
        # Ignore proxy environment and refuse redirects: this is evidence from this VPS.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        request = urllib.request.Request("http://127.0.0.1:8787/readyz", method="GET")
        try:
            response = opener.open(request, timeout=PROBE_TIMEOUT)
        except urllib.error.HTTPError as error:
            response = error
        except (OSError, urllib.error.URLError):
            raise Refusal("payment readiness unavailable")
        with response:
            body = response.read(MAX_READINESS_BYTES + 1)
            require(len(body) <= MAX_READINESS_BYTES, "payment readiness exceeds limit")
            return {"status": response.status, "contentType": response.headers.get("Content-Type", ""),
                    "body": json.loads(body.decode("utf-8"))}

    def open_retained(self, release_id):
        valid_id(release_id)
        releases_fd = os.open(self.releases, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            try:
                info = os.stat(release_id, dir_fd=releases_fd, follow_symlinks=False)
            except FileNotFoundError:
                raise Refusal("retained release missing: target not retained")
            require(stat.S_ISDIR(info.st_mode), "symlink or invalid retained release directory")
            return os.open(release_id, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=releases_fd)
        finally:
            os.close(releases_fd)

    def read_retained(self, command):
        self.no_pending()
        release_id = valid_id(command.get("releaseId"))
        root_fd = self.open_retained(release_id)
        files = []
        total = 0
        manifest_bytes = 0

        def walk(directory_fd, prefix=""):
            nonlocal total, manifest_bytes
            with os.scandir(directory_fd) as entries:
                for entry in entries:
                    name = prefix + entry.name
                    member_path("", name)
                    require(len(name.split("/")) <= 128 and len(name.encode("utf-8")) <= 4096,
                            "retained path exceeds limit")
                    info = os.stat(entry.name, dir_fd=directory_fd, follow_symlinks=False)
                    require(not stat.S_ISLNK(info.st_mode), "symlink in retained tree")
                    if stat.S_ISDIR(info.st_mode):
                        child_fd = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory_fd)
                        try:
                            walk(child_fd, name + "/")
                        finally:
                            os.close(child_fd)
                    else:
                        require(stat.S_ISREG(info.st_mode), "retained tree member is not a regular file")
                        file = {"path": name, "size": info.st_size}
                        files.append(file)
                        total += info.st_size
                        manifest_bytes += len(json.dumps(file)) + 2
                        require(len(files) <= MAX_RETAINED_FILES and total <= MAX_RETAINED_BYTES
                                and manifest_bytes <= MAX_MANIFEST_BYTES, "retained tree exceeds transfer limit")
        try:
            walk(root_fd)
        finally:
            os.close(root_fd)
        require(files, "empty retained release tree")
        current = self.current_identity()
        current_id = None
        if current is not None:
            current_path = os.path.realpath(self.current)
            current_id = valid_id(os.path.basename(current_path))
            require(current_path == self.release(current_id), "invalid current release path")
            regular_directory(current_path)
        manifest = {"releaseId": release_id, "destinationId": self.destination,
                    "currentReleaseId": current_id, "files": files}
        require(len(json.dumps(manifest)) <= MAX_MANIFEST_BYTES, "retained manifest exceeds limit")
        self.retained[release_id] = {file["path"]: file["size"] for file in files}
        return manifest

    def read_retained_file(self, command):
        self.no_pending()
        release_id = valid_id(command.get("releaseId"))
        name = command.get("path")
        member_path("", name)
        require(release_id in self.retained and name in self.retained[release_id], "retained file not in manifest")
        size = self.retained[release_id][name]
        offset = command.get("offset")
        require(type(offset) is int and 0 <= offset <= size, "invalid retained file offset")
        directory_fd = self.open_retained(release_id)
        try:
            parts = name.split("/")
            for part in parts[:-1]:
                child_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory_fd)
                os.close(directory_fd)
                directory_fd = child_fd
            # NONBLOCK ensures a concurrently substituted FIFO cannot hang the lock.
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                require(stat.S_ISREG(info.st_mode), "retained tree member is not a regular file")
                require(info.st_size == size, "retained file changed during transfer")
                source.seek(offset)
                data = source.read(min(RETAINED_CHUNK_BYTES, size - offset))
                require(len(data) == min(RETAINED_CHUNK_BYTES, size - offset), "retained file changed during transfer")
            return {"data": base64.b64encode(data).decode("ascii"), "done": offset + len(data) == size}
        finally:
            os.close(directory_fd)

    def release(self, name):
        return os.path.join(self.releases, valid_id(name))

    # Staged-but-never-served candidates are recorded beside the release tree, not in it:
    # `releases/` holds release directories only, and the marker survives a cancelled or
    # abandoned upload so retention can tell a candidate from a release that was served.
    def candidates_dir(self):
        path = os.path.join(self.root, ".candidates")
        if not os.path.lexists(path):
            os.mkdir(path, 0o755)
            sync_dir(self.root)
        regular_directory(path)
        return path

    def mark_candidate(self, name):
        directory = self.candidates_dir()
        fd = os.open(os.path.join(directory, valid_id(name)), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        os.close(fd)
        sync_dir(directory)

    def mark_published(self, name):
        directory = os.path.join(self.root, ".candidates")
        marker = os.path.join(directory, valid_id(name))
        if os.path.lexists(marker):
            os.unlink(marker)
            sync_dir(directory)

    def candidate_ids(self):
        directory = os.path.join(self.root, ".candidates")
        if not os.path.lexists(directory):
            return set()
        regular_directory(directory)
        ids = set()
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.is_file(follow_symlinks=False):
                    ids.add(valid_id(entry.name))
        return ids

    def no_pending(self):
        require(not os.path.lexists(self.pending), "unfinished publication: pending operation must be recovered")

    def operation(self, operation, release_id=None):
        require(isinstance(operation, dict), "invalid publication operation")
        for field in ("publicationId", "destinationId", "commit", "snapshotId", "releaseId"):
            require(isinstance(operation.get(field), str) and operation[field].strip(), "missing publication " + field)
        require(operation["destinationId"] == self.destination, "publication destination mismatch")
        valid_id(operation["releaseId"])
        valid_digest(operation.get("treeDigest"))
        require(re.fullmatch(r"[a-f0-9]{40}", operation["commit"]), "invalid publication commit")
        require(release_id is None or operation["releaseId"] == release_id, "operation release mismatch")
        return operation

    def read_pending(self):
        require(os.path.lexists(self.pending), "missing pending operation")
        return self.operation(read_json(self.pending))

    def current_identity(self):
        if not os.path.lexists(self.current):
            return None
        info = os.lstat(self.current)
        require(stat.S_ISLNK(info.st_mode), "current release missing or invalid")
        return {"target": os.readlink(self.current), "device": info.st_dev,
                "inode": info.st_ino, "ctimeNs": info.st_ctime_ns}

    def release_id_for_target(self, target):
        require(isinstance(target, str), "invalid current release target")
        if target.startswith("releases/"):
            release_id = target[len("releases/"):]
            expected = "releases/" + release_id
        elif os.path.isabs(target):
            target_parent = os.path.realpath(os.path.dirname(target))
            if target_parent != self.releases:
                raise Refusal("current release target is not a direct retained release")
            release_id = os.path.basename(target)
            expected = target
        else:
            raise Refusal("current release target is not a direct retained release")
        valid_id(release_id)
        require(target == expected, "current release target is not canonical")
        return release_id

    def current_release_proof(self, identity=None):
        identity = self.current_identity() if identity is None else identity
        if identity is None:
            return None
        release_id = self.release_id_for_target(identity.get("target"))
        require(os.path.realpath(self.current) == self.release(release_id),
                "current release target resolves outside the retained directory")
        return {"releaseId": release_id, "identity": identity}

    def managed_pdf_state_value(self):
        if not os.path.lexists(self.managed_pdf_state):
            return None
        try:
            before = os.lstat(self.managed_pdf_state)
            require(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid()
                    and stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1
                    and before.st_size <= MAX_MANAGED_PDF_STATE_BYTES,
                    "managed PDF state file is unsafe")
            fd = os.open(self.managed_pdf_state, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as source:
                opened = os.fstat(source.fileno())
                require((opened.st_dev, opened.st_ino) == (before.st_dev, before.st_ino)
                        and opened.st_nlink == 1 and opened.st_size <= MAX_MANAGED_PDF_STATE_BYTES,
                        "managed PDF state changed or exceeds its limit")
                raw = source.read(MAX_MANAGED_PDF_STATE_BYTES + 1)
                require(len(raw) <= MAX_MANAGED_PDF_STATE_BYTES,
                        "managed PDF state exceeds its limit")
                value = json.loads(raw, object_pairs_hook=unique_json_object)
        except Refusal:
            raise
        except (OSError, ValueError, UnicodeError) as error:
            raise Refusal("managed PDF state is unreadable") from error
        require(isinstance(value, dict) and set(value) == {"version", "committed", "intent"}
                and type(value["version"]) is int and value["version"] == 1,
                "invalid managed PDF state")
        committed = value["committed"]
        require(isinstance(committed, dict)
                and set(committed) == {"generation", "digest", "active", "retired"}
                and type(committed["generation"]) is int and committed["generation"] >= 0
                and isinstance(committed["active"], list) and isinstance(committed["retired"], list),
                "invalid committed managed PDF state")
        if committed["digest"] is not None:
            valid_digest(committed["digest"])
        require((committed["generation"] == 0 and committed["digest"] is None
                 and not committed["active"] and not committed["retired"])
                or (committed["generation"] > 0 and committed["digest"] is not None),
                "inconsistent committed managed PDF state")
        self.validate_managed_pdf_entries(committed["active"])
        require(isinstance(committed["retired"], list)
                and all(isinstance(route, str) and canonical_pdf_route(route) for route in committed["retired"])
                and len(set(committed["retired"])) == len(committed["retired"]),
                "invalid retired managed PDF routes")
        intent = value["intent"]
        if intent is not None:
            require(isinstance(intent, dict)
                    and set(intent) == {"op", "old", "new", "nextActive", "nextRetired", "quarantine"}
                    and isinstance(intent["op"], dict) and isinstance(intent["new"], str)
                    and isinstance(intent["nextActive"], list) and isinstance(intent["nextRetired"], list),
                    "invalid managed PDF activation intent")
            self.operation(intent["op"])
            valid_id(intent["op"]["releaseId"])
            require(intent["new"] == intent["op"]["releaseId"],
                    "invalid managed PDF activation target")
            valid_id(intent["new"])
            require(isinstance(intent["quarantine"], str)
                    and re.fullmatch(r"\.managed-pdf-quarantine/[a-f0-9]{32}", intent["quarantine"]),
                    "invalid managed PDF quarantine path")
            old = intent["old"]
            if old is not None:
                require(isinstance(old, dict) and set(old) == {"releaseId", "identity"},
                        "invalid previous managed PDF proof")
                valid_id(old["releaseId"])
                identity = old["identity"]
                require(isinstance(identity, dict) and set(identity) == {"target", "device", "inode", "ctimeNs"}
                        and type(identity["device"]) is int and identity["device"] >= 0
                        and type(identity["inode"]) is int and identity["inode"] >= 0
                        and type(identity["ctimeNs"]) is int and identity["ctimeNs"] >= 0
                        and self.release_id_for_target(identity["target"]) == old["releaseId"],
                        "invalid previous release identity")
            self.validate_managed_pdf_entries(intent["nextActive"])
            require(isinstance(intent["nextRetired"], list)
                    and all(isinstance(route, str) and canonical_pdf_route(route) for route in intent["nextRetired"])
                    and len(set(intent["nextRetired"])) == len(intent["nextRetired"]),
                    "invalid next retired managed PDF routes")
        return value

    def validate_managed_pdf_entries(self, entries):
        require(isinstance(entries, list) and len(entries) <= 10000,
                "invalid managed PDF route entries")
        routes = set()
        for item in entries:
            require(isinstance(item, dict) and set(item) == {"url", "sha256", "aliases"}
                    and isinstance(item["aliases"], list), "invalid managed PDF route entry")
            canonical_pdf_route(item["url"])
            valid_digest(item["sha256"])
            for route in [item["url"], *item["aliases"]]:
                canonical_pdf_route(route)
                require(route not in routes, "duplicate managed PDF route in state")
                routes.add(route)

    def managed_pdf_route_set(self, entries):
        return {route for item in entries for route in [item["url"], *item["aliases"]]}

    def managed_pdf_route_digests(self, entries):
        return {route: item["sha256"] for item in entries for route in [item["url"], *item["aliases"]]}

    def ensure_managed_pdf_directory(self):
        if not os.path.lexists(self.managed_pdf_seals):
            os.mkdir(self.managed_pdf_seals, 0o700)
            os.chmod(self.managed_pdf_seals, 0o700)
            sync_dir(self.root)
        regular_directory(self.managed_pdf_seals)
        info = os.lstat(self.managed_pdf_seals)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
                "managed PDF sealed-release directory is unsafe")

    def copy_sealed_tree(self, source, target, expected):
        require(not os.path.lexists(target), "managed PDF seal path already exists")
        temporary = target + ".tmp-" + uuid.uuid4().hex
        os.mkdir(temporary, 0o700)
        directories = [temporary]
        try:
            def copy_directory(source_fd, dst):
                with os.scandir(source_fd) as entries:
                    for entry in entries:
                        target_path = os.path.join(dst, entry.name)
                        info = entry.stat(follow_symlinks=False)
                        require(not stat.S_ISLNK(info.st_mode), "symlink in managed PDF seal source")
                        if stat.S_ISDIR(info.st_mode):
                            child_fd = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                               dir_fd=source_fd)
                            try:
                                opened = os.fstat(child_fd)
                                require((opened.st_dev, opened.st_ino) == (info.st_dev, info.st_ino),
                                        "managed PDF source directory changed while sealing")
                                os.mkdir(target_path, 0o755)
                                directories.append(target_path)
                                copy_directory(child_fd, target_path)
                            finally:
                                os.close(child_fd)
                        else:
                            require(stat.S_ISREG(info.st_mode), "invalid managed PDF seal source member")
                            src_fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                             dir_fd=source_fd)
                            with os.fdopen(src_fd, "rb") as inp:
                                before = os.fstat(inp.fileno())
                                require(stat.S_ISREG(before.st_mode)
                                        and (before.st_dev, before.st_ino, before.st_size)
                                        == (info.st_dev, info.st_ino, info.st_size),
                                        "managed PDF source changed while sealing")
                                dst_fd = os.open(target_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
                                with os.fdopen(dst_fd, "wb") as out:
                                    shutil.copyfileobj(inp, out, 1024 * 1024)
                                    out.flush()
                                    os.fsync(out.fileno())
                                after = os.fstat(inp.fileno())
                                require((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
                                        == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns),
                                        "managed PDF source changed while sealing")
            source_fd = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                copy_directory(source_fd, temporary)
            finally:
                os.close(source_fd)
            for directory in sorted(directories, key=len, reverse=True):
                os.chmod(directory, 0o755)
                sync_dir(directory)
            require(tree_digest(temporary) == expected, "sealed release digest mismatch")
            require(not os.path.lexists(target), "managed PDF seal path already exists")
            os.rename(temporary, target)
            sync_dir(os.path.dirname(target))
        except BaseException:
            if os.path.lexists(temporary):
                shutil.rmtree(temporary)
            raise

    def current_release_path(self):
        identity = self.current_identity()
        require(identity is not None, "current release missing or invalid")
        release_id = self.release_id_for_target(identity["target"])
        path = os.path.realpath(self.current)
        require(path == self.release(release_id),
                "current release is outside the retained release directory")
        regular_directory(path)
        return path

    def write_managed_pdf_state(self, value):
        try:
            encoded = json.dumps(value).encode("utf-8")
        except (TypeError, ValueError, UnicodeError) as error:
            raise Refusal("managed PDF state cannot be serialized") from error
        require(len(encoded) <= MAX_MANAGED_PDF_STATE_BYTES,
                "managed PDF state exceeds its write limit")
        write_json(self.managed_pdf_state, value)

    def check_managed_upload_locations(self, active, retired=()):
        if self.managed_upload_locations:
            return
        routes = self.managed_pdf_route_set(active)
        require(not any(route.startswith("/uploads/") for route in [*routes, *retired]),
                "raw media aliases require the managed PDF host helper")

    def reconcile_managed_pdf_state(self):
        state = self.managed_pdf_state_value()
        if state is not None:
            current = state["committed"]
            self.check_managed_upload_locations(current["active"], current["retired"])
            if state["intent"] is not None:
                self.check_managed_upload_locations(state["intent"]["nextActive"], state["intent"]["nextRetired"])
        if state is None:
            self.cleanup_orphan_managed_pdf_seals()
            return None
        intent = state["intent"]
        if intent is not None:
            current = self.current_release_proof()
            old_current = current == intent["old"]
            new_current = current is not None and current["releaseId"] == intent["new"] and not old_current
            if new_current:
                active_path = self.current_release_path()
                require(active_path == self.release(intent["op"]["releaseId"])
                        and tree_digest(active_path) == intent["op"]["treeDigest"],
                        "committed managed PDF release does not match its intent")
                self.remove_managed_quarantine(intent)
                self.remove_pending_seal(intent["op"]["releaseId"])
                state["committed"] = {"generation": state["committed"]["generation"] + 1,
                    "digest": intent["op"]["treeDigest"], "active": intent["nextActive"],
                    "retired": intent["nextRetired"]}
                state["intent"] = None
                self.write_managed_pdf_state(state)
            elif old_current:
                # The pointer is still old. A matching pending operation owns this intent
                # until recovery cancels it; otherwise it is an orphaned pre-switch intent.
                if os.path.lexists(self.pending):
                    operation = self.read_pending()
                    require(operation == intent["op"],
                            "pending operation does not match the managed PDF intent")
                    return state
                preparation = self.read_preparation(intent["op"])
                self.restore_managed_pdf_intent(intent["op"])
                self.replace_redirects(preparation, "old")
                self.clear_pending()
                self.finish_managed_pdf_cancellation(intent["op"])
            else:
                raise Refusal("current release matches neither side of the managed PDF intent")
            state = self.managed_pdf_state_value()
        if state["intent"] is None:
            self.cleanup_orphan_managed_pdf_seals()
        committed = state["committed"]
        if committed["generation"] > 0:
            current_path = self.current_release_path()
            require(tree_digest(current_path) == committed["digest"],
                    "current release does not match committed managed PDF state")
            current_manifest = self.managed_pdf_manifest(current_path)
            require(current_manifest is not None and current_manifest["active"] == committed["active"],
                    "current managed PDF manifest does not match committed state")
        return state

    def cleanup_orphan_managed_pdf_seals(self):
        if not os.path.lexists(self.managed_pdf_seals):
            return
        regular_directory(self.managed_pdf_seals)
        directory_fd = os.open(self.managed_pdf_seals, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            with os.scandir(directory_fd) as entries:
                for entry in entries:
                    if not entry.name.startswith(".pending-"):
                        continue
                    info = os.stat(entry.name, dir_fd=directory_fd, follow_symlinks=False)
                    require(stat.S_ISDIR(info.st_mode), "orphan managed PDF seal is unsafe")
                    remove_release(directory_fd, entry.name)
                    os.fsync(directory_fd)
        finally:
            os.close(directory_fd)

    def pending_seal(self, release_id):
        return os.path.join(self.managed_pdf_seals, ".pending-" + valid_id(release_id))

    def quarantine_path(self, intent):
        return os.path.join(self.root, intent["quarantine"])

    def ensure_quarantine_directory(self):
        path = os.path.join(self.root, ".managed-pdf-quarantine")
        if not os.path.lexists(path):
            os.mkdir(path, 0o700)
            os.chmod(path, 0o700)
            sync_dir(self.root)
        regular_directory(path)
        info = os.lstat(path)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
                "managed PDF quarantine directory is unsafe")
        return path

    def remove_managed_quarantine(self, intent):
        path = self.quarantine_path(intent)
        if os.path.lexists(path):
            regular_directory(path)
            shutil.rmtree(path)
            sync_dir(os.path.dirname(path))

    def remove_pending_seal(self, release_id):
        path = self.pending_seal(release_id)
        if os.path.lexists(path):
            require(stat.S_ISDIR(os.lstat(path).st_mode), "managed PDF pending seal is unsafe")
            shutil.rmtree(path)
            sync_dir(self.managed_pdf_seals)

    def commit_managed_pdf_intent(self, state, operation):
        intent = state["intent"] if state else None
        if intent is None:
            return
        require(intent["op"] == operation, "managed PDF activation intent mismatch")
        current = self.current_release_proof()
        require(current is not None and current["releaseId"] == intent["new"] and current != intent["old"],
                "managed PDF pointer did not switch to the intended release")
        active_path = self.current_release_path()
        require(tree_digest(active_path) == operation["treeDigest"],
                "sealed managed PDF release changed before commit")
        self.remove_managed_quarantine(intent)
        self.remove_pending_seal(operation["releaseId"])
        state["committed"] = {"generation": state["committed"]["generation"] + 1,
            "digest": operation["treeDigest"], "active": intent["nextActive"],
            "retired": intent["nextRetired"]}
        state["intent"] = None
        self.write_managed_pdf_state(state)

    def read_preparation(self, operation):
        if not os.path.lexists(self.preparation):
            return None
        preparation = read_json(self.preparation)
        require(isinstance(preparation, dict) and preparation.get("operation") == operation,
                "preparation operation mismatch")
        require(preparation.get("phase") in ("prepared", "committing") and "previousCurrent" in preparation,
                "invalid preparation evidence")
        return preparation

    def prepared_operation(self, publication_id):
        operation = self.read_pending()
        require(operation["publicationId"] == publication_id, "pending publication identity mismatch")
        preparation = self.read_preparation(operation)
        state = self.managed_pdf_state_value()
        intent = state["intent"] if state else None
        if intent is not None and intent["op"] == operation:
            require(self.current_release_proof() == intent["old"],
                    "current changed during managed PDF cancellation")
            if preparation is not None:
                require(preparation["phase"] in ("prepared", "committing")
                        and self.current_identity() == preparation["previousCurrent"],
                        "generic preparation pointer proof changed")
        else:
            require(preparation and preparation["phase"] in ("prepared", "committing"),
                    "publication has no recoverable preparation")
            require(self.current_identity() == preparation["previousCurrent"], "current changed during preparation")
            self.verify_release(operation)
        return operation

    def clear_pending(self):
        changed = False
        # Removing generic journal data is safe only after managed cancellation restored old state.
        if os.path.lexists(self.preparation):
            os.unlink(self.preparation)
            changed = True
        if os.path.lexists(self.pending):
            os.unlink(self.pending)
            changed = True
        if changed:
            sync_dir(self.root)

    def verify_release(self, operation, prefer_sealed=False):
        release = self.release(operation["releaseId"])
        pending = self.pending_seal(operation["releaseId"])
        candidates = ([pending, release] if prefer_sealed else [release, pending])
        for path in candidates:
            if not os.path.lexists(path):
                continue
            regular_directory(path)
            if tree_digest(path) == operation["treeDigest"]:
                return path
        require(os.path.lexists(release) or os.path.lexists(pending), "retained release missing")
        raise Refusal("remote tree digest mismatch")

    def restore_managed_pdf_intent(self, operation):
        state = self.managed_pdf_state_value()
        intent = state["intent"] if state else None
        if intent is None:
            return
        require(intent["op"] == operation, "managed PDF cancellation intent mismatch")
        require(self.current_release_proof() == intent["old"],
                "managed PDF release already switched and cannot be cancelled")
        quarantine = self.quarantine_path(intent)
        release = self.release(operation["releaseId"])
        if os.path.lexists(quarantine):
            regular_directory(quarantine)
            if os.path.lexists(release):
                regular_directory(release)
                shutil.rmtree(release)
            os.rename(quarantine, release)
            sync_dir(self.releases)
            sync_dir(os.path.dirname(quarantine))
        return intent

    def finish_managed_pdf_cancellation(self, operation):
        state = self.managed_pdf_state_value()
        intent = state["intent"] if state else None
        if intent is None:
            return
        require(intent["op"] == operation and self.current_release_proof() == intent["old"],
                "managed PDF cancellation proof changed")
        require(not os.path.lexists(self.quarantine_path(intent)),
                "managed PDF quarantine was not restored before cancellation")
        state["intent"] = None
        self.write_managed_pdf_state(state)
        self.remove_pending_seal(operation["releaseId"])

    def validate_managed_pdf_admission(self, candidate, *, reconcile=True):
        manifest = self.managed_pdf_manifest(candidate)
        if manifest is not None:
            self.check_managed_upload_locations(manifest["active"])
        state = self.reconcile_managed_pdf_state() if reconcile else self.managed_pdf_state_value()
        if manifest is None:
            require(state is None or state["committed"]["generation"] == 0,
                    "managed PDF manifest required after managed routes were activated")
            current = self.current_identity()
            if current is None:
                return None
            active_release = self.current_release_path()
            require(self.managed_pdf_manifest(active_release) is None,
                    "managed PDF manifest required after managed routes were activated")
            return None

        if state is None:
            committed = {"generation": 0, "digest": None, "active": [], "retired": []}
            current = self.current_identity()
            if current is not None:
                active_path = self.current_release_path()
                active_manifest = self.managed_pdf_manifest(active_path)
                require(active_manifest is None,
                        "managed PDF history is missing for the current release; restore its state before publication")
            state = {"version": 1, "committed": committed, "intent": None}
            self.write_managed_pdf_state(state)

        committed = state["committed"]
        old_routes = self.managed_pdf_route_set(committed["active"])
        next_routes = self.managed_pdf_route_set(manifest["active"])
        new_raw_routes = sorted(route for route in next_routes - old_routes if route.startswith("/uploads/"))
        require(committed["generation"] == 0 or not new_raw_routes,
                "new raw PDF routes cannot be taken over after managed publication: " + ", ".join(new_raw_routes))
        old_digests = self.managed_pdf_route_digests(committed["active"])
        next_digests = self.managed_pdf_route_digests(manifest["active"])
        retargeted = sorted(route for route in old_routes & next_routes
                            if old_digests[route] != next_digests[route])
        require(not retargeted,
                "managed PDF route cannot be retargeted to different bytes: " + ", ".join(retargeted))
        retired = set(committed["retired"])
        resurrected = retired & next_routes
        require(not resurrected,
                "managed PDF candidate reactivates retired routes: " + ", ".join(sorted(resurrected)))
        next_retired = sorted(retired | (old_routes - next_routes))
        for route in next_retired:
            require(not os.path.lexists(member_path(candidate, canonical_pdf_route(route))),
                    "managed PDF candidate still contains a retired public route: " + route)
        return {"active": manifest["active"], "retired": next_retired,
                "committed": committed, "managed": True}

    def validate_static_main_managed_pdf_admission(self, candidate, *, reconcile=True):
        """Use shared PDF history while allowing the rehearsal host's prehistory pointer layout."""
        manifest = self.managed_pdf_manifest(candidate)
        state = self.reconcile_managed_pdf_state() if reconcile else self.managed_pdf_state_value()
        if manifest is None and state is None:
            identity = self.current_identity()
            if identity is not None:
                active_path = os.path.realpath(self.current)
                require(os.path.isdir(active_path), "current static release is unavailable")
                require(self.managed_pdf_manifest(active_path) is None,
                        "managed PDF history is missing for the current release; restore its state before publication")
            return None
        return self.validate_managed_pdf_admission(candidate, reconcile=reconcile)

    def finish_static_main_managed_pdf_commit(self, candidate, digest):
        """Record an already journaled static-main switch in the shared PDF history."""
        candidate = os.path.realpath(candidate)
        require(candidate == self.current_release_path(),
                "static-main managed PDF commit is not the active release")
        require(isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest),
                "static-main release digest is invalid")
        managed_digest = tree_digest(candidate)
        manifest = self.managed_pdf_manifest(candidate)
        state = self.managed_pdf_state_value()
        if manifest is None:
            require(state is None or state["committed"]["generation"] == 0,
                    "managed PDF manifest required after managed routes were activated")
            return None
        require(state is not None and state["intent"] is None,
                "static-main managed PDF history is missing or has an unresolved intent")
        committed = state["committed"]
        if committed["digest"] == managed_digest and committed["active"] == manifest["active"]:
            return {"active": committed["active"], "retired": committed["retired"], "managed": True}
        admission = self.validate_static_main_managed_pdf_admission(candidate, reconcile=False)
        require(admission is not None and admission["managed"],
                "static-main managed PDF admission disappeared after activation")
        state["committed"] = {"generation": committed["generation"] + 1,
            "digest": managed_digest, "active": admission["active"], "retired": admission["retired"]}
        self.write_managed_pdf_state(state)
        return admission

    def active_is(self, operation):
        require(os.path.islink(self.current), "current release missing or invalid")
        current_path = self.current_release_path()
        require(os.path.basename(current_path) == operation["releaseId"], "current release mismatch")
        require(tree_digest(current_path) == operation["treeDigest"], "active release digest mismatch")

    def stage(self, command):
        self.no_pending()
        if not os.path.lexists(self.releases):
            os.mkdir(self.releases, 0o755)
        regular_directory(self.releases)
        target = self.release(command.get("releaseId"))
        require(not os.path.lexists(target), "release collision: retained release already exists")
        expected = valid_digest(command.get("expectedDigest"))
        files = command.get("files")
        require(isinstance(files, list) and files, "empty upload tree")
        names = set()
        for file in files:
            require(isinstance(file, dict), "invalid file metadata")
            member_path(target, file.get("path"))
            require(file["path"] not in names, "duplicate upload path")
            names.add(file["path"])
            require(type(file.get("size")) is int and file["size"] >= 0, "invalid file size")
        temporary = tempfile.mkdtemp(prefix=".stage-", dir=self.releases)
        try:
            directories = {temporary}
            for file in files:
                path = member_path(temporary, file["path"])
                os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
                parent = os.path.dirname(path)
                while parent != self.releases:
                    directories.add(parent)
                    parent = os.path.dirname(parent)
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
                os.fchmod(fd, 0o644)
                with os.fdopen(fd, "wb") as output:
                    remaining = file["size"]
                    while remaining:
                        block = sys.stdin.buffer.read(min(remaining, 1024 * 1024))
                        require(block, "upload stream ended before declared length")
                        output.write(block)
                        remaining -= len(block)
                    output.flush()
                    os.fsync(output.fileno())
            require(tree_digest(temporary) == expected, "remote upload digest mismatch")
            terms = {}
            if "terms" in command:
                sizes = command["terms"]
                require(isinstance(sizes, list) and len(sizes) == len(PAYMENT_FILES), "invalid payment terms header")
                for (name, limit), size in zip(PAYMENT_FILES.items(), sizes):
                    require(type(size) is int and 0 < size <= limit, "invalid payment terms size")
                    terms[name] = sys.stdin.buffer.read(size)
                    require(len(terms[name]) == size, "truncated payment terms")
            retain_payment_terms(self.private_terms, temporary, command["releaseId"], terms)
            for directory in sorted(directories, key=len, reverse=True):
                # Completed static files must be traversable by the web server.
                os.chmod(directory, 0o755)
                sync_dir(directory)
            require(not os.path.lexists(target), "release collision")
            # A staged tree is a candidate, not a publication: the marker outlives a
            # cancelled or abandoned upload so retention can tell it from served releases.
            # It is written BEFORE the rename: a crash between the two leaves a marker
            # without a directory (harmless, pruned later), never a directory without a marker.
            self.mark_candidate(command["releaseId"])
            os.rename(temporary, target)
            sync_dir(self.releases)
            self.staged[command["releaseId"]] = expected
        finally:
            if os.path.lexists(temporary):
                shutil.rmtree(temporary)

    def prepare(self, command):
        self.reconcile_managed_pdf_state()
        self.no_pending()
        operation = self.operation(command.get("operation"), command.get("releaseId"))
        expected = command.get("expectedDigest") if command.get("rollback") else self.staged.get(operation["releaseId"])
        require(expected == operation["treeDigest"], "release not staged or operation digest mismatch")
        release = self.verify_release(operation, prefer_sealed=bool(command.get("rollback")))
        resolved_release = os.path.realpath(release)
        require(resolved_release == release, "verified release path is not canonical")
        self.prepared_terms = retain_payment_terms(self.private_terms, resolved_release, operation["releaseId"])
        managed_pdf = self.validate_managed_pdf_admission(resolved_release)
        redirects = None
        if "redirectsPath" in command:
            require(command["redirectsPath"] == "deploy/nginx-redirects.conf", "invalid redirect artifact path")
            redirects = self.redirect_evidence(release)
        if managed_pdf:
            require(tree_digest(resolved_release) == operation["treeDigest"],
                    "remote release changed during managed PDF admission")
            self.ensure_managed_pdf_directory()
            self.copy_sealed_tree(resolved_release, self.pending_seal(operation["releaseId"]),
                                  operation["treeDigest"])
        self.previous_current = self.current_identity()
        # Until both writes are durable, a crash with old current remains fail-closed.
        preparation = {"operation": operation, "previousCurrent": self.previous_current, "phase": "prepared"}
        if redirects is not None:
            preparation["redirects"] = redirects
        try:
            if managed_pdf:
                state = self.managed_pdf_state_value()
                require(state is not None and state["intent"] is None,
                        "another managed PDF activation intent is unresolved")
                previous_proof = self.current_release_proof(self.previous_current)
                state["intent"] = {"op": operation,
                    "old": previous_proof,
                    "new": operation["releaseId"],
                    "nextActive": managed_pdf["active"], "nextRetired": managed_pdf["retired"],
                    "quarantine": ".managed-pdf-quarantine/" + uuid.uuid4().hex}
                self.write_managed_pdf_state(state)
            write_json(self.pending, operation)
            write_json(self.preparation, preparation)
        except BaseException:
            if os.path.lexists(self.pending) or os.path.lexists(self.preparation):
                self.clear_pending()
            if managed_pdf:
                state = self.managed_pdf_state_value()
                if state and state["intent"] and state["intent"]["op"] == operation:
                    self.restore_managed_pdf_intent(operation)
                    self.finish_managed_pdf_cancellation(operation)
                else:
                    self.remove_pending_seal(operation["releaseId"])
            raise
        self.prepared = operation
        if redirects is not None:
            try:
                self.replace_redirects(preparation, "new")
                self.nginx_command()
            except (Refusal, OSError, ValueError):
                # Do not discard either journal if restoration itself refuses/fails.
                self.restore_managed_pdf_intent(self.prepared)
                self.replace_redirects(preparation, "old")
                self.clear_pending()
                self.finish_managed_pdf_cancellation(self.prepared)
                self.prepared = None
                raise

    def activate(self, command):
        require(self.prepared and command.get("operation") == self.prepared, "publication operation was not prepared")
        require(self.read_pending() == self.prepared, "pending operation changed")
        preparation = self.read_preparation(self.prepared)
        require(preparation and preparation["phase"] == "prepared", "missing preparation evidence")
        require(self.current_identity() == preparation["previousCurrent"], "current changed during preparation")
        if preparation.get("redirects") is not None:
            directory_fd = self.shared_directory()
            try:
                require(self.read_redirects(directory_fd) == base64.b64decode(preparation["redirects"]["new"]["bytes"], validate=True),
                        "redirect configuration changed after validation")
            finally:
                os.close(directory_fd)
        state = self.managed_pdf_state_value()
        intent = state["intent"] if state else None
        release_id = self.prepared["releaseId"]
        candidate = self.pending_seal(release_id) if intent is not None else self.release(release_id)
        require(retain_payment_terms(self.private_terms, candidate, release_id) == self.prepared_terms,
                "payment terms revision changed after preparation")
        preparation["phase"] = "committing"
        # The durable intent and phase precede release replacement and the public switch.
        write_json(self.preparation, preparation)
        if intent is not None:
            require(intent["op"] == self.prepared, "managed PDF activation intent mismatch")
            self.ensure_managed_pdf_directory()
            pending_seal = self.pending_seal(self.prepared["releaseId"])
            require(os.path.lexists(pending_seal), "validated managed PDF seal is missing")
            require(tree_digest(pending_seal) == self.prepared["treeDigest"],
                    "validated managed PDF seal changed")
            require(self.managed_pdf_manifest(pending_seal) is not None,
                    "validated managed PDF seal has no manifest")
            release = self.release(self.prepared["releaseId"])
            current = self.current_release_proof()
            if current is not None and current["releaseId"] == intent["new"] and current == intent["old"]:
                require(tree_digest(release) == self.prepared["treeDigest"],
                        "current managed PDF release changed during final validation")
                self.remove_pending_seal(self.prepared["releaseId"])
            else:
                self.ensure_quarantine_directory()
                quarantine = self.quarantine_path(intent)
                require(not os.path.lexists(quarantine), "managed PDF quarantine path collision")
                regular_directory(release)
                os.rename(release, quarantine)
                try:
                    os.rename(pending_seal, release)
                    sync_dir(self.releases)
                    sync_dir(os.path.dirname(quarantine))
                except BaseException:
                    if not os.path.lexists(release) and os.path.lexists(quarantine):
                        os.rename(quarantine, release)
                        sync_dir(self.releases)
                        sync_dir(os.path.dirname(quarantine))
                    raise
        temporary = os.path.join(self.root, ".current-" + uuid.uuid4().hex)
        try:
            target = "releases/" + self.prepared["releaseId"]
            os.symlink(target, temporary)
            with payment_switch(self.private_terms):
                os.replace(temporary, self.current)
            self.active_operation = self.prepared
            sync_dir(self.root)
            if intent is not None:
                self.commit_managed_pdf_intent(state, self.prepared)
            self.mark_published(self.prepared["releaseId"])
        finally:
            if os.path.lexists(temporary):
                os.unlink(temporary)
        self.prepared = None
        if preparation.get("redirects") is not None:
            self.nginx_command(reload=True)

    def cancel(self, command):
        require(self.prepared and command.get("operation") == self.prepared, "publication operation was not prepared")
        require(self.prepared_operation(self.prepared["publicationId"]) == self.prepared, "pending operation changed")
        operation = self.prepared
        preparation = self.read_preparation(operation)
        self.restore_managed_pdf_intent(operation)
        self.replace_redirects(preparation, "old")
        self.clear_pending()
        self.finish_managed_pdf_cancellation(operation)
        self.prepared = None

    def recover(self):
        self.reconcile_managed_pdf_state()
        if not os.path.lexists(self.pending):
            return None
        operation = self.read_pending()
        state = self.managed_pdf_state_value()
        intent = state["intent"] if state else None
        if intent is not None and intent["op"] == operation:
            current = self.current_release_proof()
            if current == intent["old"]:
                return {"operation": operation, "prepared": True}
            if current is None or current["releaseId"] != intent["new"]:
                raise Refusal("current release matches neither side of the managed PDF intent")
            self.active_is(operation)
            return {"operation": operation, "prepared": False}
        preparation = self.read_preparation(operation)
        if preparation and preparation["phase"] == "prepared":
            self.prepared_operation(operation["publicationId"])
            return {"operation": operation, "prepared": True}
        self.active_is(operation)
        self.verify_release(operation, prefer_sealed=True)
        return {"operation": operation, "prepared": False}

    def cancel_recovery(self, command):
        operation = self.operation(command.get("operation"))
        require(self.prepared_operation(operation["publicationId"]) == operation, "pending operation changed")
        preparation = self.read_preparation(operation)
        self.restore_managed_pdf_intent(operation)
        self.replace_redirects(preparation, "old")
        self.clear_pending()
        self.finish_managed_pdf_cancellation(operation)

    def complete_recovery(self, command):
        self.reconcile_managed_pdf_state()
        operation = self.read_pending()
        require(operation == command.get("operation"), "pending publication operation mismatch")
        preparation = self.read_preparation(operation)
        require(not preparation or preparation["phase"] == "committing", "publication was not committed")
        self.active_is(operation)
        self.active_operation = operation
        self.verify_release(operation, prefer_sealed=True)
        self.mark_published(operation["releaseId"])
        if preparation and preparation.get("redirects") is not None:
            self.verify_redirect_binding(self.inspect_serving()["nginxDump"])
            self.replace_redirects(preparation, "new")
            self.nginx_command()
            self.nginx_command(reload=True)

    def finish(self, command):
        keep = command.get("keepReleases")
        require(type(keep) is int and keep >= 5, "retention must keep at least 5 releases")
        operation = self.read_pending()
        require(operation == command.get("operation"), "pending publication operation mismatch")
        self.read_preparation(operation)
        self.active_is(operation)
        # The caller acknowledges the durable index before finish. Keep pending
        # on pruning failure so recovery can retry without reverting active bytes.
        self.prune_releases(operation, keep)
        self.clear_pending()

    def prune_releases(self, operation, keep):
        releases_fd = os.open(self.releases, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            releases = []
            with os.scandir(releases_fd) as entries:
                for entry in entries:
                    info = os.stat(entry.name, dir_fd=releases_fd, follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode):
                        releases.append((info.st_mtime_ns, entry.name))
            current = operation["releaseId"]
            require(any(name == current for _, name in releases), "active release directory missing during retention")
            protected = {current}
            preparation = self.read_preparation(operation)
            if preparation and preparation["previousCurrent"]:
                target = os.path.normpath(os.path.join(self.root, preparation["previousCurrent"]["target"]))
                if os.path.dirname(target) == self.releases:
                    protected.add(valid_id(os.path.basename(target)))
            # Candidates never served (cancelled or abandoned uploads) are not retained
            # releases: they leave first and never count against the promised depth. A
            # served release whose marker survived a failed unlink is still protected here.
            candidates = self.candidate_ids() - protected
            for name in sorted(candidates):
                self.active_is(operation)
                if any(name == existing for _, existing in releases):
                    remove_release(releases_fd, name)
                    os.fsync(releases_fd)
                self.mark_published(name)
            releases = [(mtime, name) for mtime, name in releases if name not in candidates]
            # Cancelled candidates are directories too. They must never displace
            # the last actually served release, even when newer by mtime.
            previous = sorted((mtime, name) for mtime, name in releases if name not in protected)
            for _, name in previous[:max(0, len(releases) - keep)]:
                self.active_is(operation)
                remove_release(releases_fd, name)
                os.fsync(releases_fd)
        finally:
            os.close(releases_fd)

    def run(self):
        reply({"locked": True})
        while True:
            line = sys.stdin.buffer.readline(8 * 1024 * 1024 + 1)
            if not line:
                return
            require(len(line) <= 8 * 1024 * 1024 and line.endswith(b"\n"), "invalid protocol header")
            command = json.loads(line)
            require(isinstance(command, dict), "invalid protocol command")
            name = command.get("command")
            self.current_command = command
            if name == "close":
                reply()
                return
            if name == "recover":
                reply(self.recover())
            elif name in ("inspect-serving", "payment-readiness"):
                require(set(command) == {"command"}, "unexpected probe parameters")
                reply(getattr(self, name.replace("-", "_"))())
            elif name in ("read-retained", "read-retained-file"):
                reply(getattr(self, name.replace("-", "_"))(command))
            else:
                require(name in ("stage", "prepare", "activate", "cancel", "cancel-recovery", "complete-recovery", "finish"), "unknown publication command")
                self.assert_site_refresh_idle()
                getattr(self, name.replace("-", "_"))(command)
                reply()


def main():
    root, destination = sys.argv[1:]
    # The descriptor remains open for the whole SSH session, including index callbacks.
    regular_directory(root)
    lock_path = os.path.join(root, ".publication.lock")
    try:
        before = os.lstat(lock_path)
    except OSError as error:
        raise Refusal("shared CMS publication lock is missing or unavailable") from error
    require(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid()
            and stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1,
            "shared CMS publication lock must be a CMS-owned 0600 regular single-link file")
    fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "r+b") as lock:
        validate_publication_lock(lock_path, lock.fileno())
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        validate_publication_lock(lock_path, lock.fileno())
        session = PublicationSession(root, destination)
        try:
            session.run()
        except (Refusal, OSError, ValueError, TypeError, KeyError):
            error = sys.exc_info()[1]
            reply(error=str(error) if isinstance(error, Refusal) else "remote publication filesystem or protocol failure",
                  active_operation=session.active_operation)
            sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except (Refusal, OSError, ValueError, TypeError, KeyError):
        error = sys.exc_info()[1]
        reply(error=str(error) if isinstance(error, Refusal) else "remote publication filesystem or protocol failure")
        sys.exit(1)
