"""Contract checks for the production-paired operator, using a local host double."""

import base64
import copy
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import threading
from urllib.parse import urlsplit
import unittest
from argparse import Namespace
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from scripts.lib import rehearsal_host
from scripts.rehearsal import staging193 as operator
from scripts.tests.test_rehearsal_host import backup_archive


SOURCE = "b974b71df79c6bdb1c2a7c692c27723e0b73e854"
OLD_CMS = "43b0cfa0a6bfb88462f4a0a0e10ab9fe0b6a1e1b"
OLD_PROJECTOR = "9fad640520a90518a89d2751701acd2faa10ab21"
OPERATION = "production-content-proof-test"
ADMISSION = {"sourceSha": SOURCE, "runId": 7, "attempt": 2}


def sha(payload):
    return hashlib.sha256(payload).hexdigest()


def snapshot_fingerprint(row):
    # Stub of the browser result. Include the entire row so unrelated edits
    # change the result and cannot be hidden by comparing price alone.
    public_row = dict(row)
    for field in ("startAt", "endAt"):
        instant = datetime.fromisoformat(row[field].replace("Z", "+00:00"))
        public_row[field + "MoscowDate"] = instant.astimezone(ZoneInfo("Europe/Moscow")).date().isoformat()
    return "sha256:" + sha(json.dumps(public_row, sort_keys=True).encode())


class ProductionPublicationProofTests(unittest.TestCase):
    """Exercise operator and host together, replacing only their external effects.

    The local cohort receipt follows the persisted runner format. Its SQLite
    files and digest chain are real. This fixture does not run Strapi, prove
    Playwright, or purport to be a deployable production receipt.
    """

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.backups = self.root / "backups"
        self.capture_backup = self.backups / OPERATION
        self.backups.mkdir(mode=0o700)
        self.capture_backup.mkdir(mode=0o700)
        self.db = self.capture_backup / "database.sqlite"
        self.original = {
            "documentId": "schedule-test", "title": "Approved public title", "price": 0,
            "startAt": "2026-11-19T21:00:00Z", "endAt": "2026-11-22T21:00:00Z",
        }
        self.transformed = {**self.original, "price": None}
        with sqlite3.connect(self.db) as db:
            db.execute("CREATE TABLE schedule_entries (documentId TEXT PRIMARY KEY, title TEXT,"
                       " price INTEGER, startAt TEXT, endAt TEXT)")
            db.execute("INSERT INTO schedule_entries VALUES (?, ?, ?, ?, ?)", tuple(self.original.values()))
            db.execute("CREATE TABLE admin_users (id INTEGER PRIMARY KEY, blocked INTEGER)")
            db.execute("INSERT INTO admin_users VALUES (4, 0)")
        self.source_digest = sha(self.db.read_bytes())
        self.backup = self.backups / f"{OPERATION}.tar"
        with tarfile.open(fileobj=io.BytesIO(backup_archive(OPERATION))) as original, \
             tarfile.open(self.backup, "w") as archive:
            for member in original:
                raw = original.extractfile(member).read()
                if member.name == "database.sqlite":
                    raw = self.db.read_bytes()
                if member.name == "manifest.json":
                    manifest = json.loads(raw)
                    manifest.update(databaseSha256=self.source_digest, postCheckpointLiveSha256=self.source_digest)
                    raw = json.dumps(manifest).encode()
                member.size = len(raw)
                archive.addfile(member, io.BytesIO(raw))
                if member.name != "database.sqlite":
                    local = self.capture_backup / member.name
                    local.parent.mkdir(parents=True, exist_ok=True)
                    local.write_bytes(raw)
        self.backup_digest = sha(self.backup.read_bytes())
        operator.verify_backup_tar(self.backup.read_bytes(), self.backup_digest)
        shutil.copyfile(self.backup, self.capture_backup / "backup.tar")
        host_manifest = self.capture_backup / "manifest.json"
        self.write_json(host_manifest, {**json.loads(host_manifest.read_bytes()),
                                        "archiveSha256": self.backup_digest})
        self.sidecar = {
            "operationId": OPERATION, "sourceSha": SOURCE, "sha256": self.backup_digest,
            "runId": ADMISSION["runId"], "attempt": ADMISSION["attempt"],
            "oldCmsSourceSha": OLD_CMS, "oldCmsSchemaSha256": "a" * 64,
            "snapshotFingerprint": snapshot_fingerprint(self.original),
            "oldProjectorContractSha256": "8" * 64,
            "oldProjectorSourceSha": OLD_PROJECTOR, "oldProjectorNodeVersion": "v22-test",
        }
        self.config = {
            "profile": "production-paired", "releaseRoot": str(self.root / "releases"),
            "staticReleaseRoot": str(self.root / "static"), "currentStatic": str(self.root / "current"),
            "backupRoot": str(self.backups), "cmsDatabase": str(self.db),
        }
        self.source_root = self.root / "releases" / f"{SOURCE}-{OPERATION}"
        self.capture = self.source_root / ".staging193-rehearsal" / OPERATION / "capture"
        self.capture.mkdir(parents=True)
        shutil.copyfile(self.capture_backup / "media-manifest.json", self.capture / "media-manifest.json")
        self.release = self.root / "static" / f"{SOURCE}-{OPERATION}"
        self.release.mkdir(parents=True)
        self.snapshot = self.source_root / "web/.snapshot/snapshot.json"
        self.snapshot.parent.mkdir(parents=True)
        (self.root / "state").mkdir()
        self.state = rehearsal_host.RehearsalState(self.root / "state")
        self.old_pair = {
            "cmsPath": f"/releases/{OLD_CMS}-old/cms-artifact", "historicalRegistryManifest": None,
            "configSha256": rehearsal_host._config_sha256(self.config),
        }
        self.state.begin(OPERATION, SOURCE, self.old_pair)
        self.state.confirm_fence(OPERATION, lambda: True)
        self.record("fenced-baseline", oldPair=self.old_pair)
        self.write_json(self.source_root / ".ikpk-rehearsal-ci.json", {
            **ADMISSION, "repository": "pgorbachev/ikpk",
        })
        self.migration = rehearsal_host._cms_artifact_path(self.source_root, OPERATION).parent
        self.migration.mkdir()
        self.receipt = self.migration / "receipt.json"
        self.final_db = self.capture / "database.sqlite"
        shutil.copyfile(self.db, self.final_db)
        self.switches = []

    def record(self, kind, **fields):
        self.state._append({"version": 1, "operationId": OPERATION, "sourceSha": SOURCE,
                            "record": kind, **fields})

    def write_json(self, path, value):
        path.write_text(json.dumps(value, sort_keys=True, separators=(",", ":")), encoding="utf-8")
        return sha(path.read_bytes())

    def prepare_cohort(self, *, inherited=False, unrelated_sql=None, defer_intent=False):
        # Approval is authored first. No candidate diff is used to set what
        # the test permits, and a modified candidate keeps the same approval.
        steps_dir = self.migration / "stage-snapshots"
        steps_dir.mkdir(mode=0o700)
        plan = json.loads((operator.ROOT / "cms/database/migrations/plan.json").read_bytes())
        roles = {"permissions": "seminar-content-admin-permissions-v1",
                 "schedule": "seminar-occurrence-model-v2",
                 "documents": "seminar-documents-structure-v1",
                 "content": "seminar-content-structure-v1"}
        schedule = roles["schedule"]
        selected = {step["id"]: step for step in plan["steps"] if step["id"] in roles.values()}
        artifact = self.migration / "cms-artifact/database/migrations"
        artifact.mkdir(parents=True)
        shutil.copyfile(operator.ROOT / "cms/database/migrations/plan.json", artifact / "plan.json")
        plan_digest = sha((artifact / "plan.json").read_bytes())
        reviews = self.migration / "reviews"
        reviews.mkdir(mode=0o700)
        proof = self.source_root / ".ikpk-seminar-proof.tar.gz"
        proof.write_bytes(b"admitted test proof payload")
        proof_digest = sha(proof.read_bytes())
        step_path = reviews / "schedule.json"
        step_digest = self.write_json(step_path, {
            "decisions": {"paid": ["schedule-test"]},
            "entries": [{"documentId": "schedule-test", "changes": {"price": None}}],
        })
        step_bound = reviews / f"reviewedStep-{step_digest}.json"
        step_path.rename(step_bound)
        composition_path = reviews / "composition.json"
        composition_digest = self.write_json(composition_path, {
            "proofArtifact": {"path": str(proof), "sha256": proof_digest},
            "sourceCommitSha": SOURCE,
            "ledger": {"operationId": OPERATION, "sourceSnapshotSha256": self.source_digest},
            "steps": {role: {"id": step, "sha256": selected[step]["sha256"]}
                      for role, step in roles.items()},
            "schedule": {"expectedPlanDigest": step_digest},
        })
        self.plan = reviews / f"compositionReview-{composition_digest}.json"
        composition_path.rename(self.plan)
        stages = {}
        previous = self.db
        for step in ("schema", *roles.values()):
            path = steps_dir / f"{OPERATION}.{step}.db"
            shutil.copyfile(previous, path)
            if step == schedule and not inherited:
                with sqlite3.connect(path) as db:
                    db.execute("UPDATE schedule_entries SET price=NULL WHERE documentId='schedule-test'")
                    if unrelated_sql:
                        db.execute(unrelated_sql)
            digest = sha(json.dumps([sha(path.read_bytes()), None], separators=(",", ":")).encode())
            stages[step] = {"path": str(path), "candidateFingerprint": digest, "snapshotFingerprint": digest}
            previous = path
        candidate = self.migration / "candidate.db"
        shutil.copyfile(previous, candidate)
        shutil.copyfile(candidate, self.final_db)
        self.final_stage = previous
        registry = reviews / f"registry-{sha(b'[]')}.json"
        registry_digest = self.write_json(registry, [])
        binding = {
            "version": 1, "operationId": OPERATION, "sourceCommit": SOURCE,
            "migrationPlanDigest": plan_digest, "sourceDatabaseSha256": self.source_digest,
            "candidateDatabaseSha256": sha(self.final_db.read_bytes()),
            "registrySha256": registry_digest, "registryPath": str(registry),
            "cmsArtifactSha256": "b" * 64, "proofArtifactSha256": proof_digest,
        }
        audit = {"passed": True, "partial": False}
        if inherited:
            audit.update(mode="inherited-cohort", priorReceiptSha256="9" * 64)
        registry_review = reviews / "registry-review.json"
        registry_review_digest = self.write_json(registry_review, binding)
        registry_bound = reviews / f"registryReview-{registry_review_digest}.json"
        registry_review.rename(registry_bound)
        inherited_receipt = {"expectedReceiptSha256": "9" * 64} if inherited else None
        reviewed_step = {"reviewFilePath": str(step_bound), "expectedReviewFileSha256": step_digest,
                         "expectedPlanDigest": step_digest}
        composition = {"reviewFilePath": str(self.plan), "expectedFileSha256": composition_digest,
                       "expectedContractDigest": composition_digest}
        receipt_digest = self.write_json(self.receipt, {
            "operationId": OPERATION, "phase": "prepared", "sourceCommitSha": SOURCE,
            "artifactSha256": binding["cmsArtifactSha256"], "planSha256": plan_digest,
            "sourceDbPath": str(self.db), "candidateDbPath": str(candidate),
            "source": {"snapshotSha256": self.source_digest, "sourceFileFingerprint": sha(
                json.dumps([{"file": self.db.name, "sha256": self.source_digest},
                            {"file": self.db.name + "-wal", "absent": True}],
                           separators=(",", ":")).encode())},
            "stageSnapshotDir": str(steps_dir), "stageSnapshots": stages,
            "reviewedSteps": {} if inherited else {schedule: reviewed_step},
            "compositionReview": None if inherited else composition,
            "registryReview": None if inherited else {"reviewFilePath": str(registry_bound),
                                                       "expectedFileSha256": registry_review_digest},
            "registryBinding": binding, "compositionAudit": audit, "inheritedCohort": inherited_receipt,
        })
        control = {
            "operationId": OPERATION, "sourceSha": SOURCE,
            "reviewedStep": {"id": schedule, "fileBase64": base64.b64encode(step_bound.read_bytes()).decode(),
                             "expectedReviewFileSha256": step_digest, "expectedPlanDigest": step_digest},
            "compositionReview": {"fileBase64": base64.b64encode(self.plan.read_bytes()).decode(),
                                  "expectedFileSha256": composition_digest,
                                  "expectedContractDigest": composition_digest},
            "registryReview": {"fileBase64": base64.b64encode(registry_bound.read_bytes()).decode(),
                               "registryBase64": "W10=", "expectedFileSha256": registry_review_digest},
        }
        if not inherited:
            self.record("migration-review-submitted", control=control)
        rehearsal_host._verify_migration_receipt_admission(
            self.receipt, [] if inherited else [control],
            {"sourceSha": SOURCE, "payloadSha256": proof_digest}, inherited_receipt,
        )
        admission = {"binding": binding, "receiptPath": str(self.receipt),
                     "receiptSha256": receipt_digest, "registryPath": str(registry)}
        if not defer_intent:
            cms_release = str(self.source_root)
            self.record("historical-cohort-intent", binding=binding, receiptSha256=receipt_digest,
                        cmsRelease=cms_release, previousManifest=None, sourceLiveSha256=self.source_digest,
                        cmsArtifact={"payloadSha256": "b" * 64})
            self.select_cohort(admission, cms_release)
        return candidate, admission

    def select_cohort(self, admission, cms_release):
        self.record("historical-cohort-selected", manifest={
            **admission["binding"], "version": 2, "receiptSha256": admission["receiptSha256"],
            "cmsRelease": cms_release,
        })

    def capture_manifest(self, database_sha):
        return {
            "operationId": OPERATION, "sourceSha": SOURCE, "profile": "production-static",
            "databaseSha256": database_sha, "schemaDigest": "b" * 64,
            "mediaManifestSha256": json.loads((self.capture_backup / "manifest.json").read_bytes())["mediaManifestSha256"],
            **ADMISSION,
        }

    def public_content(self, row, *, historical=False):
        occurrence = {"id": 1, **row}
        if historical:
            occurrence.pop("documentId")
        return {"types": {"teachers": [], "seminars": [], "schedule_entries": [occurrence]}, "media": []}

    def publish(self, row=None):
        self.state.mark_cms_activated(OPERATION)
        if row is None:
            with sqlite3.connect(self.final_db) as db:
                db.row_factory = sqlite3.Row
                row = dict(db.execute("SELECT * FROM schedule_entries").fetchone())
        self.write_json(self.backup.with_suffix(".json"), self.sidecar)
        manifest = self.capture_manifest(sha(self.final_db.read_bytes()))
        capture_sha = self.write_json(self.capture / "manifest.json", manifest)
        self.write_json(self.snapshot, {
            "contractVersion": 2, "snapshotId": "snap:test", "fingerprint": snapshot_fingerprint(row),
            "content": self.public_content(row),
            "captureProof": {
                "captureId": OPERATION, "schemaDigest": manifest["schemaDigest"],
                "databaseDigest": manifest["databaseSha256"], "bundleDigest": capture_sha,
                "mediaManifestDigest": manifest["mediaManifestSha256"],
            },
        })
        (self.release / "index.html").write_text(json.dumps(row), encoding="utf-8")
        static_digest = rehearsal_host._tree_sha256(self.release)
        self.write_json(self.release / "release.json", {
            "commit": SOURCE, "operationId": OPERATION, "snapshotId": "snap:test",
            "staticTreeSha256": static_digest,
        })

        def ssh(arguments, *, profile, **kwargs):
            self.assertEqual(profile, "production-paired")
            self.assertIn(OPERATION, arguments)
            action = arguments[0]
            if action == "status":
                result = {**self.state.phase(OPERATION), "oldPair": self.old_pair}
            elif action == "static-publish":
                browser = arguments[arguments.index("--browser-digest") + 1] if "--browser-digest" in arguments else None
                try:
                    result = rehearsal_host._static_publish(self.config, self.state, Namespace(
                        operation_id=OPERATION, source_sha=SOURCE, browser_digest=browser,
                    ))
                except WouldSwitch:
                    result = {"phase": "committed"}
                except rehearsal_host.HostFailure as error:
                    raise operator.Refusal(str(error)) from error
            elif action == "export-static":
                try:
                    return rehearsal_host._export_static(self.config, self.state, OPERATION, SOURCE)
                except rehearsal_host.HostFailure as error:
                    raise operator.Refusal(str(error)) from error
            else:
                self.fail(f"unexpected host request {action}")
            return json.dumps(result).encode()

        def browser_check(_source, _operation, digest, archive, *_args):
            self.assertEqual(digest, static_digest)
            with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
                return json.load(bundle.extractfile("snapshot/snapshot.json"))["fingerprint"]

        def old_projection(*_args, projection_output, **_kwargs):
            # The production path independently executes and authenticates the exact prior projector.
            # This reduced fixture has no Strapi schema, so keep that boundary tied to its source rows.
            self.write_json(projection_output, {"content": self.public_content(self.original, historical=True)})
            return snapshot_fingerprint(self.original)

        def switch(*_args):
            self.switches.append(static_digest)
            raise WouldSwitch

        args = Namespace(profile="production-paired", command="static-publish", host=None,
                         operation_id=OPERATION, source_sha=SOURCE, backup_dir=str(self.backups))
        with patch.object(operator, "ssh_remote", side_effect=ssh), \
             patch.object(operator, "validate_production_paired_admission", return_value=ADMISSION), \
             patch.object(operator, "browser_check", side_effect=browser_check), \
             patch.object(operator, "production_projector_contract", return_value="8" * 64), \
             patch.object(operator, "production_projector_node_version", return_value="v22-test"), \
             patch.object(operator, "production_paired_backup_fingerprint", side_effect=old_projection), \
             patch.object(rehearsal_host, "_verify_fence"), \
             patch.object(rehearsal_host, "_switch_static_pointer", side_effect=switch):
            operator.invoke(args)

    def assert_refused(self):
        with self.assertRaises(operator.Refusal):
            self.publish()
        self.assertEqual(self.switches, [])
        self.assertEqual(self.state.phase(OPERATION)["fence"], "closed")

    def test_ordinary_release_accepts_the_original_fingerprint(self):
        self.publish()
        self.assertEqual(len(self.switches), 1)

    def test_ordinary_release_refuses_unreviewed_projector_change_even_with_matching_fingerprint(self):
        self.sidecar["oldProjectorContractSha256"] = "7" * 64
        self.assert_refused()

    def test_ordinary_release_refuses_missing_original_projector_schema_binding(self):
        self.sidecar.pop("oldCmsSourceSha")
        self.sidecar.pop("oldProjectorContractSha256")
        self.assert_refused()

    def ordinary_candidate_archive(self, *, content=None, schema_digest="a" * 64, identity=None,
                                   target_sha="7b4548d234710e0f0daacc2c8a46787b1e822e2f"):
        manifest = {
            "capturedAt": "2026-11-21T23:59:59.000Z",
            "operationId": OPERATION, "sourceSha": target_sha,
            "profile": "production-static", "databaseSha256": sha(self.final_db.read_bytes()),
            "schemaDigest": schema_digest,
            "mediaManifestSha256": json.loads((self.capture_backup / "manifest.json").read_bytes())["mediaManifestSha256"],
            "runId": ADMISSION["runId"], "attempt": ADMISSION["attempt"],
        }
        manifest_bytes = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
        snapshot = {
            "contractVersion": 2, "fingerprint": snapshot_fingerprint(self.original),
            "referenceDate": "2026-11-21", "snapshotId": "snap:test",
            "sourcePolicy": "production-static", "sourceAge": "source-bound",
            "origin": {"kind": "server-db", "sourceId": "initial-prod-server-db", "capturedAt": manifest["capturedAt"]},
            "skippedUploads": [], "content": content or self.public_content(self.original),
            "captureProof": {
                "version": 1, "method": "quiesced-sqlite-backup", "targetHost": "89.111.184.196",
                "siteUrl": "https://ikpk.su", "sourceSha": target_sha, "runId": ADMISSION["runId"],
                "attempt": ADMISSION["attempt"], "captureId": OPERATION,
                "schemaDigest": schema_digest, "databaseDigest": manifest["databaseSha256"],
                "mediaManifestDigest": manifest["mediaManifestSha256"],
                "bundleDigest": sha(manifest_bytes),
            },
        }
        if identity:
            snapshot.update(identity)
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode="w:") as archive:
            for name, value in (("snapshot/capture-manifest.json", manifest),
                                ("snapshot/snapshot.json", snapshot)):
                payload = manifest_bytes if name == "snapshot/capture-manifest.json" else json.dumps(
                    value, sort_keys=True, separators=(",", ":")).encode()
                member = tarfile.TarInfo(name)
                member.size = len(payload)
                archive.addfile(member, io.BytesIO(payload))
        return output.getvalue()

    def validate_ordinary_candidate(self, *, content=None, schema_digest="a" * 64,
                                    old_sha="62744c31283e2c9b31e84512d3b8cfc793e8d5f7",
                                    target_sha="7b4548d234710e0f0daacc2c8a46787b1e822e2f",
                                    old_contract="3928819713b00cfbf982186d67ed2e29f47b913c9a9ba019ee0106b7255904b9",
                                    target_contract="cf536b99bc5815a8b5a76f8315f07c60200c0d1d5728960e9a9593b1c113bcf0",
                                    old_schema="a" * 64, candidate_schema="a" * 64, original_content=None, identity=None,
                                    original_reference_date="2026-11-21"):
        backup = {
            **self.sidecar, "sourceSha": target_sha, "oldCmsSourceSha": old_sha,
            "oldCmsSchemaSha256": old_schema, "oldProjectorSourceSha": old_sha,
            "oldProjectorContractSha256": old_contract, "oldProjectorNodeVersion": "v22-test",
        }

        def contract(projector_sha, schema_sha):
            if (projector_sha, schema_sha) == (old_sha, old_sha):
                return old_contract
            if (projector_sha, schema_sha) == (target_sha, target_sha):
                return target_contract
            raise AssertionError(f"unexpected projector contract request: {projector_sha} {schema_sha}")

        def old_projection(*_args, projection_output, **_kwargs):
            snapshot = {
                "contractVersion": 2, "fingerprint": snapshot_fingerprint(self.original),
                "referenceDate": original_reference_date, "snapshotId": "snap:test",
                "sourcePolicy": "production-static", "sourceAge": "source-bound",
                "origin": {"kind": "server-db", "sourceId": "initial-prod-server-db", "capturedAt": "2026-11-21T09:00:00Z"},
                "skippedUploads": [], "content": original_content or self.public_content(self.original),
                "captureProof": {
                    "version": 1, "method": "quiesced-sqlite-backup", "targetHost": "89.111.184.196",
                    "siteUrl": "https://ikpk.su", "sourceSha": target_sha, "runId": ADMISSION["runId"],
                    "attempt": ADMISSION["attempt"], "captureId": OPERATION, "schemaDigest": "a" * 64,
                    "databaseDigest": self.source_digest,
                    "mediaManifestDigest": json.loads((self.capture_backup / "manifest.json").read_bytes())["mediaManifestSha256"],
                    "bundleDigest": "f" * 64,
                },
            }
            self.write_json(projection_output, snapshot)
            return snapshot["fingerprint"]

        with patch.object(operator, "production_projector_contract", side_effect=contract), \
             patch.object(operator, "production_paired_schema_from_commit", return_value=candidate_schema), \
             patch.object(operator, "production_projector_node_version", return_value="v22-test"), \
             patch.object(operator, "production_paired_backup_fingerprint", side_effect=old_projection):
            operator.validate_production_content_acceptance(
                self.ordinary_candidate_archive(content=content, schema_digest=schema_digest, target_sha=target_sha,
                                                identity=identity), "d" * 64,
                identity["fingerprint"] if identity else snapshot_fingerprint(self.original),
                self.backup, backup, OPERATION, target_sha, ADMISSION,
            )

    def test_ordinary_release_accepts_reviewed_changed_projector_with_identical_projection(self):
        self.validate_ordinary_candidate()

    def test_ordinary_release_refuses_changed_content_with_reviewed_projector_pair(self):
        candidate_content = self.public_content(self.original)
        candidate_content["types"]["schedule_entries"][0]["newUnknownField"] = "changed"
        with self.assertRaises(operator.Refusal):
            self.validate_ordinary_candidate(content=candidate_content)

    def test_ordinary_release_refuses_changed_schema_with_identical_projection(self):
        with self.assertRaises(operator.Refusal):
            self.validate_ordinary_candidate(schema_digest="c" * 64)

    def test_program_editor_schema_pair_accepts_identical_public_projection(self):
        old_schema, candidate_schema = next(iter(operator.REVIEWED_ADDITIVE_SCHEMA_PAIRS))
        old_sha, old_contract, target_contract = next(
            pair for pair in operator.REVIEWED_ORDINARY_PROJECTOR_PAIRS
            if pair[0] == "1da3579e8a24a39417bff7f8e1e8efa3964fd53a")
        self.validate_ordinary_candidate(
            schema_digest="c" * 64, old_sha=old_sha, target_sha="a9ab7c823950490b5a1b5e8d7ede134efa138a0f",
            old_contract=old_contract, target_contract=target_contract,
            old_schema=old_schema, candidate_schema=candidate_schema)

    def test_program_editor_schema_pair_refuses_public_content_change(self):
        old_schema, candidate_schema = next(iter(operator.REVIEWED_ADDITIVE_SCHEMA_PAIRS))
        old_sha, old_contract, target_contract = next(
            pair for pair in operator.REVIEWED_ORDINARY_PROJECTOR_PAIRS
            if pair[0] == "1da3579e8a24a39417bff7f8e1e8efa3964fd53a")
        candidate_content = self.public_content(self.original)
        candidate_content["types"]["schedule_entries"][0]["newUnknownField"] = "changed"
        with self.assertRaises(operator.Refusal):
            self.validate_ordinary_candidate(
                content=candidate_content, schema_digest="c" * 64, old_sha=old_sha,
                target_sha="a9ab7c823950490b5a1b5e8d7ede134efa138a0f",
                old_contract=old_contract, target_contract=target_contract,
                old_schema=old_schema, candidate_schema=candidate_schema)

    def test_contacts_release_derives_whole_candidate_and_snapshot_identity_from_backup(self):
        old_schema, candidate_schema = operator.PHONE_SCHEMA_TRANSITION
        original = {"types": {"static_pages": [
            {"slug": "kontakty", "legacy_id": "kontakty", "title": "Contacts"},
            {"slug": "other", "legacy_id": "other", "title": "Other"},
        ]}, "media": []}
        expected = copy.deepcopy(original)
        expected["types"]["static_pages"][0].update(center_phone="+7 (812) 646-54-50", manager_phone="+7 981 038-77-97")
        # The fingerprint sorts rows by the canonical, key-sorted JSON of each record.
        rows = sorted(json.dumps(row, sort_keys=True, separators=(",", ":")) for row in expected["types"]["static_pages"])
        canonical = '{"types":{"static_pages":[' + ",".join(rows) + ']},"media":[]}'
        fingerprint = "sha256:" + sha(canonical.encode())
        identity = {"fingerprint": fingerprint,
                    "snapshotId": "snap:" + sha((fingerprint + "\n2026-11-21\ncontractVersion=2").encode())}
        options = dict(old_schema=old_schema, candidate_schema=candidate_schema, original_content=original,
                       original_reference_date="2026-11-22")  # backup reprojected after UTC midnight
        # The fixture supplies the admitted old projector implementation without requiring CI history.
        module = (operator.ROOT / "web/scripts/lib/content-snapshot.ts").read_bytes()
        with patch.object(operator, "capture_bytes", return_value=module):
            self.validate_ordinary_candidate(**options, content=expected, identity=identity)
            changed = copy.deepcopy(expected)
            changed["types"]["static_pages"][1]["title"] = "Unrelated change"
            wrong_date = {**identity, "referenceDate": "2026-11-22",
                          "snapshotId": "snap:" + sha((fingerprint + "\n2026-11-22\ncontractVersion=2").encode())}
            wrong_origin = {"kind": "server-db", "sourceId": "initial-prod-server-db", "capturedAt": "2026-11-21T10:00:00.000Z"}
            for candidate, declared in [(changed, identity), (expected, wrong_date),
                                        (expected, {**identity, "origin": wrong_origin}), (expected, {**identity, "fingerprint": "sha256:" + "7"*64}),
                                        (expected, {**identity, "snapshotId": "snap:" + "7"*64})]:
                with self.assertRaises(operator.Refusal):
                    self.validate_ordinary_candidate(**options, content=candidate, identity=declared)

    def test_ordinary_release_refuses_backup_bytes_that_do_not_match_sidecar(self):
        old_sha = "62744c31283e2c9b31e84512d3b8cfc793e8d5f7"
        backup = {
            **self.sidecar, "sourceSha": "7b4548d234710e0f0daacc2c8a46787b1e822e2f",
            "oldCmsSourceSha": old_sha, "oldCmsSchemaSha256": "a" * 64,
            "oldProjectorSourceSha": old_sha,
            "oldProjectorContractSha256": "0" * 64,
            "sha256": "f" * 64,
        }
        def contract(projector_sha, _schema_sha):
            return "0" * 64 if projector_sha == old_sha else "1" * 64

        with patch.object(operator, "production_projector_contract", side_effect=contract), \
             patch.object(operator, "production_projector_node_version", return_value="v22-test"), \
             self.assertRaisesRegex(operator.Refusal, "backup bytes do not match"):
            operator.validate_production_content_acceptance(
                self.ordinary_candidate_archive(), "d" * 64, snapshot_fingerprint(self.original),
                self.backup, backup, OPERATION, backup["sourceSha"], ADMISSION,
            )

    def test_lossless_sqlite_digest_keeps_nul_suffix_and_hidden_rowid(self):
        baseline = self.root / "text.sqlite"
        altered = self.root / "altered.sqlite"
        with sqlite3.connect(baseline) as source:
            source.execute("CREATE TABLE evidence(value TEXT)")
            source.execute("INSERT INTO evidence (rowid,value) VALUES (?,?)", (1, "X\0one"))
        shutil.copyfile(baseline, altered)
        expected = rehearsal_host._sqlite_logical_digest(baseline)
        with sqlite3.connect(altered) as other:
            other.execute("UPDATE evidence SET value=?", ("X\0two",))
        self.assertNotEqual(rehearsal_host._sqlite_logical_digest(altered), expected)
        with sqlite3.connect(altered) as other:
            other.execute("UPDATE evidence SET rowid=2,value=?", ("X\0one",))
        self.assertNotEqual(rehearsal_host._sqlite_logical_digest(altered), expected)

    def test_logical_database_binding_rejects_unaudited_nonpublic_changes(self):
        copied = self.root / "candidate.copy"
        with sqlite3.connect(self.db) as source, sqlite3.connect(copied) as other:
            source.backup(other)
        sealed = rehearsal_host._sqlite_logical_digest(self.db)
        self.assertEqual(rehearsal_host._sqlite_logical_digest(copied), sealed)
        with sqlite3.connect(copied) as other:
            other.execute("UPDATE admin_users SET blocked=1")
        self.assertNotEqual(rehearsal_host._sqlite_logical_digest(copied), sealed)

    def test_ordinary_release_refuses_changed_fingerprint(self):
        with self.assertRaises(operator.Refusal):
            self.publish(self.transformed)
        self.assertEqual(self.switches, [])

    def test_ordinary_release_refuses_sidecar_from_another_operation(self):
        self.sidecar["operationId"] = "different-operation"
        self.assert_refused()

    def test_inherited_cohort_accepts_the_original_fingerprint(self):
        self.prepare_cohort(inherited=True)
        self.publish()
        self.assertEqual(len(self.switches), 1)

    def test_inherited_cohort_refuses_changed_fingerprint(self):
        self.prepare_cohort(inherited=True)
        with self.assertRaises(operator.Refusal):
            self.publish(self.transformed)
        self.assertEqual(self.switches, [])

    def test_fresh_price_normalization_passes_only_after_independent_audit(self):
        candidate, admission = self.prepare_cohort(defer_intent=True)
        # The actual registry guard checks every ancestor, including Linux /tmp.
        registry = tempfile.TemporaryDirectory(prefix=".ikpk-registry-test-", dir=Path.home())
        self.addCleanup(registry.cleanup)
        registry_directory = Path(registry.name).resolve()

        def audit(config, state, operation_id, source_sha, candidate_db, cohort_admission):
            self.assertEqual((config, state, operation_id, source_sha),
                             (self.config, self.state, OPERATION, SOURCE))
            self.assertEqual((candidate_db, cohort_admission), (candidate, admission))
            receipt = json.loads(self.receipt.read_bytes())
            fingerprints = {}
            for step, snapshot in receipt["stageSnapshots"].items():
                db_path = Path(snapshot["path"])
                check = sha(json.dumps([sha(db_path.read_bytes()), None], separators=(",", ":")).encode())
                self.assertEqual(check, snapshot["snapshotFingerprint"])
                with sqlite3.connect(f"{db_path.as_uri()}?mode=ro", uri=True) as db:
                    db.row_factory = sqlite3.Row
                    before_price_step = step in ("schema", "seminar-content-admin-permissions-v1")
                    expected = self.original if before_price_step else self.transformed
                    tables = db.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
                    self.assertEqual([row[0] for row in tables], ["admin_users", "schedule_entries"])
                    self.assertEqual([dict(row) for row in db.execute("SELECT * FROM schedule_entries")],
                                     [expected])
                    self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM admin_users")],
                                     [(4, 0)])
                if step != "schema":
                    fingerprints[step] = check
            self.assertEqual(candidate_db.read_bytes(), self.final_stage.read_bytes())
            return {"compositionContractDigest": receipt["compositionReview"]["expectedContractDigest"],
                    "stageSnapshots": fingerprints,
                    "publicProjection": {
                        "version": 1, "documentIds": {"teachers": {}, "seminars": {},
                            "schedule_entries": {"1": self.original["documentId"]}},
                        "schedule": {"1": {"price": None}}, "seminars": {},
                    }}

        with patch.object(rehearsal_host, "_verify_fence"), \
             patch.object(rehearsal_host, "_assert_no_database_handles"), \
             patch.object(rehearsal_host, "HISTORICAL_REGISTRY_DIRECTORY", registry_directory), \
             patch.object(rehearsal_host, "_audit_fresh_production_composition",
                          side_effect=audit, create=True) as independent:
            manifest = self.capture_manifest(sha(candidate.read_bytes()))
            capture_sha = sha(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
            intent = rehearsal_host._prepare_historical_cohort(
                self.config, self.state, OPERATION, SOURCE, self.source_root,
                candidate, {"payloadSha256": "b" * 64}, admission, trusted_uid=os.getuid(),
                target_projection={
                    "fingerprint": snapshot_fingerprint(self.transformed), "captureSha256": capture_sha,
                    "contentSha256": sha(json.dumps(self.public_content(self.transformed),
                        sort_keys=True, separators=(",", ":")).encode()),
                    "databaseSha256": manifest["databaseSha256"], "schemaDigest": manifest["schemaDigest"],
                    "mediaManifestSha256": manifest["mediaManifestSha256"],
                    "uploadsDigest": rehearsal_host._production_uploads_digest(json.loads(
                        (self.capture_backup / "manifest.json").read_bytes())["media"]),
                },
            )
            independent.assert_called_once()
        self.select_cohort(admission, intent["cmsRelease"])
        self.publish()
        self.assertEqual(len(self.switches), 1)

    def test_matching_digest_and_passed_receipt_do_not_substitute_for_complete_audit(self):
        self.prepare_cohort()
        receipt = json.loads(self.receipt.read_bytes())
        self.assertTrue(receipt["compositionAudit"]["passed"])
        # Deliberately incomplete: the two-table fixture supplies no independent
        # closed-world audit of the artifact's full reviewed composition.
        with self.assertRaises(operator.Refusal):
            self.publish(self.original)
        self.assertEqual(self.switches, [])

    def test_fresh_migration_refuses_missing_plan_even_if_public_fingerprint_matches(self):
        self.prepare_cohort()
        self.plan.unlink()
        with self.assertRaises(operator.Refusal):
            self.publish(self.original)
        self.assertEqual(self.switches, [])

    def test_fresh_migration_refuses_altered_stage_even_if_public_fingerprint_matches(self):
        self.prepare_cohort()
        with sqlite3.connect(self.final_stage) as db:
            db.execute("UPDATE schedule_entries SET startAt='2026-11-19T20:59:59Z'")
        with self.assertRaises(operator.Refusal):
            self.publish(self.original)
        self.assertEqual(self.switches, [])

    def test_fresh_migration_refuses_unapproved_nonpublic_change_with_matching_stage_bytes(self):
        self.prepare_cohort(unrelated_sql="UPDATE admin_users SET blocked=1 WHERE id=4")
        self.assert_refused()

    def test_fresh_migration_refuses_a_receipt_from_another_operation(self):
        self.prepare_cohort()
        receipt = json.loads(self.receipt.read_bytes())
        self.write_json(self.receipt, {**receipt, "operationId": "staging194-other-operation"})
        with self.assertRaises(operator.Refusal):
            self.publish(self.original)
        self.assertEqual(self.switches, [])

    def test_fresh_migration_refuses_unreviewed_moscow_calendar_change(self):
        self.prepare_cohort(unrelated_sql="UPDATE schedule_entries SET startAt='2026-11-19T20:59:59Z'")
        self.assert_refused()


class WouldSwitch(Exception):
    """Stop immediately before any actual publication or service checks."""


class ProductionStaticProjectorTests(unittest.TestCase):
    def test_initial_production_requires_exact_terminal_bundle(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            operation = rehearsal_host.INITIAL_PROD_OPERATION_ID
            release = root / f"{OLD_PROJECTOR}-{operation}"
            release.mkdir()
            digest = "a" * 64
            snapshot = "snap:" + "b" * 64
            info = {"commit": OLD_PROJECTOR, "operationId": operation,
                    "snapshotId": snapshot, "staticTreeSha256": digest}
            (release / "release.json").write_text(json.dumps(info))
            (root / "initial-prod").mkdir()
            (root / "production-paired").mkdir()
            config = {"stateDir": str(root / "production-paired")}
            state = rehearsal_host.RehearsalState(root / "initial-prod")
            state.begin(operation, OLD_PROJECTOR, {"cmsSha": SOURCE, "staticSha": SOURCE})
            state.confirm_fence(operation, lambda: True)
            state.mark_cms_activated(operation)
            state.accept_new_pair(operation, {"sourceSha": OLD_PROJECTOR, "cmsSha": OLD_PROJECTOR,
                "staticSha": OLD_PROJECTOR, "snapshotId": snapshot, "staticTreeSha256": digest})
            state.commit(operation)
            state.finalize(operation, lambda: True)
            self.assertEqual(rehearsal_host._production_static_projector(config, release, digest, {})["sourceSha"], OLD_PROJECTOR)
            (release / "release.json").write_text(json.dumps({**info, "snapshotId": "snap:" + "c" * 64}))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "terminal operation"):
                rehearsal_host._production_static_projector(config, release, digest, {})

    def test_cms_refresh_uses_terminal_state_and_active_cms_identity(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            release = root / "content-1780000000000"
            release.mkdir()
            info = {"commit": OLD_PROJECTOR, "snapshotId": "snap:" + "a" * 64}
            state = {"status": "succeeded", "phase": "done", "switched": True, "releaseId": release.name}
            release_file = release / "release.json"
            state_file = root / "refresh-state.json"
            config = {"siteRefreshState": str(state_file)}
            release_file.write_text(json.dumps(info))
            state_file.write_text(json.dumps(state))
            environment = {"IKPK_INSTALLED_COMMIT": OLD_PROJECTOR}
            self.assertEqual(rehearsal_host._production_static_projector(config, release, "unused", environment),
                {"sourceSha": OLD_PROJECTOR, "snapshotId": info["snapshotId"],
                 "releaseMetadataSha256": sha(release_file.read_bytes())})
            state_file.write_text(json.dumps({**state, "commit": SOURCE}))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "disagrees"):
                rehearsal_host._production_static_projector(config, release, "unused", environment)
            release_file.write_text(json.dumps({**info, "commit": SOURCE}))
            state_file.write_text(json.dumps({**state, "commit": SOURCE}))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "disagrees"):
                rehearsal_host._production_static_projector(config, release, "unused", environment)


class CrossVersionPublicProjectionTests(unittest.TestCase):
    def capture_normalized_candidate(self, output_dir: Path, *, existing_og: bool = False) -> dict:
        seo = {"seo_title": "Заголовок", "seo_description": "Описание", "og_title": None,
               "og_description": None, "og_image": None, "noindex": False}
        def base(identifier, document_id, name, slug):
            return {"id": identifier, "documentId": document_id, "name": name, "slug": slug,
                    "legacy_id": slug, "createdAt": "2025-01-01T00:00:00Z",
                    "updatedAt": "2026-01-01T00:00:00Z", "publishedAt": "2026-01-01T00:00:00Z"}
        institute = {**base(1, "inst-doc", "Институт", "inst"), "shortName": "И", "description": "Описание",
                     "image": None, "order": 1, "seo": seo}
        group = {**base(1, "group-doc", "Программа", "group"), "description": "Описание", "image": None,
                 "institute": {"id": 1, "documentId": "inst-doc", "name": "Институт", "slug": "inst"},
                 "order": 1, "seo": seo}
        teacher = {**base(1, "teacher-doc", "Преподаватель", "teacher"), "photo": None, "bio": "Биография",
                   "order": 1, "trait": "teacher",
                   "institute": {"id": 1, "documentId": "inst-doc", "name": "Институт", "slug": "inst"}}
        seminar = {**base(1, "seminar-doc", "Семинар", "seminar"), "description": "Описание",
                   "full_text": "Подробно", "image": None, "duration": "1 день", "audience": None,
                   "content_format": "legacy", "content_section_anchors": None, "documents_state": None,
                   "documents": [], "training_registries": [], "nmo": None, "learning_mode": None,
                   "learning_plan": None, "recommendations": None,
                   "course_group": {"id": 1, "documentId": "group-doc", "legacy_id": "group", "slug": "group"},
                   "order": 1, "teachers": [{"id": 1, "documentId": "teacher-doc", "name": "Преподаватель",
                                               "slug": "teacher", "legacy_id": "teacher"}], "seo": seo}
        form_url = "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4"
        pages = [
            {**base(12, "oplata-doc", "Оплата", "oplata"), "title": "Оплата", "body": "Оплата обучения",
             "student_document_form_url": form_url, "center_phone": None, "manager_phone": None, "seo": seo},
            {**base(20, "about-doc", "О нас", "about"), "title": "О нас", "body": "О проекте",
             "student_document_form_url": None, "center_phone": None, "manager_phone": None, "seo": seo},
            {**base(2, "contacts-doc", "Контакты", "kontakty"), "title": "Контакты", "body": "Body",
             "center_phone": "+78125550101", "manager_phone": "+79815550202",
             "student_document_form_url": None, "seo": seo},
        ]
        for page in pages:
            page.pop("name", None)
        article_seo = ({**seo, "og_title": "Существующий OG заголовок",
                        "og_description": "Существующее описание OG"} if existing_og else seo)
        article = {**base(8, "article-doc", "Тестовая статья", "test"), "title": "Тестовая статья", "body": "Текст статьи",
                   "published_date": "2026-01-01T00:00:00Z", "image": None, "seo": article_seo}
        article.pop("name", None)
        collections = {"institutes": [institute], "course-groups": [group], "seminars": [seminar],
                       "teachers": [teacher], "articles": [article], "pages": pages}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                endpoint = urlsplit(self.path).path.rsplit("/", 1)[-1]
                rows = collections.get(endpoint, [])
                payload = json.dumps({"data": rows, "meta": {"pagination": {
                    "page": 1, "pageSize": 1000, "pageCount": 1, "total": len(rows)}}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            env = {**os.environ, "CMS_URL": f"http://127.0.0.1:{server.server_port}",
                   "CONTENT_SNAPSHOT_DIR": str(output_dir), "ASTRO_TELEMETRY_DISABLED": "1"}
            run = subprocess.run([str(operator.ROOT / "web/node_modules/.bin/tsx"),
                                  "scripts/capture-content-snapshot.ts"], cwd=operator.ROOT / "web",
                                 env=env, capture_output=True, text=True, timeout=90, check=False)
            self.assertEqual(run.returncode, 0, f"real CMS capture failed: {run.stderr[-2000:]}")
            return json.loads((output_dir / "snapshot.json").read_bytes())
        finally:
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()

    def test_real_capture_normalizes_null_og_and_preserves_form_url(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-real-capture-") as temporary:
            snapshot = self.capture_normalized_candidate(Path(temporary))
        types = snapshot["content"]["types"]
        contacts = next(row for row in types["static_pages"] if row["slug"] == "kontakty")
        self.assertIn("student_document_form_url", contacts)
        self.assertIsNone(contacts["student_document_form_url"])
        self.assertEqual(types["static_pages"][0]["student_document_form_url"],
                         "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4")
        self.assertNotIn("og_title", types["articles"][0])
        self.assertNotIn("og_description", types["articles"][0])

    def test_sealed_sqlite_projection_preserves_nullable_form_field_on_contacts(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-sqlite-capture-") as temporary:
            database = Path(temporary).resolve() / "capture.sqlite"
            schema_root = operator.ROOT / "cms/src"
            script = r"""
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const [helperPath,schemaRoot,databasePath]=process.argv.slice(1);
const {loadCaptureSchemas,readPublishedSqlite}=await import(pathToFileURL(helperPath));
const schemas=loadCaptureSchemas(schemaRoot), db=new DatabaseSync(databasePath);
const snake=s=>s.replace(/[A-Z]/g,c=>`_${c.toLowerCase()}`).replace(/([a-z])([0-9])/g,'$1_$2');
const scalar=new Set(['string','text','richtext','uid','enumeration','integer','biginteger','decimal','boolean','json','date','datetime']);
for(const [uid,schema] of Object.entries(schemas)){
 const attrs=Object.entries(schema.attributes).filter(([,a])=>scalar.has(a.type));
 const columns=attrs.map(([name,a])=>`"${snake(name)}" ${['integer','boolean','decimal'].includes(a.type)?'NUMERIC':'TEXT'}`);
 const system=uid.startsWith('api::')?', document_id TEXT, created_at TEXT, updated_at TEXT, published_at TEXT, created_by_id INTEGER, updated_by_id INTEGER, locale TEXT':'';
 db.exec(`CREATE TABLE "${schema.collectionName}" (id INTEGER PRIMARY KEY${system},${columns.length?` ${columns.join(',')}`:''})`);
 if(Object.values(schema.attributes).some(a=>a.type==='component')) db.exec(`CREATE TABLE "${schema.collectionName}_cmps" (id INTEGER PRIMARY KEY,entity_id INTEGER,cmp_id INTEGER,component_type TEXT,field TEXT,"order" REAL)`);
}
for(const [table,left,right,order] of [['course_groups_institute_lnk','course_group','institute','course_group'],['seminars_course_group_lnk','seminar','course_group','seminar'],['seminars_teachers_lnk','seminar','teacher','teacher'],['teachers_institute_lnk','teacher','institute',null],['schedule_entries_seminar_lnk','schedule_entry','seminar','schedule_entry'],['schedule_entries_teachers_lnk','schedule_entry','teacher','teacher'],['articles_categories_lnk','article','course_group','course_group'],
 ['pages_privacy_previous_edition_lnk','page','site_document',null],
 ['site_documents_active_version_lnk','site_document','site_document_version',null],
 ['site_document_versions_document_lnk','site_document_version','site_document','site_document_version'],
 ['components_organization_sections_documents_lnk','section','site_document','site_document']])
 db.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY,${left}_id INTEGER,${right}_id INTEGER${order?`,${order}_ord REAL`:''}${table==='seminars_teachers_lnk'?',seminar_ord REAL':''})`);
db.exec('CREATE TABLE files(id INTEGER PRIMARY KEY,document_id TEXT,url TEXT,alternative_text TEXT); CREATE TABLE files_related_mph(id INTEGER PRIMARY KEY,file_id INTEGER,related_id INTEGER,related_type TEXT,field TEXT,"order" REAL)');
db.prepare(`INSERT INTO pages(id,document_id,title,slug,body,legacy_id,center_phone,manager_phone,student_document_form_url,created_at,updated_at,published_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(1,'contacts','Контакты','kontakty','Body','kontakty','+78125550101','+79815550202',null,'2025-01-01','2026-01-01','2026-01-01');
db.prepare(`INSERT INTO pages(id,document_id,title,slug,body,legacy_id,center_phone,manager_phone,student_document_form_url,created_at,updated_at,published_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(2,'payment','Оплата','oplata','Body','oplata',null,null,'https://b24-cbqwqo.bitrix24site.ru/crm_form_test9/','2025-01-01','2026-01-01','2026-01-01');
db.close();
const value=readPublishedSqlite(databasePath,schemaRoot);
process.stdout.write(JSON.stringify(value.collections.pages));
"""
            result = subprocess.run(["node", "--input-type=module", "-e", script,
                str(operator.ROOT / "scripts/lib/server-capture-sqlite.mjs"), str(schema_root), str(database)],
                cwd=operator.ROOT, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        pages = json.loads(result.stdout)
        contacts = next(row for row in pages if row["slug"] == "kontakty")
        self.assertIn("student_document_form_url", contacts)
        self.assertIsNone(contacts["student_document_form_url"])

    def test_combined_og_admission_refuses_source_seo_image_not_exported_by_old_projector(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-og-source-negative-") as temporary:
            database_path = Path(temporary) / "source.sqlite"
            with sqlite3.connect(database_path) as database:
                database.execute("CREATE TABLE files_related_mph (related_type TEXT, field TEXT)")
                database.execute("INSERT INTO files_related_mph VALUES ('shared.seo','og_image')")
            with self.assertRaisesRegex(operator.Refusal, "contains an image hidden"):
                operator.require_no_unprojected_source_og_images(database_path.read_bytes())

    def test_outer_acceptance_consumes_host_proof_and_real_capture_projection(self):
        self._run_outer_acceptance_case(
            old_source="7f52340a55d71525c95c8bef0b4c0516885683d4",
            old_contract="6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
            old_schema="974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90")

    def test_post_og_source_outer_acceptance_preserves_existing_og_values(self):
        candidate_source = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        self._run_outer_acceptance_case(
            old_source="1684927fbeb4bf669d5beeffa1f863ca2015b2d0",
            old_contract="8b1ba2479a955bc8cf43ad75f7281068ef7d685157cfa1d3763e378db5c8ff57",
            old_schema="a4982acf217e8e2c5f46b9f2187c5195459e8b9342681d65526fb090ebbd832a",
            candidate_source=candidate_source, existing_og=True)

    def test_occurrence_and_form_outer_acceptance_requires_exact_joint_postimage(self):
        self._run_outer_acceptance_case(
            old_source="1684927fbeb4bf669d5beeffa1f863ca2015b2d0",
            old_contract="8b1ba2479a955bc8cf43ad75f7281068ef7d685157cfa1d3763e378db5c8ff57",
            old_schema="a4982acf217e8e2c5f46b9f2187c5195459e8b9342681d65526fb090ebbd832a",
            existing_og=True, occurrence=True)

    def test_post_form_occurrence_only_preserves_editor_url_and_other_content(self):
        self._run_outer_acceptance_case(
            old_source="b8f0760676b01e453a79e70c40483c2e8853ef7b",
            old_contract="de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
            old_schema="0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e",
            existing_og=True, occurrence=True, inherited_form=True)

    def _run_outer_acceptance_case(self, *, old_source: str, old_contract: str, old_schema: str,
                                   candidate_source: str = SOURCE, existing_og: bool = False, occurrence: bool = False,
                                   inherited_form: bool = False):
        operation = ("student-form-post-og-outer-acceptance-test" if existing_og
                     else "student-form-outer-acceptance-test")
        candidate_contract = "de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e"
        candidate_schema = "0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e"
        if occurrence:
            candidate_contract, candidate_schema = operator.REVIEWED_FORM_OCCURRENCE_CANDIDATE
        form_url = "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4"
        with tempfile.TemporaryDirectory(prefix="ikpk-form-outer-acceptance-") as temporary:
            root = Path(temporary).resolve()
            target = self.capture_normalized_candidate(root / "capture", existing_og=existing_og)
            types = target["content"]["types"]
            if occurrence:
                for identifier, online, city, zone in (
                    (1, True, None, "Europe/Moscow"),
                    (2, False, "Екатеринбург", "Asia/Yekaterinburg"),
                    (3, False, "Новосибирск", "Asia/Novosibirsk"),
                ):
                    types["schedule_entries"].append({"id": identifier, "documentId": f"event-{identifier}",
                        "isOnline": online, "city": city, "startAt": "2026-12-01T02:00:00.000Z",
                        "startTime": None, "startTimeOffset": None, "timeZone": zone})
            if existing_og:
                self.assertEqual(types["articles"][0]["og_title"], "Существующий OG заголовок")
                self.assertEqual(types["articles"][0]["og_description"], "Существующее описание OG")
            else:
                self.assertNotIn("og_title", types["articles"][0])
            self.assertEqual(next(row for row in types["static_pages"] if row["slug"] == "oplata")[
                "student_document_form_url"], form_url)

            if inherited_form:
                form_url = "https://b24-cbqwqo.bitrix24site.ru/crm_form_editor2/"
                next(row for row in types["static_pages"] if row["slug"] == "oplata")["student_document_form_url"] = form_url

            source_db, candidate_db = root / "source.sqlite", root / "candidate.sqlite"
            with sqlite3.connect(source_db) as db:
                db.executescript("""CREATE TABLE files_related_mph (id INTEGER PRIMARY KEY, file_id INTEGER,
                    related_id INTEGER, related_type TEXT, field TEXT, "order" REAL);
                    CREATE TABLE pages (id INTEGER PRIMARY KEY, document_id TEXT, title TEXT,
                    slug TEXT, legacy_id TEXT, body TEXT, published_at TEXT);
                    INSERT INTO pages VALUES (11,'oplata-doc','Оплата','oplata','oplata','Оплата обучения',NULL),
                    (12,'oplata-doc','Оплата','oplata','oplata','Оплата обучения','2026-01-01'),
                    (20,'about-doc','О нас','about','about','О проекте','2026-01-01'),
                    (2,'contacts-doc','Контакты','kontakty','kontakty','Body','2026-01-01');""")
            shutil.copyfile(source_db, candidate_db)
            with sqlite3.connect(candidate_db) as db:
                db.execute("ALTER TABLE pages ADD COLUMN student_document_form_url varchar(255)")
            cms_root = operator.ROOT / "cms"
            migration_path = cms_root / "database/migrations/data-steps/student-document-form.mjs"
            applied = subprocess.run(["node", "--input-type=module", "-e", """
import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url';
const [cms, migration, database] = process.argv.slice(1);
const Database=createRequire(`${cms}/package.json`)('better-sqlite3'); const {apply}=await import(pathToFileURL(migration));
const db=new Database(database); try { process.stdout.write(JSON.stringify(apply(db))); } finally { db.close(); }
""", str(cms_root), str(migration_path), str(candidate_db)], capture_output=True, check=True)
            ledger_result = json.loads(applied.stdout)
            if inherited_form:
                with sqlite3.connect(candidate_db) as db:
                    db.execute("UPDATE pages SET student_document_form_url=? WHERE slug='oplata' AND published_at IS NOT NULL", (form_url,))
                    db.execute("UPDATE pages SET student_document_form_url=NULL WHERE slug='oplata' AND published_at IS NULL")
                    db.execute("CREATE TABLE ikpk_data_migration_history (lineage_id,step_id,operation_id,payload_sha256,result_json,completed_at)")
                    db.execute("INSERT INTO ikpk_data_migration_history VALUES (?,?,?,?,?,?)",
                               (sha(b"lineage"), "student-document-form-v1", "form-release",
                                sha(migration_path.read_bytes()), json.dumps(ledger_result), "2026-11-28"))
                shutil.copyfile(candidate_db, source_db)
            source_digest, candidate_digest = sha(source_db.read_bytes()), sha(candidate_db.read_bytes())
            media_bytes = b'{"media": []}\n'
            media_digest = sha(media_bytes)
            capture = {"operationId": operation, "sourceSha": candidate_source, "profile": "production-static",
                "databaseSha256": candidate_digest, "schemaDigest": "9" * 64,
                "mediaManifestSha256": media_digest, "capturedAt": "2026-11-28T08:00:00.000Z",
                "runId": 7, "attempt": 2}
            capture_bytes = json.dumps(capture, sort_keys=True, separators=(",", ":")).encode()
            target["origin"]["capturedAt"] = capture["capturedAt"]
            target["referenceDate"] = capture["capturedAt"][:10]
            target["captureProof"] = {"version": 1, "method": "quiesced-sqlite-backup",
                "targetHost": "89.111.184.196", "siteUrl": "https://ikpk.su", "sourceSha": candidate_source,
                "runId": 7, "attempt": 2, "captureId": operation, "schemaDigest": capture["schemaDigest"],
                "databaseDigest": candidate_digest, "mediaManifestDigest": media_digest,
                "bundleDigest": sha(capture_bytes)}
            identity_module = operator.ROOT / "web/scripts/lib/content-snapshot.ts"
            with tempfile.TemporaryDirectory(prefix="ikpk-form-outer-identity-") as directory:
                Path(directory, "identity.mts").write_bytes(identity_module.read_bytes())
                identity = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e",
                    "import {contentFingerprint,snapshotId} from './identity.mts'; import {readFileSync} from 'node:fs'; const s=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(s.content); process.stdout.write(JSON.stringify({fingerprint,snapshotId:snapshotId({...s,fingerprint})}));"],
                    cwd=directory, input=json.dumps(target).encode(), capture_output=True, check=True)
            target.update(json.loads(identity.stdout))

            source_projection = copy.deepcopy(target)
            source_projection["fingerprint"] = "sha256:" + "a" * 64
            source_projection["snapshotId"] = "snap:verified-old"
            source_projection["referenceDate"] = "2026-11-27"
            source_projection["origin"]["capturedAt"] = "2026-11-27T08:00:00.000Z"
            source_projection["captureProof"] = {"version": 1, "method": "quiesced-sqlite-backup",
                "sourceSha": old_source, "captureId": operation, "runId": 7, "attempt": 2,
                "schemaDigest": "8" * 64, "databaseDigest": "7" * 64,
                "mediaManifestDigest": media_digest, "bundleDigest": "6" * 64}
            for page in source_projection["content"]["types"]["static_pages"]:
                if not inherited_form:
                    page.pop("student_document_form_url", None)

            if occurrence:
                source_projection["captureProof"] = {**target["captureProof"], "databaseDigest": source_digest,
                                                     "bundleDigest": "6" * 64, "schemaDigest": "8" * 64}
                for row in source_projection["content"]["types"]["schedule_entries"]:
                    for key in ("startTime", "startTimeOffset", "timeZone"):
                        del row[key]
            source_rows = [{"id": 11, "documentId": "oplata-doc", "published": False, "url": None},
                           {"id": 12, "documentId": "oplata-doc", "published": True, "url": None}]
            readback_keys = {"institutes":"institutes", "course_groups":"course-groups", "seminars":"seminars",
                "teachers":"teachers", "articles":"articles", "schedule_entries":"schedule-entries",
                "news":"news-items", "promotions":"promotions", "static_pages":"pages",
                "video_playlists":"video-playlists"}
            readback = {name: [{"id": row["id"], "documentId": row["documentId"]}
                               for row in types[kind]] for kind, name in readback_keys.items()}
            audit = {"pages": source_rows, "documentId": "oplata-doc",
                "stepSha256": "ca79bd56bd2e9b15a82d096f80bbb7d5842f148509be1f7828bea71119cd6182",
                "planSha256": sha(b"approved-migration-plan"), "lineageId": sha(b"lineage"),
                "sourceDatabaseSha256": source_digest, "candidateDatabaseSha256": candidate_digest,
                "ledgerResult": ledger_result}
            if inherited_form:
                audit["inheritedFormOperationId"] = "form-release"
                source_rows[1]["url"] = form_url
            if occurrence:
                audit["currentSteps"] = ["occurrence-start-time-v1"]
                if not inherited_form:
                    audit["currentSteps"].append("student-document-form-v1")
                audit["occurrenceStartTime"] = {"stepId": "occurrence-start-time-v1",
                    "stepSha256": "a571c7707ffff56151f3b2b4a458827b7c5a35a98498b7276564fb182c43cbe8",
                    "ledgerResult": {"updatedRows": 192}}
            source_bytes = source_db.read_bytes()
            source_digest = sha(source_bytes)
            empty_media = b'{"media": []}\n'
            backup_manifest = {"version": 1, "operationId": operation,
                "databaseSha256": source_digest, "postCheckpointLiveSha256": source_digest,
                "mediaManifestSha256": sha(empty_media), "media": []}
            backup_payload_buffer = io.BytesIO()
            with tarfile.open(fileobj=backup_payload_buffer, mode="w:") as archive:
                for name, payload in (("database.sqlite", source_bytes), ("media-manifest.json", empty_media),
                    ("manifest.json", json.dumps(backup_manifest, sort_keys=True).encode() + b"\n"),
                    ("media/placeholder", b"")):
                    member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                    archive.addfile(member, io.BytesIO(payload))
            backup_payload = backup_payload_buffer.getvalue()
            backup_digest = sha(backup_payload)
            backup_file = root / f"{operation}.tar"
            backup_file.write_bytes(backup_payload)
            backup_manifest = {"archiveSha256": backup_digest, "databaseSha256": source_digest,
                "postCheckpointLiveSha256": source_digest, "mediaManifestSha256": sha(empty_media)}
            binding = {"operationId": operation, "sourceCommit": candidate_source,
                "candidateDatabaseSha256": candidate_digest, "sourceDatabaseSha256": source_digest,
                "registrySha256": sha(b"[]"), "migrationPlanDigest": audit["planSha256"]}
            receipt = {"operationId": operation, "sourceCommitSha": candidate_source, "registryBinding": binding,
                "inheritedCohort": {"priorReceiptSha256": "5" * 64},
                "compositionAudit": {"mode": "inherited-cohort"}}
            source_root = root / "releases" / f"{candidate_source}-{operation}"
            artifact_root = rehearsal_host._cms_artifact_path(source_root, operation)
            receipt_path = artifact_root.parent / "receipt.json"
            receipt_path.parent.mkdir(parents=True)
            receipt_bytes = json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode()
            receipt_path.write_bytes(receipt_bytes)
            receipt_sha = sha(receipt_bytes)
            produced = rehearsal_host._student_document_form_attestation(audit, receipt_sha, readback)
            if occurrence:
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "set of fresh migration steps"):
                    rehearsal_host._student_document_form_attestation(
                        {**audit, "currentSteps": [*audit["currentSteps"], "another-step"]}, receipt_sha, readback)
            form = produced["studentDocumentForm"]
            if inherited_form:
                for change in ({"inheritedOperationId": "another-operation"}, {"lineageId": "f" * 64},
                               {"stepSha256": "f" * 64}, {"ledgerResult": {"updatedRows": 0}}):
                    with self.assertRaisesRegex(operator.Refusal, "inherited form ledger"):
                        operator._verify_inherited_form_ledger(source_bytes, {**form, **change})
            self.assertEqual(form["receiptSha256"], receipt_sha)
            fresh = {**produced,
                "backupArchiveSha256": backup_digest, "backupDatabaseSha256": source_digest,
                "backupMediaManifestSha256": sha(empty_media),
                "sourceLiveSha256": source_digest, "publicProjection": produced["publicProjection"],
                "targetProjection": rehearsal_host._production_target_projection(target, capture_bytes, media_bytes),
                "targetRegistryBase64": base64.b64encode(b"[]").decode()}
            selected = [{"record": "historical-cohort-intent", "sourceSha": candidate_source,
                "receiptSha256": receipt_sha, "binding": binding, "sourceLiveSha256": source_digest,
                "freshComposition": fresh},
                {"record": "historical-cohort-selected", "sourceSha": candidate_source,
                 "manifest": {**binding, "receiptSha256": receipt_sha}}]
            class State:
                def _operation_rows(self, _operation): return selected
            source_root.mkdir(parents=True, exist_ok=True)
            capture_path = source_root / ".staging193-rehearsal" / operation / "capture" / "manifest.json"
            capture_path.parent.mkdir(parents=True)
            capture_path.write_bytes(capture_bytes)
            capture_path.with_name("media-manifest.json").write_bytes(media_bytes)
            snapshot_path = source_root / "web/.snapshot/snapshot.json"
            snapshot_path.parent.mkdir(parents=True)
            snapshot_path.write_text(json.dumps(target), encoding="utf-8")
            config = {"profile": "production-paired", "releaseRoot": str(root / "releases")}
            with patch.object(rehearsal_host, "_backup_manifest", return_value=backup_manifest):
                host_proof = rehearsal_host._production_migration_static_proof(
                    config, State(), operation, candidate_source, snapshot_path, capture_path, "b" * 64)
            self.assertEqual(host_proof["composition"]["studentDocumentForm"], form)
            if inherited_form:
                self.assertEqual(host_proof["composition"]["mode"], "occurrence-start-time-after-form-v1")

            archive_bytes = io.BytesIO()
            with tarfile.open(fileobj=archive_bytes, mode="w:") as archive:
                for name, payload in (("snapshot/capture-manifest.json", capture_bytes),
                    ("snapshot/snapshot.json", json.dumps(target, sort_keys=True, separators=(",", ":")).encode()),
                    ("snapshot/production-migration-proof.json", json.dumps(host_proof, sort_keys=True,
                        separators=(",", ":")).encode())):
                    member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                    archive.addfile(member, io.BytesIO(payload))

            sidecar = {"operationId": operation, "sourceSha": candidate_source, "sha256": backup_digest,
                "runId": 7, "attempt": 2, "oldCmsSourceSha": old_source, "oldCmsSchemaSha256": old_schema,
                "oldProjectorSourceSha": old_source, "oldProjectorContractSha256": old_contract,
                "oldProjectorNodeVersion": "v22-test", "snapshotFingerprint": source_projection["fingerprint"]}
            def historical_projection(_payload, _source, _operation, _run, _attempt, _cms, _schema,
                                      *, projection_output, projector_sha=None):
                self.assertEqual(projector_sha, old_source)
                projection_output.write_text(json.dumps(source_projection), encoding="utf-8")
                return source_projection["fingerprint"]
            expected_debug = copy.deepcopy(source_projection)
            for row in expected_debug["content"]["types"]["static_pages"]:
                row["student_document_form_url"] = None
            next(row for row in expected_debug["content"]["types"]["static_pages"]
                 if row["slug"] == "oplata")["student_document_form_url"] = form_url
            self.assertEqual(expected_debug["content"]["types"]["static_pages"],
                             target["content"]["types"]["static_pages"])
            contract = lambda projector, schema: old_contract if projector == old_source else candidate_contract
            with patch.object(operator, "production_projector_contract", side_effect=contract), \
                 patch.object(operator, "production_projector_node_version", return_value="v22-test"), \
                 patch.object(operator, "production_paired_schema_from_commit", return_value=candidate_schema), \
                 patch.object(operator, "capture_bytes", return_value=identity_module.read_bytes()), \
                 patch.object(operator, "production_paired_backup_fingerprint", side_effect=historical_projection):
                operator.validate_production_content_acceptance(archive_bytes.getvalue(), "b" * 64,
                    target["fingerprint"], backup_file, sidecar, operation, candidate_source, ADMISSION)
                if existing_og:
                    mutations = (
                        ("og title", lambda value: value["content"]["types"]["articles"][0].update(
                            og_title="Подменённый OG заголовок")),
                        ("missing og description", lambda value: value["content"]["types"]["articles"][0].pop(
                            "og_description")),
                        ("new og image", lambda value: value["content"]["types"]["articles"][0].update(
                            og_image="/uploads/unapproved-og.png")),
                        ("og image alt", lambda value: value["content"]["types"]["articles"][0].update(
                            og_image_alt="Подменённый alt")),
                        ("media", lambda value: value["content"]["media"].append(
                            {"ref": "articles/test/og_image", "contentId": "sha256:" + "e" * 64})),
                        ("history", lambda value: value["content"].update(
                            historicalExceptions=[{"eventId": "unapproved"}])),
                    )
                    if occurrence:
                        mutations += (
                            ("unrelated capture identity", lambda v: v["captureProof"].update(captureId="other-operation")),
                            ("wrong zone", lambda v: v["content"]["types"]["schedule_entries"][1].update(timeZone="Europe/Moscow")),
                            ("invented clock", lambda v: v["content"]["types"]["schedule_entries"][0].update(startTime="00:00")),
                            ("invented offset", lambda v: v["content"]["types"]["schedule_entries"][0].update(startTimeOffset="+03:00")),
                            ("changed original date", lambda v: v["content"]["types"]["schedule_entries"][0].update(startAt="2027-01-01")),
                            ("missing clock", lambda v: v["content"]["types"]["schedule_entries"][0].pop("startTime")),
                            ("unrelated form", lambda v: v["content"]["types"]["static_pages"][0].update(student_document_form_url="https://example.org/")),
                        )
                    for label, mutate in mutations:
                        with self.subTest(post_og_mutation=label):
                            changed = copy.deepcopy(target)
                            mutate(changed)
                            with tempfile.TemporaryDirectory(prefix="ikpk-post-og-negative-identity-") as directory:
                                identity_path = Path(directory) / "identity.mts"
                                identity_path.write_bytes(identity_module.read_bytes())
                                changed_identity = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e",
                                    "import {contentFingerprint,snapshotId} from './identity.mts'; import {readFileSync} from 'node:fs'; const s=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(s.content); process.stdout.write(JSON.stringify({fingerprint,snapshotId:snapshotId({...s,fingerprint})}));"],
                                    cwd=directory, input=json.dumps(changed).encode(), capture_output=True, check=True)
                            changed.update(json.loads(changed_identity.stdout))
                            changed_proof = copy.deepcopy(host_proof)
                            changed_proof["composition"]["targetProjection"] = rehearsal_host._production_target_projection(
                                changed, capture_bytes, media_bytes)
                            changed_archive = io.BytesIO()
                            with tarfile.open(fileobj=changed_archive, mode="w:") as archive:
                                for name, payload in (
                                    ("snapshot/capture-manifest.json", capture_bytes),
                                    ("snapshot/snapshot.json", json.dumps(changed, sort_keys=True,
                                        separators=(",", ":")).encode()),
                                    ("snapshot/production-migration-proof.json", json.dumps(changed_proof, sort_keys=True,
                                        separators=(",", ":")).encode()),
                                ):
                                    member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                                    archive.addfile(member, io.BytesIO(payload))
                            with self.assertRaises(operator.Refusal):
                                operator.validate_production_content_acceptance(
                                    changed_archive.getvalue(), "b" * 64, changed["fingerprint"],
                                    backup_file, sidecar, operation, candidate_source, ADMISSION)

    def test_occurrence_transition_binds_candidate_projector_and_schema(self):
        # Independently measured immutable fixture; squash-only repositories do not
        # retain the feature commit in main. Do not assert future HEAD is this contract.
        candidate = "f73ab2579953cac1fbe819f5e488aceca40b832f"
        contract = "82544b71a785c8b8088e968d4c415c45f21b2b8d195d17cd5a3d4c7b63337c1c"
        schema = "ba8d40b4712b7fc2508b5645af112ed4613132974f913064f31063407e9535a0"
        old = "1684927fbeb4bf669d5beeffa1f863ca2015b2d0"
        backup = {"oldCmsSourceSha": old, "oldProjectorSourceSha": old,
                  "oldCmsSchemaSha256": "a4982acf217e8e2c5f46b9f2187c5195459e8b9342681d65526fb090ebbd832a"}
        original = operator.production_projector_contract
        def fixture(projector, source):
            return contract if (projector, source) == (candidate, candidate) else original(projector, source)
        with patch.object(operator, "production_projector_contract", side_effect=fixture), \
                patch.object(operator, "production_paired_schema_from_commit", return_value=schema):
            transition = operator.reviewed_post_og_student_form_transition(candidate, backup, occurrence=True)
            self.assertEqual(transition["candidateContract"], contract)
            self.assertEqual(transition["candidateSchema"], schema)
            self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, backup))
            with patch.object(operator, "production_paired_schema_from_commit", return_value="0" * 64):
                self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, backup, occurrence=True))
            with patch.object(operator, "production_projector_contract", side_effect=lambda p, s:
                              "0" * 64 if p == candidate else original(p, s)):
                self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, backup, occurrence=True))

    def test_occurrence_only_refuses_a_different_fenced_cms_or_static_source(self):
        old = "b8f0760676b01e453a79e70c40483c2e8853ef7b"
        root = Path("/opt/ikpk-cms/releases")
        baseline = {"cmsPath": str(root / (old + "-form-release") / "cms-artifact"), "staticProjector": {"sourceSha": old}}
        rehearsal_host._require_post_form_baseline(baseline, root)
        for wrong in ({"cmsPath": str(root / ("f" * 40 + "-form-release"))},
                      {"staticProjector": {"sourceSha": "f" * 40}}, {"staticProjector": {}}):
            with self.assertRaises(rehearsal_host.HostFailure):
                rehearsal_host._require_post_form_baseline({**baseline, **wrong}, root)

    def test_post_form_release_requires_exact_source_and_projector(self):
        # The paired rehearsal captured these Git trees before the feature was merged.
        candidate = "512145738d258a4a7494b52f5407bd9305f00e89"
        old = "b8f0760676b01e453a79e70c40483c2e8853ef7b"
        contracts = {
            (old, old): "de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
            (candidate, candidate): "82544b71a785c8b8088e968d4c415c45f21b2b8d195d17cd5a3d4c7b63337c1c",
        }
        candidate_schema = "ba8d40b4712b7fc2508b5645af112ed4613132974f913064f31063407e9535a0"
        backup = {"oldCmsSourceSha": old, "oldProjectorSourceSha": old,
                  "oldCmsSchemaSha256": "0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e"}

        def accepted(source):
            return operator.reviewed_post_og_student_form_transition(candidate, source, occurrence=True, inherited_form=True)

        with patch.object(operator, "production_projector_contract", side_effect=lambda p, s: contracts[p, s]), \
                patch.object(operator, "production_paired_schema_from_commit", return_value=candidate_schema):
            self.assertEqual(accepted(backup), {
                "oldContract": contracts[old, old], "candidateContract": contracts[candidate, candidate],
                "candidateSchema": candidate_schema,
            })
            for field in backup:
                self.assertIsNone(accepted({**backup, field: "0" * len(backup[field])}))
            for pair in contracts:
                with patch.dict(contracts, {pair: "0" * 64}):
                    self.assertIsNone(accepted(backup))
            with patch.object(operator, "production_paired_schema_from_commit", return_value="0" * 64):
                self.assertIsNone(accepted(backup))

    def test_occurrence_ledger_requires_exact_payload_and_count(self):
        accepted = {"stepId": "occurrence-start-time-v1",
                    "stepSha256": rehearsal_host.OCCURRENCE_STEP_SHA256, "ledgerResult": {"updatedRows": 192}}
        self.assertTrue(rehearsal_host._reviewed_occurrence_ledger(accepted))
        for alt in ({"stepId": "other"}, {"stepSha256": "f" * 64}, {"ledgerResult": {"updatedRows": 191}},
                    {"ledgerResult": {"updatedRows": 192.0}}, {"ledgerResult": {"updatedRows": 192, "other": 1}}):
            self.assertFalse(rehearsal_host._reviewed_occurrence_ledger({**accepted, **alt}))

    def test_post_og_form_transition_is_bound_to_exact_source_schema_and_projector(self):
        candidate = "16b02f8fc30f4ab5aaa690f4bf4afe906c6680dd"
        backup = {"oldCmsSourceSha": "1684927fbeb4bf669d5beeffa1f863ca2015b2d0",
                  "oldProjectorSourceSha": "1684927fbeb4bf669d5beeffa1f863ca2015b2d0",
                  "oldCmsSchemaSha256": "a4982acf217e8e2c5f46b9f2187c5195459e8b9342681d65526fb090ebbd832a"}
        transition = operator.reviewed_post_og_student_form_transition(candidate, backup)
        self.assertEqual(transition, {
            "oldContract": "8b1ba2479a955bc8cf43ad75f7281068ef7d685157cfa1d3763e378db5c8ff57",
            "candidateContract": "de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
            "candidateSchema": "0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e"})
        for changed in (
            {**backup, "oldCmsSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4"},
            {**backup, "oldProjectorSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4"},
            {**backup, "oldCmsSchemaSha256": "974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90"},
        ):
            self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, changed))
        with patch.object(operator, "production_projector_contract", side_effect=lambda p, s:
                          "8b1ba2479a955bc8cf43ad75f7281068ef7d685157cfa1d3763e378db5c8ff57"
                          if p == backup["oldProjectorSourceSha"] else "0" * 64):
            self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, backup))
        with patch.object(operator, "production_paired_schema_from_commit", return_value="0" * 64):
            self.assertIsNone(operator.reviewed_post_og_student_form_transition(candidate, backup))

    def test_production_pre_og_source_has_only_the_exact_combined_candidate_pair(self):
        candidate = "16b02f8fc30f4ab5aaa690f4bf4afe906c6680dd"
        self.assertRegex(candidate, r"^[a-f0-9]{40}$")
        candidate_contract = operator.production_projector_contract(candidate, candidate)
        self.assertEqual(candidate_contract,
                         "de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e")
        with tempfile.TemporaryDirectory(prefix="ikpk-current-candidate-schema-") as directory:
            candidate_schema = operator.production_paired_schema_from_commit(
                candidate, Path(directory) / "schema")
        self.assertEqual(candidate_schema,
                         "0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e")
        old = {"oldCmsSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4",
               "oldProjectorSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4",
               "oldCmsSchemaSha256": "974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90"}
        production_contract = operator.production_projector_contract

        def contract_for_available_candidate(projector_sha, source_sha):
            if projector_sha == old["oldProjectorSourceSha"]:
                # The old source is a reviewed fixture tuple; its Git object is
                # intentionally not required in shallow PR checkouts.
                return "6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc"
            return production_contract(projector_sha, source_sha)

        with patch.object(operator, "production_projector_contract", side_effect=contract_for_available_candidate):
            transition = operator.reviewed_og_transition(candidate, old)
        self.assertEqual(transition, {
            "oldContract": "6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
            "candidateContract": candidate_contract,
            "candidateSchema": candidate_schema})
        altered = {**old, "oldCmsSchemaSha256": "0" * 64}
        self.assertIsNone(operator.reviewed_og_transition(candidate, altered))

    def test_production_pre_og_transition_rejects_an_unreviewed_candidate_contract(self):
        candidate = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        old = {"oldCmsSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4",
               "oldProjectorSourceSha": "7f52340a55d71525c95c8bef0b4c0516885683d4",
               "oldCmsSchemaSha256": "974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90"}
        with patch.object(operator, "production_projector_contract", return_value="0" * 64):
            self.assertIsNone(operator.reviewed_og_transition(candidate, old))

    def test_only_a_book_ledger_owned_by_current_operation_triggers_seed_proof(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-book-current-ledger-") as temporary:
            database = Path(temporary) / "candidate.sqlite"
            with sqlite3.connect(database) as db:
                db.execute("CREATE TABLE ikpk_data_migration_history (step_id TEXT, operation_id TEXT)")
                db.execute("INSERT INTO ikpk_data_migration_history VALUES (?,?)",
                           ("book-seller-page-v1", "previous-operation"))
            self.assertFalse(rehearsal_host._book_seller_step_current(database, "next-operation"))
            with sqlite3.connect(database) as db:
                db.execute("UPDATE ikpk_data_migration_history SET operation_id='next-operation'")
            self.assertTrue(rehearsal_host._book_seller_step_current(database, "next-operation"))
    def test_student_document_form_requires_a_durable_current_operation_ledger_row(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-current-ledger-") as temporary:
            database = Path(temporary) / "candidate.sqlite"
            with sqlite3.connect(database) as db:
                db.execute("CREATE TABLE ikpk_data_migration_history (step_id TEXT, operation_id TEXT)")
                db.execute("INSERT INTO ikpk_data_migration_history VALUES (?,?)",
                           ("student-document-form-v1", "previous-operation"))
            self.assertFalse(rehearsal_host._content_step_current(database, "next-operation", "student-document-form-v1"))
            with sqlite3.connect(database) as db:
                db.execute("UPDATE ikpk_data_migration_history SET operation_id='next-operation'")
            self.assertTrue(rehearsal_host._content_step_current(database, "next-operation", "student-document-form-v1"))

    def test_student_form_host_attestation_is_bound_to_inherited_production_receipt(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-static-proof-") as temporary:
            root = Path(temporary).resolve()
            source_root = root / "candidate"; source_root.mkdir()
            operation = "student-form-proof-operation"
            source_sha = SOURCE
            binding = {"operationId": operation, "sourceCommit": source_sha,
                "candidateDatabaseSha256": "a" * 64, "sourceDatabaseSha256": "b" * 64,
                "registrySha256": "c" * 64, "migrationPlanDigest": "d" * 64}
            receipt_path = rehearsal_host._cms_artifact_path(source_root, operation).parent / "receipt.json"
            receipt_path.parent.mkdir(parents=True)
            receipt_document = {"operationId": operation, "sourceCommitSha": source_sha,
                "registryBinding": binding, "inheritedCohort": {"priorReceiptSha256": "f" * 64},
                "compositionAudit": {"mode": "inherited-cohort"}}
            receipt_bytes = json.dumps(receipt_document, sort_keys=True, separators=(",", ":")).encode()
            receipt_path.write_bytes(receipt_bytes)
            receipt_sha = sha(receipt_bytes)
            media_bytes = json.dumps({"media": []}, sort_keys=True, separators=(",", ":")).encode()
            capture = {"operationId": operation, "sourceSha": source_sha, "profile": "production-static",
                "databaseSha256": binding["candidateDatabaseSha256"], "schemaDigest": "1" * 64,
                "mediaManifestSha256": sha(media_bytes), "capturedAt": "2026-11-28T08:00:00.000Z",
                "runId": 7, "attempt": 2}
            capture_bytes = json.dumps(capture, sort_keys=True, separators=(",", ":")).encode()
            capture_path = source_root / ".staging193-rehearsal" / operation / "capture" / "manifest.json"
            capture_path.parent.mkdir(parents=True); capture_path.write_bytes(capture_bytes)
            capture_path.with_name("media-manifest.json").write_bytes(media_bytes)
            snapshot = {"fingerprint": "sha256:" + "2" * 64,
                "content": {"types": {"static_pages": []}, "media": []},
                "captureProof": {"databaseDigest": capture["databaseSha256"],
                    "schemaDigest": capture["schemaDigest"], "mediaManifestDigest": capture["mediaManifestSha256"],
                    "bundleDigest": sha(capture_bytes)}}
            snapshot_path = source_root / "web/.snapshot/snapshot.json"
            snapshot_path.parent.mkdir(parents=True); snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")
            form = {"version": 1, "stepId": "student-document-form-v1",
                "stepSha256": "3" * 64, "planSha256": binding["migrationPlanDigest"],
                "receiptSha256": receipt_sha, "lineageId": "4" * 64,
                "sourceDatabaseSha256": binding["sourceDatabaseSha256"],
                "candidateDatabaseSha256": binding["candidateDatabaseSha256"],
                "ledgerResult": {"updatedRows": 2}, "documentId": "oplata-doc", "pages": []}
            fresh = {"mode": "student-document-form-v1", "studentDocumentForm": form,
                "backupArchiveSha256": "5" * 64, "backupDatabaseSha256": "6" * 64,
                "backupMediaManifestSha256": "7" * 64,
                "sourceLiveSha256": "8" * 64,
                "publicProjection": {"version": 1},
                "targetProjection": rehearsal_host._production_target_projection(snapshot, capture_bytes, media_bytes)}
            rows = [
                {"record": "historical-cohort-intent", "sourceSha": source_sha, "receiptSha256": receipt_sha,
                 "binding": binding, "sourceLiveSha256": "8" * 64, "freshComposition": fresh},
                {"record": "historical-cohort-selected", "sourceSha": source_sha,
                 "manifest": {**binding, "receiptSha256": receipt_sha}},
            ]
            class State:
                def _operation_rows(self, _operation): return rows
            config = {"profile": "production-paired"}
            backup = {"archiveSha256": "5" * 64, "databaseSha256": "6" * 64,
                "postCheckpointLiveSha256": "8" * 64, "mediaManifestSha256": "7" * 64}
            with patch.object(rehearsal_host, "_candidate_root", return_value=source_root), \
                 patch.object(rehearsal_host, "_backup_manifest", return_value=backup):
                proof = rehearsal_host._production_migration_static_proof(
                    config, State(), operation, source_sha, snapshot_path, capture_path, "9" * 64)
            self.assertEqual(proof["composition"]["mode"], "student-document-form-v1")
            self.assertEqual(proof["composition"]["studentDocumentForm"], form)
            self.assertEqual(proof["composition"]["sourceLiveSha256"], "8" * 64)
            mutations = (
                ("plan digest", lambda value: value.update(planSha256="0" * 64)),
                ("receipt digest", lambda value: value.update(receiptSha256="0" * 64)),
                ("candidate digest", lambda value: value.update(candidateDatabaseSha256="0" * 64)),
                ("source digest", lambda value: value.update(sourceDatabaseSha256="0" * 64)),
                ("lineage", lambda value: value.update(lineageId="invalid")),
                ("ledger result", lambda value: value.update(ledgerResult={"updatedRows": 3})),
            )
            for name, mutate in mutations:
                with self.subTest(mutation=name):
                    rows[0]["freshComposition"] = copy.deepcopy(fresh)
                    mutate(rows[0]["freshComposition"]["studentDocumentForm"])
                    with patch.object(rehearsal_host, "_candidate_root", return_value=source_root), \
                         patch.object(rehearsal_host, "_backup_manifest", return_value=backup), \
                         self.assertRaises(rehearsal_host.HostFailure):
                        rehearsal_host._production_migration_static_proof(
                            config, State(), operation, source_sha, snapshot_path, capture_path, "9" * 64)

    def test_real_migration_producer_output_flows_to_snapshot_consumer(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-form-producer-consumer-") as temporary:
            root = Path(temporary)
            source_db, candidate_db = root / "source.sqlite", root / "candidate.sqlite"
            with sqlite3.connect(source_db) as db:
                db.executescript("""CREATE TABLE pages (id INTEGER PRIMARY KEY, document_id TEXT, title TEXT,
                    slug TEXT, legacy_id TEXT, body TEXT, published_at TEXT);
                    INSERT INTO pages VALUES (11,'oplata-doc','Оплата','oplata','oplata','Body',NULL),
                    (12,'oplata-doc','Оплата','oplata','oplata','Body','2026-01-01'),
                    (20,'about-doc','About','about','about','About','2026-01-01');""")
            import shutil
            shutil.copyfile(source_db, candidate_db)
            with sqlite3.connect(candidate_db) as db:
                db.execute("ALTER TABLE pages ADD COLUMN student_document_form_url varchar(255)")
            cms_root = operator.ROOT / "cms"
            module_path = cms_root / "database/migrations/data-steps/student-document-form.mjs"
            result = subprocess.run(["node", "--input-type=module", "-e", """
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const [cms, migration, database] = process.argv.slice(1);
const Database=createRequire(`${cms}/package.json`)('better-sqlite3');
const {apply}=await import(pathToFileURL(migration));
const db=new Database(database);
try { process.stdout.write(JSON.stringify(apply(db))); } finally { db.close(); }
""", str(cms_root), str(module_path), str(candidate_db)], capture_output=True, check=True)
            ledger_result = json.loads(result.stdout)
            plan_bytes = (cms_root / "database/migrations/plan.json").read_bytes()
            plan = json.loads(plan_bytes)
            step = next(row for row in plan["steps"] if row["id"] == "student-document-form-v1")
            source_sha, candidate_sha = sha(source_db.read_bytes()), sha(candidate_db.read_bytes())
            with sqlite3.connect(source_db) as db:
                source_rows = [{"id": row[0], "documentId": row[1], "published": row[2] is not None, "url": None}
                    for row in db.execute("SELECT id,document_id,published_at FROM pages WHERE slug='oplata' ORDER BY id")]
            with sqlite3.connect(candidate_db) as db:
                public_pages = [{"id": row[0], "documentId": row[1]}
                    for row in db.execute("SELECT id,document_id FROM pages WHERE published_at IS NOT NULL ORDER BY id")]
                form_url = db.execute("SELECT student_document_form_url FROM pages WHERE id=12").fetchone()[0]
                other_url = db.execute("SELECT student_document_form_url FROM pages WHERE id=20").fetchone()[0]
            self.assertEqual(ledger_result, {"updatedRows": 2})
            self.assertIsNone(other_url)
            readback = {name: [] for name in ("institutes", "course-groups", "seminars", "teachers", "articles",
                "schedule-entries", "news-items", "promotions", "video-playlists")}
            readback["pages"] = public_pages
            audit = {"pages": source_rows, "documentId": "oplata-doc", "stepSha256": step["sha256"],
                "planSha256": sha(plan_bytes), "lineageId": sha(b"lineage"),
                "sourceDatabaseSha256": source_sha, "candidateDatabaseSha256": candidate_sha,
                "ledgerResult": ledger_result}
            produced = rehearsal_host._student_document_form_attestation(audit, sha(b"receipt"), readback)
            proof = produced["studentDocumentForm"]
            self.assertEqual([row["documentId"] for row in proof["pages"]], ["oplata-doc", "oplata-doc"])
            self.assertEqual(form_url, "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4")
            types = {"static_pages": [
                {"id": 12, "documentId": "oplata-doc", "slug": "oplata", "legacy_id": "oplata", "title": "Оплата", "body_html": "Body"},
                {"id": 20, "documentId": "about-doc", "slug": "about", "legacy_id": "about", "title": "About", "body_html": "About"}],
                "articles": [], "course_groups": [], "seminars": [], "teachers": [], "institutes": [],
                "schedule_entries": [], "news": [], "promotions": [], "video_playlists": []}
            original = {"contractVersion": 2, "snapshotId": "old", "fingerprint": "sha256:" + "0" * 64,
                "referenceDate": "2026-11-28", "origin": {"sourceSha": SOURCE, "capturedAt": "2026-11-28T08:00:00.000Z"},
                "captureProof": {"databaseDigest": "old", "schemaDigest": "old", "bundleDigest": "old"},
                "content": {"types": types, "media": []}}
            target = copy.deepcopy(original)
            target["content"]["types"]["static_pages"][0]["student_document_form_url"] = form_url
            target["content"]["types"]["static_pages"][1]["student_document_form_url"] = None
            target["captureProof"] = {"databaseDigest": "new", "schemaDigest": "schema", "bundleDigest": "bundle"}
            target["origin"]["capturedAt"] = "2026-11-28T08:01:00.000Z"
            module = operator.ROOT / "web/scripts/lib/content-snapshot.ts"
            with tempfile.TemporaryDirectory(prefix="ikpk-form-endpoint-identity-") as directory:
                Path(directory, "identity.mts").write_bytes(module.read_bytes())
                script = """
import {contentFingerprint,snapshotId} from './identity.mts'; import {readFileSync} from 'node:fs';
const value=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(value.content);
process.stdout.write(JSON.stringify({fingerprint,snapshotId:snapshotId({...value,fingerprint})}));
"""
                identity = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                    cwd=directory, input=json.dumps(target).encode(), capture_output=True, check=True)
            target.update(json.loads(identity.stdout))
            reviewed = {"version": 1, "documentIds": produced["publicProjection"]["documentIds"],
                "schedule": produced["publicProjection"]["schedule"], "seminars": produced["publicProjection"]["seminars"]}
            source_snapshot = copy.deepcopy(original)
            projector_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
            operator.validate_migrated_public_projection(source_snapshot, target, reviewed,
                student_document_form=proof, projector_sha=projector_sha, captured_at="2026-11-28T08:01:00.000Z")

    def test_inherited_book_seed_allows_only_exact_backup_derived_page(self):
        kinds = ("institutes", "course_groups", "seminars", "teachers", "articles",
                 "schedule_entries", "news", "promotions", "static_pages", "video_playlists")
        original = {
            "contractVersion": 2, "fingerprint": "sha256:" + "1" * 64, "snapshotId": "snap:old",
            "referenceDate": "2026-11-26", "origin": {"kind": "server-db", "sourceId": "verified", "capturedAt": "2026-11-26T00:00:00.000Z"},
            "sourcePolicy": "production-static", "sourceAge": "source-bound", "skippedUploads": [],
            "captureProof": {"databaseDigest": "old", "schemaDigest": "old", "bundleDigest": "old"},
            "content": {"types": {kind: [] for kind in kinds}, "media": []},
        }
        original["content"]["types"]["seminars"] = [
            {"id": 3, "documentId": "seminar-3", "name": "Preserved seminar"}]
        original["content"]["types"]["schedule_entries"] = [
            {"id": 4, "documentId": "entry-4", "startAt": "2027-02-10T10:00:00.000Z",
             "endAt": "2027-02-10T11:00:00.000Z"}]
        original["content"]["historicalExceptions"] = [{"recordFingerprint": f"sha256:{index:064x}"}
                                                       for index in range(1, 7)]
        target = copy.deepcopy(original)
        target["contractVersion"] = 2
        reviewed = {
            "version": 1, "documentIds": {kind: {} for kind in kinds},
            "schedule": {"4": {}}, "seminars": {"3": {}},
        }
        reviewed["documentIds"]["seminars"]["3"] = "seminar-3"
        reviewed["documentIds"]["schedule_entries"]["4"] = "entry-4"
        with tempfile.NamedTemporaryFile(suffix=".sqlite") as source:
            db = sqlite3.connect(source.name)
            db.execute("CREATE TABLE pages(id INTEGER PRIMARY KEY)")
            db.executemany("INSERT INTO pages(id) VALUES (?)", [(4,), (7,)])
            db.commit()
            db.close()
            source_bytes = Path(source.name).read_bytes()
        # These are independent valid SQLite serializations of the same logical
        # source. The runner receipt can hash one serialization while the
        # off-host TAR contains another and the checkpointed live file a third.
        with tempfile.TemporaryDirectory(prefix="ikpk-book-sqlite-serializations-") as directory:
            source_path = Path(directory) / "source.sqlite"
            archive_path = Path(directory) / "archive.sqlite"
            live_path = Path(directory) / "live.sqlite"
            source_path.write_bytes(source_bytes)
            source_db = sqlite3.connect(source_path)
            archive_db = sqlite3.connect(archive_path)
            source_db.backup(archive_db)
            archive_db.close()
            source_db.execute("VACUUM INTO ?", (str(live_path),))
            source_db.close()
            archive_database_bytes = archive_path.read_bytes()
            post_checkpoint_live_sha = sha(live_path.read_bytes())
            self.assertEqual(sha(source_bytes), sha(source_path.read_bytes()))
            self.assertNotEqual(sha(source_bytes), sha(archive_database_bytes))
            self.assertNotEqual(sha(source_bytes), post_checkpoint_live_sha)
            self.assertNotEqual(sha(archive_database_bytes), post_checkpoint_live_sha)
            for path in (source_path, archive_path, live_path):
                with sqlite3.connect(path) as db:
                    self.assertEqual(db.execute("SELECT id FROM pages ORDER BY id").fetchall(), [(4,), (7,)])
        seed_document = "cd7f96fcf41b4721214e6c36"
        seed = {
            "version": 1, "stepId": "book-seller-page-v1", "stepSha256": "a" * 64,
            "sourceMaxPageId": 7,
            "ledgerResult": {"createdPages": 2, "createdSeoComponents": 2, "createdPageLinks": 2},
        }
        reviewed["documentIds"]["static_pages"]["9"] = seed_document
        target["content"]["types"]["static_pages"].append({
            "id": 9, "documentId": seed_document,
            "createdAt": "2026-11-27T08:00:00.000Z", "updatedAt": "2026-11-27T08:00:00.001Z",
            "publishedAt": "2026-11-27T08:00:00.001Z",
            "title": "Книги и учебные материалы", "slug": "knigi-i-uchebnye-materialy",
            "legacy_id": "knigi-i-uchebnye-materialy", "legacy_url": "/knigi-i-uchebnye-materialy",
            "body_html": "Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.",
            "body_text": "Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.",
            "seo_title": "Книги и учебные материалы — ИКПК",
            "seo_description": "Книжные новинки издательского дома ИКПК, акции и ссылки на площадки продавца.",
        })
        captured_at = "2026-11-27T08:00:00.000Z"
        target["referenceDate"] = "2026-11-27"
        target["origin"]["capturedAt"] = captured_at
        target["captureProof"] = {"databaseDigest": "candidate", "schemaDigest": "schema", "bundleDigest": "capture"}
        module = operator.ROOT / "web/scripts/lib/content-snapshot.ts"
        identity_script = """
import {contentFingerprint, snapshotId} from './identity.mts';
import {readFileSync} from 'node:fs';
const snapshot = JSON.parse(readFileSync(0, 'utf8'));
const fingerprint = contentFingerprint(snapshot.content);
process.stdout.write(JSON.stringify({fingerprint, snapshotId: snapshotId({...snapshot, fingerprint})}));
"""
        with tempfile.TemporaryDirectory(prefix="ikpk-book-test-identity-") as directory:
            Path(directory, "identity.mts").write_bytes(module.read_bytes())
            completed = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", identity_script],
                                       cwd=directory, input=json.dumps(target).encode(), capture_output=True, check=True)
        target.update(json.loads(completed.stdout))
        source_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        operator.validate_migrated_public_projection(
            original, target, reviewed, book_seller_seed=seed, source_database_bytes=source_bytes,
            projector_sha=source_sha, captured_at=captured_at)
        # Exercise the complete off-host proof consumer with the real minimal
        # backup TAR and sidecar format (which deliberately has no DB hash field).
        source_database_bytes = archive_database_bytes
        media_bytes = b'{"media": []}\n'
        source_manifest = {
            "version": 1, "operationId": OPERATION, "databaseSha256": sha(source_database_bytes),
            "postCheckpointLiveSha256": post_checkpoint_live_sha,
            "mediaManifestSha256": sha(media_bytes), "media": [],
        }
        archive_buffer = io.BytesIO()
        with tarfile.open(fileobj=archive_buffer, mode="w:") as archive:
            for name, payload in (("database.sqlite", source_database_bytes), ("media-manifest.json", media_bytes),
                                  ("manifest.json", json.dumps(source_manifest, sort_keys=True).encode() + b"\n"),
                                  ("media/placeholder", b"x")):
                member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                archive.addfile(member, io.BytesIO(payload))
        backup_bytes = archive_buffer.getvalue()
        backup_digest = sha(backup_bytes)
        backup_dir = Path(tempfile.mkdtemp(prefix="ikpk-book-proof-backup-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(backup_dir))
        backup_path = backup_dir / f"{OPERATION}.tar"
        backup_path.write_bytes(backup_bytes)
        backup_sidecar = {
            "operationId": OPERATION, "sourceSha": SOURCE, "sha256": backup_digest,
            "runId": ADMISSION["runId"], "attempt": ADMISSION["attempt"],
            "oldCmsSourceSha": OLD_CMS, "oldCmsSchemaSha256": "b" * 64,
            "oldProjectorSourceSha": OLD_PROJECTOR, "oldProjectorNodeVersion": "v22-test",
            "oldProjectorContractSha256": "c" * 64,
            "snapshotFingerprint": "sha256:" + "e" * 64,
        }
        capture = {
            "operationId": OPERATION, "sourceSha": SOURCE, "profile": "production-static",
            "databaseSha256": "f" * 64, "schemaDigest": "d" * 64,
            "mediaManifestSha256": source_manifest["mediaManifestSha256"],
            "capturedAt": captured_at, "runId": ADMISSION["runId"], "attempt": ADMISSION["attempt"],
        }
        capture_bytes = json.dumps(capture, sort_keys=True, separators=(",", ":")).encode()
        target["captureProof"] = {
            "captureId": OPERATION, "databaseDigest": capture["databaseSha256"],
            "schemaDigest": capture["schemaDigest"], "mediaManifestDigest": capture["mediaManifestSha256"],
            "bundleDigest": sha(capture_bytes),
        }
        with tempfile.TemporaryDirectory(prefix="ikpk-book-host-proof-") as host_temporary:
            host_root = Path(host_temporary).resolve()
            release_root = host_root / "releases"; release_root.mkdir()
            config = {"profile": "production-paired", "releaseRoot": str(release_root)}
            source_root = release_root / f"{SOURCE}-{OPERATION}"
            capture_path = source_root / ".staging193-rehearsal" / OPERATION / "capture/manifest.json"
            capture_path.parent.mkdir(parents=True)
            capture_path.write_bytes(capture_bytes)
            capture_path.with_name("media-manifest.json").write_bytes(media_bytes)
            snapshot_path = source_root / "web/.snapshot/snapshot.json"
            snapshot_path.parent.mkdir(parents=True)
            snapshot_path.write_text(json.dumps(target), encoding="utf-8")
            binding = {
                "operationId": OPERATION, "sourceCommit": SOURCE,
                "candidateDatabaseSha256": capture["databaseSha256"],
                "sourceDatabaseSha256": sha(source_bytes),
                "registrySha256": sha(b"[]"), "migrationPlanDigest": "7" * 64,
            }
            receipt = {
                "operationId": OPERATION, "sourceCommitSha": SOURCE, "registryBinding": binding,
                "inheritedCohort": {"priorReceiptSha256": "6" * 64},
                "compositionAudit": {"mode": "inherited-cohort"},
            }
            receipt_path = rehearsal_host._cms_artifact_path(source_root, OPERATION).parent / "receipt.json"
            receipt_path.parent.mkdir(parents=True)
            receipt_bytes = json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode()
            receipt_path.write_bytes(receipt_bytes)
            receipt_digest = sha(receipt_bytes)
            fresh = {
                "mode": "book-seller-seed-v1",
                "bookSellerSeed": {
                    **seed, "receiptSha256": receipt_digest, "planSha256": binding["migrationPlanDigest"],
                    "sourceDatabaseSha256": binding["sourceDatabaseSha256"],
                    "candidateDatabaseSha256": binding["candidateDatabaseSha256"],
                    "lineageId": "5" * 64,
                },
                "backupArchiveSha256": backup_digest,
                "backupDatabaseSha256": source_manifest["databaseSha256"],
                "backupMediaManifestSha256": source_manifest["mediaManifestSha256"],
                "publicProjection": reviewed,
                "targetProjection": rehearsal_host._production_target_projection(
                    target, capture_bytes, media_bytes),
                "targetRegistryBase64": base64.b64encode(b"[]").decode(),
            }
            binding["candidateDatabaseSha256"] = capture["databaseSha256"]
            rows = [
                {"record": "historical-cohort-intent", "sourceSha": SOURCE,
                 "receiptSha256": receipt_digest, "binding": binding,
                 "sourceLiveSha256": source_manifest["postCheckpointLiveSha256"],
                 "freshComposition": fresh},
                {"record": "historical-cohort-selected", "sourceSha": SOURCE,
                 "manifest": {**binding, "receiptSha256": receipt_digest}},
            ]
            class State:
                def _operation_rows(self, _operation): return rows
            host_backup = {
                "archiveSha256": backup_digest, "databaseSha256": source_manifest["databaseSha256"],
                "postCheckpointLiveSha256": source_manifest["postCheckpointLiveSha256"],
                "mediaManifestSha256": source_manifest["mediaManifestSha256"],
            }
            with patch.object(rehearsal_host, "_backup_manifest", return_value=host_backup):
                proof = rehearsal_host._production_migration_static_proof(
                    config, State(), OPERATION, SOURCE, snapshot_path, capture_path, "9" * 64)
            self.assertEqual(proof["composition"]["mode"], "book-seller-seed-v1")
            self.assertEqual(proof["receiptSha256"], receipt_digest)
            self.assertEqual(proof["composition"]["sourceLiveSha256"], post_checkpoint_live_sha)
            self.assertNotEqual(binding["sourceDatabaseSha256"], source_manifest["databaseSha256"])
            for bad_source_live_sha in (None, "0" * 64):
                rows[0]["sourceLiveSha256"] = bad_source_live_sha
                with self.subTest(host_source_live_sha=bad_source_live_sha):
                    with patch.object(rehearsal_host, "_backup_manifest", return_value=host_backup):
                        with self.assertRaisesRegex(rehearsal_host.HostFailure, "post-checkpoint live database"):
                            rehearsal_host._production_migration_static_proof(
                                config, State(), OPERATION, SOURCE, snapshot_path, capture_path, "9" * 64)
            rows[0]["sourceLiveSha256"] = source_manifest["postCheckpointLiveSha256"]
        candidate_buffer = io.BytesIO()
        with tarfile.open(fileobj=candidate_buffer, mode="w:") as archive:
            for name, payload in (("snapshot/capture-manifest.json", capture_bytes),
                                  ("snapshot/snapshot.json", json.dumps(target, sort_keys=True, separators=(",", ":")).encode()),
                                  ("snapshot/production-migration-proof.json", json.dumps(proof, sort_keys=True, separators=(",", ":")).encode())):
                member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                archive.addfile(member, io.BytesIO(payload))

        def historical_projection(_payload, _source, _operation, _run, _attempt, _schema, _digest,
                                  *, projection_output, **_kwargs):
            projection_output.write_text(json.dumps(original), encoding="utf-8")
            return backup_sidecar["snapshotFingerprint"]

        with patch.object(operator, "production_projector_contract", return_value=backup_sidecar["oldProjectorContractSha256"]), \
             patch.object(operator, "production_projector_node_version", return_value="v22-test"), \
             patch.object(operator, "capture_bytes", return_value=module.read_bytes()), \
             patch.object(operator, "production_paired_backup_fingerprint", side_effect=historical_projection):
            operator.validate_production_content_acceptance(
                candidate_buffer.getvalue(), proof["staticTreeSha256"], target["fingerprint"],
                backup_path, backup_sidecar, OPERATION, SOURCE, ADMISSION)
            for name, mutate in (
                ("missing source live binding", lambda document: document["composition"].pop("sourceLiveSha256")),
                ("malformed source live binding", lambda document: document["composition"].update(sourceLiveSha256="invalid")),
                ("wrong source live binding", lambda document: document["composition"].update(sourceLiveSha256="0" * 64)),
                ("malformed staged source hash", lambda document: document["composition"]["bookSellerSeed"].update(sourceDatabaseSha256="invalid")),
            ):
                with self.subTest(proof_mutation=name):
                    altered_proof = copy.deepcopy(proof)
                    mutate(altered_proof)
                    altered = io.BytesIO()
                    with tarfile.open(fileobj=altered, mode="w:") as archive:
                        for path, payload in (
                            ("snapshot/capture-manifest.json", capture_bytes),
                            ("snapshot/snapshot.json", json.dumps(target, sort_keys=True, separators=(",", ":")).encode()),
                            ("snapshot/production-migration-proof.json", json.dumps(altered_proof, sort_keys=True, separators=(",", ":")).encode()),
                        ):
                            member = tarfile.TarInfo(path); member.size = len(payload); member.mode = 0o600
                            archive.addfile(member, io.BytesIO(payload))
                    with self.assertRaises(operator.Refusal):
                        operator.validate_production_content_acceptance(
                            altered.getvalue(), proof["staticTreeSha256"], target["fingerprint"],
                            backup_path, backup_sidecar, OPERATION, SOURCE, ADMISSION)
            tampered = copy.deepcopy(target)
            tampered["content"]["types"]["static_pages"][0]["body_text"] = "editorial mutation"
            altered_archive = io.BytesIO()
            with tarfile.open(fileobj=altered_archive, mode="w:") as archive:
                for name, payload in (("snapshot/capture-manifest.json", capture_bytes),
                                      ("snapshot/snapshot.json", json.dumps(tampered, sort_keys=True).encode()),
                                      ("snapshot/production-migration-proof.json", json.dumps(proof, sort_keys=True).encode())):
                    member = tarfile.TarInfo(name); member.size = len(payload); member.mode = 0o600
                    archive.addfile(member, io.BytesIO(payload))
            with self.assertRaises(operator.Refusal):
                operator.validate_production_content_acceptance(
                    altered_archive.getvalue(), proof["staticTreeSha256"], target["fingerprint"],
                    backup_path, backup_sidecar, OPERATION, SOURCE, ADMISSION)

        mutations = [
            ("extra page", lambda doc: doc["content"]["types"]["static_pages"].append({"id": 11})),
            ("seed body", lambda doc: doc["content"]["types"]["static_pages"][0].update(body_text="tampered")),
            ("wrong document", lambda doc: doc["content"]["types"]["static_pages"][0].update(documentId="other")),
        ]
        for name, mutate in mutations:
            with self.subTest(name=name):
                changed = copy.deepcopy(target)
                mutate(changed)
                with self.assertRaises(operator.Refusal):
                    operator.validate_migrated_public_projection(
                        original, changed, reviewed, book_seller_seed=seed, source_database_bytes=source_bytes,
                        projector_sha=source_sha, captured_at=captured_at)
        altered_envelope = copy.deepcopy(target)
        altered_envelope["sourcePolicy"] = "unreviewed"
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(
                original, altered_envelope, reviewed, book_seller_seed=seed, source_database_bytes=source_bytes,
                projector_sha=source_sha, captured_at=captured_at)
        altered_media = copy.deepcopy(target)
        altered_media["content"]["media"].append({"ref": "/uploads/extra.webp", "contentId": "extra"})
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(
                original, altered_media, reviewed, book_seller_seed=seed, source_database_bytes=source_bytes,
                projector_sha=source_sha, captured_at=captured_at)
        altered_review = copy.deepcopy(reviewed)
        altered_review["schedule"]["1"] = {"price": 0}
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(
                original, target, altered_review, book_seller_seed=seed, source_database_bytes=source_bytes,
                projector_sha=source_sha, captured_at=captured_at)
        wrong_ledger = copy.deepcopy(seed)
        wrong_ledger["ledgerResult"]["createdPages"] = 0
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(
                original, target, reviewed, book_seller_seed=wrong_ledger, source_database_bytes=source_bytes,
                projector_sha=source_sha, captured_at=captured_at)
        wrong_high_water = copy.deepcopy(seed)
        wrong_high_water["sourceMaxPageId"] = 6
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(
                original, target, reviewed, book_seller_seed=wrong_high_water, source_database_bytes=source_bytes,
                projector_sha=source_sha, captured_at=captured_at)

    def test_form_projection_preserves_existing_value_and_allows_only_oplata_url(self):
        existing = "https://forms.example.test/existing"
        page = {"id": 41, "documentId": "oplata-document", "title": "Оплата", "slug": "oplata",
                "legacy_id": "oplata", "body_html": "Body", "body_text": "Body"}
        other_page = {"id": 43, "documentId": "other-document", "title": "About", "slug": "about",
                      "legacy_id": "about", "body_html": "About", "body_text": "About"}
        original = {"contractVersion": 2, "content": {"types": {
            "static_pages": [copy.deepcopy(page), copy.deepcopy(other_page)], "articles": [{"id": 8, "documentId": "article-document", "body_html": "Article"}],
            "schedule_entries": [], "seminars": []}, "media": []},
            "origin": {"capturedAt": "2026-11-28T08:00:00.000Z", "sourceSha": SOURCE},
            "referenceDate": "2026-11-28", "fingerprint": "sha256:" + "0" * 64, "snapshotId": "old",
            "captureProof": {"databaseDigest": "old", "schemaDigest": "old",
            "bundleDigest": "old"}}
        reviewed = {"version": 1, "documentIds": {"static_pages": {"41": "oplata-document", "43": "other-document"},
            "articles": {"8": "article-document"}, "schedule_entries": {}, "seminars": {}},
            "schedule": {}, "seminars": {}}
        form = {"version": 1, "stepId": "student-document-form-v1",
            "stepSha256": "ca79bd56bd2e9b15a82d096f80bbb7d5842f148509be1f7828bea71119cd6182",
            "planSha256": "1" * 64, "receiptSha256": "2" * 64, "lineageId": "3" * 64,
            "sourceDatabaseSha256": "4" * 64, "candidateDatabaseSha256": "5" * 64,
            "documentId": "oplata-document", "ledgerResult": {"updatedRows": 2},
            "pages": [{"id": 41, "documentId": "oplata-document", "published": True, "url": None},
                      {"id": 42, "documentId": "oplata-document", "published": False, "url": None}]}
        captured_at = "2026-11-28T08:01:00.000Z"

        def snapshot(prior=None, og=False):
            source = copy.deepcopy(original)
            if prior is not None:
                source["content"]["types"]["static_pages"][0]["student_document_form_url"] = prior
                form["pages"][0]["url"] = prior
                form["pages"][1]["url"] = prior
                form["ledgerResult"]["updatedRows"] = 0
            else:
                form["pages"][0]["url"] = None; form["pages"][1]["url"] = None
                form["ledgerResult"]["updatedRows"] = 2
            value = copy.deepcopy(source)
            for static_page in value["content"]["types"]["static_pages"]:
                static_page.pop("student_document_form_url", None)
                if static_page.get("slug") != "kontakty":
                    static_page["student_document_form_url"] = None
            value["content"]["types"]["static_pages"][0]["student_document_form_url"] = (
                prior or "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4")
            if og:
                value["content"]["types"]["articles"][0].update(
                    og_title=None, og_description=None, og_image=None, og_image_alt=None)
            value["captureProof"] = {"databaseDigest": "db", "schemaDigest": "schema", "bundleDigest": "bundle"}
            value["origin"]["capturedAt"] = captured_at
            module = operator.ROOT / "web/scripts/lib/content-snapshot.ts"
            with tempfile.TemporaryDirectory(prefix="ikpk-form-proof-identity-") as directory:
                Path(directory, "identity.mts").write_bytes(module.read_bytes())
                script = """
import {contentFingerprint,snapshotId} from './identity.mts';
import {readFileSync} from 'node:fs';
const value=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(value.content);
process.stdout.write(JSON.stringify({fingerprint,snapshotId:snapshotId({...value,fingerprint})}));
"""
                result = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                    cwd=directory, input=json.dumps(value).encode(), capture_output=True, check=True)
            value.update(json.loads(result.stdout))
            return source, value

        projector_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        source, target = snapshot()
        operator.validate_migrated_public_projection(source, target, reviewed, student_document_form=form,
            projector_sha=projector_sha, captured_at=captured_at)
        source, target = snapshot(existing)
        operator.validate_migrated_public_projection(source, target, reviewed, student_document_form=form,
            projector_sha=projector_sha, captured_at=captured_at)
        mismatched_prior = copy.deepcopy(source)
        mismatched_prior["content"]["types"]["static_pages"][0]["student_document_form_url"] = "https://different.example/"
        with self.assertRaisesRegex(operator.Refusal, "prior published value"):
            operator.validate_migrated_public_projection(mismatched_prior, target, reviewed,
                student_document_form=form, projector_sha=projector_sha, captured_at=captured_at)
        source, target = snapshot()
        for label, mutate in (
            ("wrong address", lambda doc: doc["content"]["types"]["static_pages"][0].update(
                student_document_form_url="https://attacker.example/")),
            ("unrelated edit", lambda doc: doc["content"]["types"]["static_pages"][0].update(title="tampered")),
            ("wrong page identity", lambda doc: doc["content"]["types"]["static_pages"][0].update(id=42)),
            ("address on another page", lambda doc: doc["content"]["types"]["static_pages"][1].update(
                student_document_form_url="https://attacker.example/")),
        ):
            with self.subTest(label=label):
                changed = copy.deepcopy(target); mutate(changed)
                with self.assertRaises(operator.Refusal):
                    operator.validate_migrated_public_projection(source, changed, reviewed,
                        student_document_form=form, projector_sha=projector_sha, captured_at=captured_at)
        invalid = copy.deepcopy(form); invalid["pages"][0]["url"] = " https://old.example/"
        with self.assertRaises(operator.Refusal):
            operator.validate_migrated_public_projection(source, target, reviewed,
                student_document_form=invalid, projector_sha=projector_sha, captured_at=captured_at)

        og_source, og_target = snapshot(og=True)
        # The live capture normalizer removes null/empty OG values from records.
        for field in ("og_title", "og_description", "og_image", "og_image_alt"):
            og_target["content"]["types"]["articles"][0].pop(field, None)
        with tempfile.TemporaryDirectory(prefix="ikpk-form-og-normalized-identity-") as directory:
            Path(directory, "identity.mts").write_bytes((operator.ROOT / "web/scripts/lib/content-snapshot.ts").read_bytes())
            result = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e",
                "import {contentFingerprint,snapshotId} from './identity.mts'; import {readFileSync} from 'node:fs'; const s=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(s.content); process.stdout.write(JSON.stringify({fingerprint,snapshotId:snapshotId({...s,fingerprint})}));"],
                cwd=directory, input=json.dumps(og_target).encode(), capture_output=True, check=True)
        og_target.update(json.loads(result.stdout))
        operator.validate_production_snapshot_composition(
            og_source, og_target, old_projector_sha="7f52340a55d71525c95c8bef0b4c0516885683d4",
            candidate_projector_sha=SOURCE,
            old_projector_contract_sha256="6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
            candidate_projector_contract_sha256="de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
            old_schema_sha256="974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90",
            candidate_schema_sha256="0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e",
            source_media=[], student_document_form=form)
        operator.validate_migrated_public_projection(og_source, og_target, reviewed,
            student_document_form=form, projector_sha=projector_sha, captured_at=captured_at,
            allow_verified_og=True)

        og_original = {"content": {"types": {"static_pages": [copy.deepcopy(page), copy.deepcopy(other_page)],
            "articles": [{"id": 8, "documentId": "article-document", "body_html": "Article"}]}, "media": []}}
        og_target = copy.deepcopy(og_original)
        og_target["content"]["types"]["static_pages"][0]["student_document_form_url"] = (
            "https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4")
        og_target["content"]["types"]["static_pages"][1]["student_document_form_url"] = None
        form_default = copy.deepcopy(form)
        form_default["pages"] = [{"id": 41, "documentId": "oplata-document", "published": True, "url": None},
                                 {"id": 42, "documentId": "oplata-document", "published": False, "url": None}]
        form_default["ledgerResult"] = {"updatedRows": 2}
        operator.validate_production_snapshot_composition(
            og_original, og_target, old_projector_sha="7f52340a55d71525c95c8bef0b4c0516885683d4",
            candidate_projector_sha=SOURCE,
            old_projector_contract_sha256="6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
            candidate_projector_contract_sha256="de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
            old_schema_sha256="974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90",
            candidate_schema_sha256="0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e",
            source_media=[], student_document_form=form_default)
        og_tampered = copy.deepcopy(og_target)
        og_tampered["content"]["types"]["articles"][0]["og_title"] = "unreviewed"
        with self.assertRaises(operator.Refusal):
            operator.validate_production_snapshot_composition(
                og_original, og_tampered, old_projector_sha="7f52340a55d71525c95c8bef0b4c0516885683d4",
                candidate_projector_sha=SOURCE,
                old_projector_contract_sha256="6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
                candidate_projector_contract_sha256="de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
                old_schema_sha256="974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90",
                candidate_schema_sha256="0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e",
                source_media=[], student_document_form=form_default)
        other_page_changed = copy.deepcopy(og_target)
        other_page_changed["content"]["types"]["static_pages"][1]["student_document_form_url"] = "https://attacker.example/"
        with self.assertRaises(operator.Refusal):
            operator.validate_production_snapshot_composition(
                og_original, other_page_changed, old_projector_sha="7f52340a55d71525c95c8bef0b4c0516885683d4",
                candidate_projector_sha=SOURCE,
                old_projector_contract_sha256="6b7e003dfb4d4905b8635c198c6b979efa90a434284dd794441d868deb8284bc",
                candidate_projector_contract_sha256="de5d066156fdd2b6758ece7d7365bfd66d6e997854a24c96f2e7d601de23563e",
                old_schema_sha256="974abb10127748e47b552edb9c6cc1204ef8b2b2affe9ba876c76728aeee2a90",
                candidate_schema_sha256="0608c8da97dd1f65fbfbaa4044f950f92e081d2276af1872c1579588ca427a8e",
                source_media=[], student_document_form=form_default)

    def test_expected_v2_result_preserves_untouched_public_content_and_relation_identity(self):
        teacher_a = {"id": 1, "legacy_id": "99", "name": "Teacher A", "order": 1}
        teacher_b = {"id": 2, "legacy_id": "100", "name": "Teacher B", "order": 2}
        seminar = {"id": 3, "name": "Seminar", "description_html": "<p>Legacy public text</p>",
                   "description_text": "Legacy public text",
                   "teachers": [{"legacy_id": "99", "name": "Teacher A", "order": 1}]}
        occurrence = {"id": 4, "price": 0, "city": "Онлайн", "startAt": "2027-02-10T21:00:00.000Z",
                      "registrationFormLink": "https://forms.invalid/approve",
                      "teachers": [{"id": "99", "fullName": "Teacher A"}],
                      "seminar": {"id": 3, "name": "Seminar", "slug": "seminar"}}
        article = {"id": 5, "body_html": "<p>Untouched article</p>"}
        original = {"content": {"media": [{"ref": "/uploads/photo.webp", "contentId": "abc"}],
                               "types": {"teachers": [teacher_a, teacher_b], "seminars": [seminar],
                                         "schedule_entries": [occurrence], "articles": [article]}}}
        target = copy.deepcopy(original)
        target["contractVersion"] = 2
        actual = target["content"]["types"]
        for row, document in zip((actual["teachers"][0], actual["teachers"][1], actual["seminars"][0],
                                  actual["schedule_entries"][0], actual["articles"][0]),
                                 ("teacher-a", "teacher-b", "seminar", "entry", "article")):
            row["documentId"] = document
        actual["seminars"][0].update({"documents": [{"id": 21, "registry": [{"id": 51}]}],
                                      "content_section_anchors": {"documents": "documents"}})
        actual["seminars"][0]["teachers"][0]["documentId"] = "teacher-a"
        actual["schedule_entries"][0].update({"isOnline": True, "price": None, "city": None})
        actual["schedule_entries"][0]["teachers"][0]["documentId"] = "teacher-a"
        actual["schedule_entries"][0]["seminar"]["documentId"] = "seminar"
        reviewed = {
            "version": 1,
            "documentIds": {"teachers": {"1": "teacher-a", "2": "teacher-b"}, "seminars": {"3": "seminar"},
                            "schedule_entries": {"4": "entry"}, "articles": {"5": "article"}},
            "schedule": {"4": {"price": None, "city": None, "isOnline": True}},
            "seminars": {"3": {"documents": [{"id": 21, "registry": [{"id": 51}]}],
                               "content_section_anchors": {"documents": "documents"}}},
        }
        operator.validate_migrated_public_projection(original, target, reviewed)
        mutations = [
            ("teachers", lambda doc: doc["content"]["types"]["schedule_entries"][0]["teachers"][0]
                .update(documentId="teacher-b")),
            ("anchor", lambda doc: doc["content"]["types"]["seminars"][0]["content_section_anchors"].clear()),
            ("registry", lambda doc: doc["content"]["types"]["seminars"][0]["documents"][0]["registry"].clear()),
            ("unrelated article", lambda doc: doc["content"]["types"]["articles"][0].pop("body_html")),
            ("another calendar", lambda doc: doc["content"]["types"]["schedule_entries"][0]
                .update(startAt="2027-02-11T00:00:00.000Z")),
            ("registration address", lambda doc: doc["content"]["types"]["schedule_entries"][0]
                .update(registrationFormLink="https://forms.invalid/unreviewed")),
            ("media", lambda doc: doc["content"]["media"].clear()),
        ]
        for description, mutate in mutations:
            with self.subTest(description=description):
                changed = copy.deepcopy(target)
                mutate(changed)
                with self.assertRaises(operator.Refusal):
                    operator.validate_migrated_public_projection(original, changed, reviewed)


@unittest.skipUnless(os.environ.get("IKPK_TEST_HISTORICAL_BACKUP"),
                     "set IKPK_TEST_HISTORICAL_BACKUP to the private verified 43b0/9fad tar")
class HistoricalProductionRecoveryTests(unittest.TestCase):
    def setUp(self):
        source = Path(os.environ["IKPK_TEST_HISTORICAL_BACKUP"])
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.record = json.loads(source.with_suffix(".json").read_text(encoding="utf-8"))
        self.assertEqual(self.record["oldCmsSourceSha"], OLD_CMS)
        self.assertEqual(self.record["sourceSha"], OLD_PROJECTOR)
        self.operation = self.record["operationId"]
        self.backup = self.root / f"{self.operation}.tar"
        shutil.copyfile(source, self.backup)
        operator.verify_backup_tar(self.backup.read_bytes(), self.record["sha256"])
        self.restored = self.root / "restored.sqlite"
        self.actions = []

    def recover(self):
        self.backup.with_suffix(".json").write_text(json.dumps(self.record), encoding="utf-8")
        args = Namespace(profile="production-paired", command="recover", host=None,
                         operation_id=self.operation, backup_dir=str(self.root),
                         rollback_committed=False, operator=None, reason=None)

        def ssh(arguments, *, profile, input_bytes=None):
            self.assertEqual(profile, "production-paired")
            self.assertIn(self.operation, arguments)
            action = arguments[0]
            self.actions.append(action)
            if action == "status":
                result = {"operationId": self.operation, "phase": "cms-activated", "fence": "closed",
                          "oldPair": {"cmsPath": f"/releases/{OLD_CMS}-old/cms-artifact"}}
            elif action == "restore":
                fingerprint = arguments[arguments.index("--restore-fingerprint") + 1]
                self.assertEqual(fingerprint, self.record["snapshotFingerprint"])
                self.assertEqual(sha(input_bytes), self.record["sha256"])
                archive_digest = arguments[arguments.index("--backup-sha256") + 1]
                capture = self.root / "host-offhost" / self.operation
                capture.mkdir(parents=True)
                (capture / "manifest.json").write_text(json.dumps({
                    "operationId": self.operation, "archiveSha256": self.record["sha256"],
                }), encoding="utf-8")
                imported = rehearsal_host._import_offhost_backup(
                    {"backupRoot": str(capture.parent)}, self.operation, input_bytes, archive_digest,
                )
                self.restored.write_bytes(b"old local target for atomic replacement")
                rehearsal_host._copy_atomic(imported / "database.sqlite", self.restored)
                result = {"phase": "restore-staged"}
            elif action == "finalize-recover":
                self.assertEqual(arguments[arguments.index("--restore-fingerprint") + 1],
                                 self.record["snapshotFingerprint"])
                result = {"phase": "recovered"}
            else:
                self.fail(f"unexpected recovery request {action}")
            return json.dumps(result).encode()

        with patch.object(operator, "ssh_remote", side_effect=ssh):
            operator.invoke(args)

    def test_resumed_recovery_uses_historical_projection_and_restores_original_bytes(self):
        self.recover()
        self.assertEqual(self.actions, ["status", "status", "restore", "finalize-recover"])
        with tarfile.open(self.backup) as archive:
            original = archive.extractfile("database.sqlite").read()
        self.assertEqual(sha(self.restored.read_bytes()), sha(original))
        with sqlite3.connect(f"file:{self.restored}?mode=ro", uri=True) as connection:
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_recovery_refuses_candidate_fingerprint_as_restore_proof(self):
        original = self.record["snapshotFingerprint"]
        self.record["snapshotFingerprint"] = "sha256:" + sha(b"migrated candidate fingerprint")
        with patch.object(operator, "production_paired_backup_fingerprint", return_value=original), \
             self.assertRaisesRegex(operator.Refusal, "snapshot fingerprint differs"):
            self.recover()
        self.assertEqual(self.actions, ["status", "status"])
        self.assertFalse(self.restored.exists())

    def test_recovery_refuses_tampered_archive_before_restore(self):
        with self.backup.open("ab") as archive:
            archive.write(b"changed after verification")
        with self.assertRaisesRegex(operator.Refusal, "backup bytes no longer match"):
            self.recover()
        self.assertEqual(self.actions, ["status"])
        self.assertFalse(self.restored.exists())


class OrdinaryProjectorEquivalenceTests(unittest.TestCase):
    """Fail-closed compatibility check for the one reviewed diagnostics-only pair."""

    OLD_PROJECTOR_SHA = "62744c31283e2c9b31e84512d3b8cfc793e8d5f7"
    CANDIDATE_PROJECTOR_SHA = "7b4548d234710e0f0daacc2c8a46787b1e822e2f"
    OLD_CONTRACT_SHA256 = "3928819713b00cfbf982186d67ed2e29f47b913c9a9ba019ee0106b7255904b9"
    CANDIDATE_CONTRACT_SHA256 = "cf536b99bc5815a8b5a76f8315f07c60200c0d1d5728960e9a9593b1c113bcf0"
    SCHEMA_SHA256 = "b" * 64

    def test_reviewed_contract_digests_match_the_exact_git_trees(self):
        self.assertEqual(operator.production_projector_contract(self.OLD_PROJECTOR_SHA, self.OLD_PROJECTOR_SHA),
                         self.OLD_CONTRACT_SHA256)
        self.assertEqual(operator.production_projector_contract(
            self.CANDIDATE_PROJECTOR_SHA, self.CANDIDATE_PROJECTOR_SHA), self.CANDIDATE_CONTRACT_SHA256)

    def test_program_editor_pair_matches_the_exact_git_trees(self):
        old = "1da3579e8a24a39417bff7f8e1e8efa3964fd53a"
        new = "a9ab7c823950490b5a1b5e8d7ede134efa138a0f"
        self.assertIn((old, operator.production_projector_contract(old, old),
                       operator.production_projector_contract(new, new)),
                      operator.REVIEWED_ORDINARY_PROJECTOR_PAIRS)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = (operator.production_paired_schema_from_commit(old, root / "old"),
                    operator.production_paired_schema_from_commit(new, root / "new"))
        self.assertIn(pair, operator.REVIEWED_ADDITIVE_SCHEMA_PAIRS)

    def test_astro_714_pair_matches_the_exact_git_trees_and_same_cms_schema(self):
        old = "d67ee357e03e275397d7f791f92f27d3e636ed01"
        new = "871387c3dca07188e575b46cdaac7acab9e035fb"
        old_contract = operator.production_projector_contract(old, old)
        new_contract = operator.production_projector_contract(new, new)
        self.assertEqual(old_contract, "f42940e926b43232debb3a5256a1c5813d34eabc33bc1b5315492ffa7430ffed")
        self.assertEqual(new_contract, "0a04ad641c6b93bd32fd07ebbf634380df7d76aff11911056eba1db19700918e")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            schemas = (operator.production_paired_schema_from_commit(old, root / "old"),
                       operator.production_paired_schema_from_commit(new, root / "new"))
        self.assertEqual(schemas[0], schemas[1])
        self.assertEqual(schemas[0], "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6")
        self.assertIn((old, old_contract, new_contract), operator.REVIEWED_ORDINARY_PROJECTOR_PAIRS)

    def test_production_754_to_62ff_pair_is_bound_to_identical_public_snapshots(self):
        old = "754c5384a2ccc19e2f3d28713d4b5e3053d8ba4d"
        candidate = "62ff0b9843a92093318023a5c55931e27e9c5ae0"
        old_contract = operator.production_projector_contract(old, old)
        candidate_contract = operator.production_projector_contract(candidate, candidate)
        self.assertEqual(old_contract, "0a04ad641c6b93bd32fd07ebbf634380df7d76aff11911056eba1db19700918e")
        self.assertEqual(candidate_contract, "98d798dadb230888e47eb7b38c62cc3dfc710e4a5ccaa400d8eaac2afdf47561")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old_schema = operator.production_paired_schema_from_commit(old, root / "old")
            candidate_schema = operator.production_paired_schema_from_commit(candidate, root / "candidate")
        self.assertEqual(old_schema, candidate_schema)

        original, candidate_snapshot = self.snapshots()
        original["captureProof"]["sourceSha"] = candidate
        candidate_snapshot["captureProof"]["sourceSha"] = candidate
        binding = {
            "old_projector_sha": old,
            "candidate_projector_sha": candidate,
            "old_projector_contract_sha256": old_contract,
            "candidate_projector_contract_sha256": candidate_contract,
            "old_schema_sha256": old_schema,
            "candidate_schema_sha256": candidate_schema,
        }
        operator.validate_ordinary_projector_equivalence(original, candidate_snapshot, **binding)

        changed = copy.deepcopy(candidate_snapshot)
        changed["content"]["types"]["schedule_entries"][0]["newPublicField"] = "changed"
        with self.assertRaisesRegex(operator.Refusal, "public projection differs"):
            operator.validate_ordinary_projector_equivalence(original, changed, **binding)
        unreviewed = {**binding, "candidate_projector_contract_sha256": "f" * 64}
        with self.assertRaisesRegex(operator.Refusal, "no reviewed equivalence binding"):
            operator.validate_ordinary_projector_equivalence(original, candidate_snapshot, **unreviewed)

    def test_production_160c_to_3fe_pair_is_bound_to_identical_public_snapshots(self):
        old = "160c2d780a57b2c380e409bdc04ca6de2b6c8dae"
        candidate = "3fe62c30fcd3f8c6751b9207b9189c58f9ebc35f"
        original, candidate_snapshot = self.snapshots()
        original["captureProof"]["sourceSha"] = candidate
        candidate_snapshot["captureProof"]["sourceSha"] = candidate
        binding = {
            "old_projector_sha": old,
            "candidate_projector_sha": candidate,
            "old_projector_contract_sha256": "98d798dadb230888e47eb7b38c62cc3dfc710e4a5ccaa400d8eaac2afdf47561",
            "candidate_projector_contract_sha256": "54da891e8b4d277e29058b6d01d428adbcbd38d77a6121df433faf5273c3a653",
            "old_schema_sha256": "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6",
            "candidate_schema_sha256": "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6",
        }
        operator.validate_ordinary_projector_equivalence(original, candidate_snapshot, **binding)
        changed = copy.deepcopy(candidate_snapshot)
        changed["content"]["types"]["schedule_entries"][0]["newPublicField"] = "changed"
        with self.assertRaisesRegex(operator.Refusal, "public projection differs"):
            operator.validate_ordinary_projector_equivalence(original, changed, **binding)

    def test_production_160c_to_3fe_pair_rejects_tampered_bindings(self):
        old = "160c2d780a57b2c380e409bdc04ca6de2b6c8dae"
        candidate = "3fe62c30fcd3f8c6751b9207b9189c58f9ebc35f"
        original, candidate_snapshot = self.snapshots()
        binding = {
            "old_projector_sha": old,
            "candidate_projector_sha": candidate,
            "old_projector_contract_sha256": "98d798dadb230888e47eb7b38c62cc3dfc710e4a5ccaa400d8eaac2afdf47561",
            "candidate_projector_contract_sha256": "54da891e8b4d277e29058b6d01d428adbcbd38d77a6121df433faf5273c3a653",
            "old_schema_sha256": "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6",
            "candidate_schema_sha256": "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6",
        }
        wrong_old = {**binding, "old_projector_sha": "62744c31283e2c9b31e84512d3b8cfc793e8d5f7"}
        with self.assertRaisesRegex(operator.Refusal, "no reviewed equivalence binding"):
            operator.validate_ordinary_projector_equivalence(original, candidate_snapshot, **wrong_old)
        unreviewed = {**binding, "candidate_projector_contract_sha256": "f" * 64}
        with self.assertRaisesRegex(operator.Refusal, "no reviewed equivalence binding"):
            operator.validate_ordinary_projector_equivalence(original, candidate_snapshot, **unreviewed)


    def test_payment_consent_release_requires_reviewed_transition_and_unchanged_content(self):
        self.check_payment_transition(
            "857064c0df6a5ae416cda33c17c24b9b76ac11ee", "ffe858d522edcb8f1623420c562ecccd3b90a7b5",
            "54da891e8b4d277e29058b6d01d428adbcbd38d77a6121df433faf5273c3a653",
            "01360a436f4e67466e406c6b81831bbd106b63f328856bcb345dbe449aca1108",
        )

    def test_mail_switch_release_requires_reviewed_transition_and_unchanged_content(self):
        self.check_payment_transition(
            "b758e0e899af533820db8cf6e34ecf95804fa6d5", "7ce905c3e4ad5b42a23c5e20305bb7d3fe71e68e",
            "01360a436f4e67466e406c6b81831bbd106b63f328856bcb345dbe449aca1108",
            "7f696ad4a69fc1d111194e5aa8366f67d0a7e7358e7bb8ab73ce352b3e54af55",
        )

    def check_payment_transition(self, old, candidate, old_contract, new_contract):
        schema = "f0831b395f8f1eb2fb6ebb4c1d9ffbafed7530daa766a3dbf20aad3e24036ac6"
        binding = {
            "old_projector_sha": old,
            "candidate_projector_sha": candidate,
            "old_projector_contract_sha256": old_contract,
            "candidate_projector_contract_sha256": new_contract,
            "old_schema_sha256": schema,
            "candidate_schema_sha256": schema,
        }
        original, projected = self.snapshots()
        for snapshot in (original, projected):
            snapshot["captureProof"]["sourceSha"] = candidate
        verify = operator.validate_ordinary_projector_equivalence
        verify(original, projected, **binding)
        for key in ("old_projector_sha", "old_projector_contract_sha256", "candidate_projector_contract_sha256"):
            with self.subTest(key=key), self.assertRaisesRegex(operator.Refusal, "no reviewed equivalence binding"):
                verify(original, projected, **{**binding, key: "f" * len(binding[key])})
        with self.assertRaisesRegex(operator.Refusal, "schema contract changed"):
            verify(original, projected, **{**binding, "candidate_schema_sha256": "f" * 64})
        projected["content"]["types"]["schedule_entries"][0]["newPublicField"] = "changed"
        with self.assertRaisesRegex(operator.Refusal, "public projection differs"):
            verify(original, projected, **binding)

    def test_historical_projector_offline_install_timeout_is_a_clear_refusal(self):
        original_run = subprocess.run

        def timeout_npm_ci(command, *args, **kwargs):
            if command[:2] == ["npm", "ci"]:
                raise subprocess.TimeoutExpired(command, timeout=300)
            return original_run(command, *args, **kwargs)

        with tempfile.TemporaryDirectory(prefix="ikpk-projector-install-timeout-") as directory, \
             patch.object(subprocess, "run", side_effect=timeout_npm_ci):
            with self.assertRaisesRegex(operator.Refusal, "dependency installation timed out"):
                operator._prepare_historical_projector(
                    self.CANDIDATE_PROJECTOR_SHA, Path(directory) / "historical-projector")

    def snapshots(self):
        content = {
            "types": {
                "schedule_entries": [{
                    "id": 17, "seminar": {"id": 3, "slug": "seminar"},
                    "unknownPublicField": {"nested": [True, 1, None]},
                }],
                "seminars": [{"id": 3, "title": "Seminar"}],
            },
            "media": [{"ref": "/uploads/a.png", "contentId": "sha256:abc"}],
            "historicalExceptions": [],
        }
        proof = {"version": 1, "method": "quiesced-sqlite-backup", "sourceSha": self.CANDIDATE_PROJECTOR_SHA,
                 "runId": 7, "attempt": 2, "captureId": "operation", "schemaDigest": self.SCHEMA_SHA256,
                 "databaseDigest": "c" * 64, "mediaManifestDigest": "d" * 64, "bundleDigest": "e" * 64}
        snapshot = {"contractVersion": 2, "fingerprint": "sha256:" + sha(b"equal"),
                    "referenceDate": "2026-11-21", "snapshotId": "snap:equal",
                    "sourcePolicy": "production-static", "sourceAge": "source-bound",
                    "origin": {"kind": "server-db", "sourceId": "initial-prod-server-db",
                               "capturedAt": "2026-11-21T10:00:00Z"},
                    "skippedUploads": [], "content": content, "captureProof": proof}
        return copy.deepcopy(snapshot), copy.deepcopy(snapshot)

    def compare(self, old, candidate, *, old_projector_sha=None, candidate_projector_sha=None,
                candidate_projector_contract_sha256=None, old_schema_sha256=None,
                candidate_schema_sha256=None):
        return operator.validate_ordinary_projector_equivalence(
            old, candidate,
            old_projector_sha=old_projector_sha or self.OLD_PROJECTOR_SHA,
            candidate_projector_sha=candidate_projector_sha or self.CANDIDATE_PROJECTOR_SHA,
            old_projector_contract_sha256=self.OLD_CONTRACT_SHA256,
            candidate_projector_contract_sha256=(candidate_projector_contract_sha256
                                                 or self.CANDIDATE_CONTRACT_SHA256),
            old_schema_sha256=old_schema_sha256 or self.SCHEMA_SHA256,
            candidate_schema_sha256=candidate_schema_sha256 or self.SCHEMA_SHA256,
        )

    def test_reviewed_projector_pair_accepts_identical_complete_projection(self):
        old, candidate = self.snapshots()
        self.compare(old, candidate)

    def test_refuses_changed_contract_version_when_projection_is_identical(self):
        old, candidate = self.snapshots()
        candidate["contractVersion"] = 1
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate)

    def test_refuses_changed_schema_contract_when_projection_is_identical(self):
        old, candidate = self.snapshots()
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate, candidate_schema_sha256="c" * 64)

    def test_refuses_changed_reference_date(self):
        old, candidate = self.snapshots()
        candidate["referenceDate"] = "2026-11-22"
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate)

    def test_refuses_any_public_content_change(self):
        old, candidate = self.snapshots()
        candidate["content"]["types"]["schedule_entries"][0]["seminar"]["slug"] = "changed"
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate)

    def test_refuses_changed_unknown_public_field(self):
        old, candidate = self.snapshots()
        candidate["content"]["types"]["schedule_entries"][0]["newField"] = "must not be ignored"
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate)

    def test_refuses_boolean_and_number_as_equal_public_values(self):
        old, candidate = self.snapshots()
        candidate["content"]["types"]["schedule_entries"][0]["unknownPublicField"]["nested"][0] = 1
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate)

    def test_strict_archive_reader_rejects_duplicate_json_keys(self):
        payload = b'{"schemaDigest":"' + self.SCHEMA_SHA256.encode() + b'","schemaDigest":"' + self.SCHEMA_SHA256.encode() + b'"}'
        archive_bytes = io.BytesIO()
        with tarfile.open(fileobj=archive_bytes, mode="w:") as archive:
            member = tarfile.TarInfo("snapshot/capture-manifest.json")
            member.size = len(payload)
            archive.addfile(member, io.BytesIO(payload))
        archive_bytes.seek(0)
        with tarfile.open(fileobj=archive_bytes, mode="r:") as archive:
            with self.assertRaises(operator.Refusal):
                operator._strict_archive_json(archive, "snapshot/capture-manifest.json")

    def test_refuses_unreviewed_projector_pair_even_when_projection_is_identical(self):
        old, candidate = self.snapshots()
        with self.assertRaises(operator.Refusal):
            self.compare(old, candidate, candidate_projector_contract_sha256="f" * 64)
