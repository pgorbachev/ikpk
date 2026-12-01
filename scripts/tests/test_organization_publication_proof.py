import base64
import copy
import hashlib
import io
import json
import sqlite3
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scripts.lib import rehearsal_host as host
from scripts.rehearsal import staging193 as operator


class OrganizationPublicationProofTests(unittest.TestCase):
    def test_only_the_admitted_seed_can_own_this_migration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            db = root / "candidate.db"
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE ikpk_data_migration_history(step_id, operation_id, payload_sha256)")
            step = {
                "id": "organization-content-seed-v1",
                "handler": "organization-content-seed",
                "phase": "after-sync",
                "kind": "data",
                "path": "data-steps/organization-content-seed.json",
                "sha256": "3" * 64,
            }
            con.execute(
                "INSERT INTO ikpk_data_migration_history VALUES (?,?,?)", (step["id"], "seed-op", step["sha256"])
            )
            books = {
                **step,
                "id": "book-seller-normalize-v1",
                "handler": "book-seller-normalize",
                "path": "data-steps/book-seller-normalize.mjs",
                "sha256": "5" * 64,
            }
            con.execute(
                "INSERT INTO ikpk_data_migration_history VALUES (?,?,?)", (books["id"], "seed-op", books["sha256"])
            )
            con.execute("CREATE TABLE ikpk_migration_operations(operation_id,source_snapshot_sha256)")
            con.execute("INSERT INTO ikpk_migration_operations VALUES (?,?)", ("seed-op", "6" * 64))
            con.execute("CREATE TABLE pages (id,slug,document_id,created_at,updated_at,published_at)")
            for index, slug in enumerate(
                ("svedeniya-ob-obrazovatelnoy-organizatsii", "politika-konfidencialnosti")
            ):
                con.execute("INSERT INTO pages VALUES(?,?,?,?,?,?)", (index + 1, slug, "d" * 24, 1, 2, 3))
            con.commit()
            state = Mock()
            state._operation_rows.return_value = [
                {
                    "record": "organization-seed-admitted",
                    "operationId": "seed-op",
                    "sourceSha": "a" * 40,
                    "seedSha256": "1" * 64,
                }
            ]
            receipt = {
                "steps": [step, books],
                "inheritedCohort": {"admitted": True},
                "organizationSeed": {"binding": {"operationId": "seed-op", "seedSha256": "1" * 64}},
            }
            digest = host.sha256_file(db)
            audited = {
                "passed": True,
                "operationId": "seed-op",
                "seedSha256": "1" * 64,
                "candidateDatabaseSha256": digest,
            }
            admission = {
                "organizationAudit": audited,
                "binding": {"candidateDatabaseSha256": digest, "sourceDatabaseSha256": "6" * 64},
            }

            def check():
                return host._organization_production_seed(state, "seed-op", "a" * 40, db, receipt, admission)

            self.assertEqual(check()["audit"], audited)
            with patch.dict(audited, seedSha256="7" * 64), self.assertRaises(host.HostFailure):
                check()
            con.execute(
                "INSERT INTO ikpk_data_migration_history VALUES (?,?,?)", ("different-step", "seed-op", "8" * 64)
            )
            con.commit()
            with self.assertRaises(host.HostFailure):
                check()
            con.close()


def json_bytes(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode()


def archive_bytes(files):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:") as tar:
        for name, blob in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(blob)
            tar.addfile(entry, io.BytesIO(blob))
    return stream.getvalue()


class OrganizationOffhostProofTests(unittest.TestCase):
    release = "HEAD"

    def test_selected_proof_accepts_reviewed_public_content_and_rejects_changes(self):
        src = operator.capture_bytes(["git", "rev-parse", self.release]).decode().strip()
        op = "org-seed-fixture"
        run = {"runId": 9, "attempt": 1}
        date = "2026-01-02T03:04:05.000Z"
        sha = lambda blob: hashlib.sha256(blob).hexdigest()
        plan = operator.capture_bytes(["git", "show", f"{src}:cms/database/migrations/plan.json"])
        step = next(s for s in json.loads(plan)["steps"] if s["id"] == "organization-content-seed-v1")
        seeds = [
            {"key": purpose, "name": purpose, "purpose": purpose, "sha256": sha(b"%PDF-" + purpose.encode())}
            for purpose in ("payment_offer_signed", "organization_offer_unsigned")
        ]
        seed = {
            "schemaVersion": 1,
            "operationId": op,
            "documents": seeds,
            "organization": {
                "title": "Organization",
                "intro": 'Intro<img src="/media/current.png"><img src="/media/retained.png"><img src="/media/chart.svg">',
                "sections": [],
            },
            "privacy": {"title": "Privacy", "body_html": "<p>text</p>"},
        }
        seed["organization"]["sections"] = [
            {
                "title": "Section",
                "anchor": "section",
                "kind": "content",
                "documents": [seeds[1]["key"]],
                "details": [],
                "programs": [],
            }
        ]
        registry = b"[]"
        media_files = {"media/previous": b"previous", "media/current": b"current", "media/retained": b"retained"}
        media = json_bytes({"media": [
            {"url": "/" + path + ".png", "file": path, "sha256": sha(payload), "size": len(payload)}
            for path, payload in media_files.items()
        ]})
        source_db = b"synthetic verified source"
        backup_manifest = {
            "operationId": op,
            "databaseSha256": sha(source_db),
            "postCheckpointLiveSha256": "3" * 64,
            "historicalRegistrySha256": sha(registry),
            "mediaManifestSha256": sha(media),
        }
        backup_bytes = archive_bytes(
            {
                "database.sqlite": source_db,
                "manifest.json": json_bytes(backup_manifest),
                "media-manifest.json": media,
                **media_files,
                "historical-registry.json": registry,
            }
        )
        backup = {
            "operationId": op,
            "sourceSha": src,
            **run,
            "sha256": sha(backup_bytes),
            "oldCmsSourceSha": src,
            "oldCmsSchemaSha256": "b" * 64,
            "oldProjectorSourceSha": src,
            "oldProjectorNodeVersion": "v-test",
            "oldProjectorContractSha256": "f" * 64,
            "oldHistoricalRegistrySha256": sha(registry),
            "snapshotFingerprint": "sha256:" + "1" * 64,
        }
        capture = {
            "profile": "production-static",
            "operationId": op,
            "sourceSha": src,
            **run,
            "capturedAt": date,
            "databaseSha256": "c" * 64,
            "schemaDigest": "a" * 64,
            "mediaManifestSha256": sha(media),
        }
        capture_proof = {
            "version": 1,
            "method": "quiesced-sqlite-backup",
            "targetHost": "89.111.184.196",
            "siteUrl": "https://ikpk.su",
            "captureId": op,
            "sourceSha": src,
            **run,
            "schemaDigest": "5" * 64,
            "databaseDigest": "4" * 64,
            "mediaManifestDigest": sha(media),
            "bundleDigest": "2" * 64,
        }
        book = {
            "id": 1,
            "documentId": "book",
            "slug": "knigi-i-uchebnye-materialy",
            "body_html": "book",
            "body_text": "book",
        }
        original = {
            "contractVersion": 2,
            "sourcePolicy": "production-static",
            "sourceAge": "source-bound",
            "origin": {"kind": "server-db", "sourceId": "initial-prod-server-db", "capturedAt": date},
            "referenceDate": date[:10],
            "captureProof": capture_proof,
            "fingerprint": backup["snapshotFingerprint"],
            "content": {
                "types": {"teachers": [{"id": 1, "name": "Teacher", "hidden_from_listings": None}], "static_pages": [book]},
                "media": [],
            },
        }
        target = copy.deepcopy(original)
        original["content"]["types"]["static_pages"].append({
            "id": 2, "documentId": "doc0", "slug": "svedeniya-ob-obrazovatelnoy-organizatsii",
            "legacy_id": None, "student_document_form_url": None,
            "body_html": '<img src="/media/previous.png"><img src="/media/retained.png"><img src="/media/old-chart.svg">',
            "body_text": "",
        })
        original["skippedUploads"] = ["/media/old-chart.svg"]
        target["skippedUploads"] = ["/media/chart.svg"]
        retained = {"ref": "/media/retained.png", "contentId": "sha256:" + sha(b"retained")}
        original["content"]["media"] = [{"ref": "/media/previous.png", "contentId": "sha256:" + sha(b"previous")}, retained]
        target["content"]["media"] = [{"ref": "/media/current.png", "contentId": "sha256:" + sha(b"current")}, retained]
        docs = [
            {
                "title": d["name"],
                "purpose": d["purpose"],
                "sha256": d["sha256"],
                "url": "/documents/site/" + sha(d["name"].encode()) + ".pdf",
            }
            for d in seeds
        ]
        target["content"]["site_documents"] = docs
        target["content"]["types"]["teachers"][0]["hidden_from_listings"] = False
        defaults = {
            "organization_sections": [],
            "privacy_previous_edition": None,
            "show_privacy_previous_edition": None,
            "seller_name": None,
            "seller_inn": None,
            "seller_ogrnip": None,
        }
        pages = target["content"]["types"]["static_pages"]
        pages[0].update(defaults)
        identities = []
        for i, slug in enumerate(("svedeniya-ob-obrazovatelnoy-organizatsii", "politika-konfidencialnosti")):
            identity = {
                "id": 2 + i,
                "slug": slug,
                "documentId": "doc" + str(i),
                "createdAt": date,
                "updatedAt": date,
                "publishedAt": date,
            }
            identities.append(identity)
            page = {
                **identity,
                **defaults,
                "legacy_id": None,
                "student_document_form_url": None,
                "title": "Organization" if i == 0 else "Privacy",
                "seo_title": "",
                "seo_description": "",
                "body_text": "Intro" if i == 0 else "text",
                "body_html": seed["organization"]["intro"] if i == 0 else "<p>text</p>",
            }
            if i == 0:
                page["organization_sections"] = [
                    {
                        **seed["organization"]["sections"][0],
                        "legacy_anchor": None,
                        "body_html": "",
                        "visible": True,
                        "documents": [{"title": docs[1]["title"], "url": docs[1]["url"]}],
                    }
                ]
            else:
                page["show_privacy_previous_edition"] = False
            pages.append(page)
        target["captureProof"].update(
            {
                "bundleDigest": sha(json_bytes(capture)),
                "databaseDigest": capture["databaseSha256"],
                "schemaDigest": capture["schemaDigest"],
            }
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            identity_module = root / "identity.mts"
            identity_module.write_bytes(
                operator.capture_bytes(["git", "show", f"{src}:web/scripts/lib/content-snapshot.ts"])
            )
            script = """import {contentFingerprint,snapshotId} from './identity.mts'; import {readFileSync} from 'node:fs';
const s=JSON.parse(readFileSync(0,'utf8')); const fingerprint=contentFingerprint(s.content);
console.log(JSON.stringify({fingerprint,snapshotId:snapshotId({...s,fingerprint})}))"""
            def update_identity(document):
                document.update(json.loads(subprocess.check_output(
                    ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                    input=json_bytes(document), cwd=root,
                )))

            update_identity(target)
            binding = {
                "operationId": op,
                "sourceCommit": src,
                "registrySha256": sha(registry),
                "migrationPlanDigest": sha(plan),
                "candidateDatabaseSha256": capture["databaseSha256"],
                "sourceDatabaseSha256": "4" * 64,
            }
            config = {"profile": "production-paired", "releaseRoot": str(root / "releases")}
            (root / "releases").mkdir()
            source_root = host._candidate_root(config, src, op)
            receipt_path = host._cms_artifact_path(source_root, op).parent / "receipt.json"
            receipt_path.parent.mkdir(parents=True)
            seed_sha = sha(json_bytes(seed))
            receipt = {
                "operationId": op,
                "sourceCommitSha": src,
                "registryBinding": binding,
                "inheritedCohort": {"source": "old"},
                "compositionAudit": {"mode": "inherited-cohort"},
                "organizationSeed": {"binding": {"operationId": op, "seedSha256": seed_sha}},
            }
            receipt_path.write_bytes(json_bytes(receipt))
            manifest_file = root / "capture.json"
            manifest_file.write_bytes(json_bytes(capture))
            manifest_file.with_name("media-manifest.json").write_bytes(media)
            snapshot = root / "snapshot.json"
            snapshot.write_bytes(json_bytes(target))
            fresh = {
                "mode": step["id"],
                "audit": {
                    "passed": True,
                    "operationId": op,
                    "seedSha256": seed_sha,
                    "candidateDatabaseSha256": binding["candidateDatabaseSha256"],
                },
                "stepDigests": {
                    row["id"]: row["sha256"]
                    for row in json.loads(plan)["steps"]
                    if row.get("handler") in ("book-seller-normalize", "organization-content-seed")
                },
                "pageIdentities": identities,
                "sourceDatabaseSha256": binding["sourceDatabaseSha256"],
                "targetRegistryBase64": base64.b64encode(registry).decode(),
                "backupArchiveSha256": sha(backup_bytes),
                "backupDatabaseSha256": sha(source_db),
                "backupMediaManifestSha256": sha(media),
                "targetProjection": host._production_target_projection(target, json_bytes(capture), media),
            }
            receipt_sha = sha(json_bytes(receipt))
            records = [
                {
                    "record": "organization-seed-admitted",
                    "operationId": op,
                    "sourceSha": src,
                    "seedSha256": seed_sha,
                },
                {
                    "record": "historical-cohort-selected",
                    "sourceSha": src,
                    "manifest": {**binding, "receiptSha256": receipt_sha},
                },
                {
                    "record": "historical-cohort-intent",
                    "sourceSha": src,
                    "binding": binding,
                    "receiptSha256": receipt_sha,
                    "sourceLiveSha256": backup_manifest["postCheckpointLiveSha256"],
                    "freshComposition": fresh,
                },
            ]
            state = Mock()
            state._operation_rows.return_value = records
            with patch.object(
                host, "_backup_manifest", return_value={**backup_manifest, "archiveSha256": sha(backup_bytes)}
            ):
                proof = host._production_migration_static_proof(
                    config, state, op, src, snapshot, manifest_file, "b" * 64
                )
                with patch.dict(records[0], seedSha256="7" * 64), self.assertRaises(host.HostFailure):
                    host._production_migration_static_proof(
                        config, state, op, src, snapshot, manifest_file, "b" * 64
                    )
            seed_dir = root / "seed"
            seed_dir.mkdir()
            (seed_dir / "seed.json").write_bytes(json_bytes(seed))
            backup_path = root / "backup.tar"
            backup_path.write_bytes(backup_bytes)

            def original_from_backup(*_args, projection_output, **_kwargs):
                projection_output.write_bytes(json_bytes(original))
                return original["fingerprint"]

            def validate(document, attestation, expected=(seed_dir, seed_sha), *, wrong_pdf=False):
                files = {
                    "snapshot/snapshot.json": json_bytes(document),
                    "snapshot/capture-manifest.json": json_bytes(capture),
                }
                if attestation:
                    files["snapshot/production-migration-proof.json"] = json_bytes(attestation)
                for doc in docs:
                    files["static" + doc["url"]] = b"bad" if wrong_pdf else b"%PDF-" + doc["title"].encode()
                operator.validate_production_content_acceptance(
                    archive_bytes(files),
                    "b" * 64,
                    document["fingerprint"],
                    backup_path,
                    backup,
                    op,
                    src,
                    run,
                    organization_seed=expected,
                )

            with (
                patch.object(operator, "production_projector_contract", return_value="f" * 64),
                patch.object(operator, "production_projector_node_version", return_value="v-test"),
                patch.object(operator, "reviewed_og_transition", return_value=None),
                patch.object(operator, "production_paired_backup_fingerprint", side_effect=original_from_backup),
            ):
                validate(target, proof)
                for wrong in ("unrelated", "seeded", "stale media", "wrong media bytes", "omitted media", "reordered media",
                              "unreviewed reference", "skipped uploads", "pdf", "seed", "registry", "no proof", "no seed"):
                    with self.subTest(wrong=wrong), self.assertRaises(operator.Refusal):
                        altered = copy.deepcopy(target)
                        evidence = copy.deepcopy(proof)
                        if wrong == "unrelated":
                            altered["content"]["types"]["teachers"][0]["name"] = "edited elsewhere"
                        if wrong == "seeded":
                            altered["content"]["types"]["static_pages"][1]["title"] = "unsigned title"
                        if wrong in ("stale media", "unreviewed reference"):
                            altered["content"]["media"].append(original["content"]["media"][0])
                        if wrong == "unreviewed reference":
                            altered["content"]["types"]["static_pages"][1]["body_html"] += '<img src="/media/previous.png">'
                        if wrong == "wrong media bytes":
                            altered["content"]["media"][0]["contentId"] = original["content"]["media"][0]["contentId"]
                        if wrong == "omitted media":
                            altered["content"]["media"].clear()
                        if wrong == "reordered media":
                            altered["content"]["media"].reverse()
                        if wrong == "skipped uploads":
                            altered["skippedUploads"] = original["skippedUploads"]
                        update_identity(altered)
                        evidence["composition"]["targetProjection"]["fingerprint"] = altered["fingerprint"]
                        evidence["composition"]["targetProjection"]["contentSha256"] = sha(
                            json_bytes(altered["content"])
                        )
                        if wrong == "registry":
                            evidence["registrySha256"] = "8" * 64
                        validated_seed = (seed_dir, "7" * 64 if wrong == "seed" else seed_sha)
                        validate(
                            altered,
                            None if wrong == "no proof" else evidence,
                            None if wrong == "no seed" else validated_seed,
                            wrong_pdf=wrong == "pdf",
                        )
