# Runtime review corrections

Reviewed base: e108b8b753279c1a694dc0a04bd5a664dcc20e2b.

The regression command below was run before the corrections and produced 25 tests, 22 passing and 3 failing business assertions:

```sh
cd cms
node --experimental-strip-types --experimental-loader=./scripts/ts-extension-loader.mjs --test src/lib/occurrence-start-time.test.ts tests/seminar-management-strapi.test.js
```

Failures: switching a persisted 19:00 Yekaterinburg occurrence online silently set Europe/Moscow; a bare +03:00 zone was accepted; +00:60 selected the same Berlin repeated hour as +01:00. After correction the identical command passes 25/25.

Both format and city changes clear the zone until explicit confirmation. Publication requires that confirmation for online and offline records; snapshots retain their legacy inference rule. Zones accept named IANA identifiers and UTC, not bare offsets. A selected UTC offset requires bounded hours/minutes and malformed supplied values fail closed.

Additional review corrections and checks:

- Program-page candidate serialization now preserves the city required by legacy offline zone inference. The real browser regression remains visible at 09:59:59 Yekaterinburg and hides at 10:00; the browser suite passes 21/21 across three visitor zones.
- The existing datetime picker remains in use for endAt; only startAt uses the date-only input. Real Strapi persistence checks retain the original 17:45 ending while clearing/changing start time and confirming a new zone.
- Native date/time inputs use an explicit Field.Root id matching the input id and reference available hint/error descriptions.
- Boundary/schema/snapshot unit suite: 29/29. CMS and web typechecking pass. CMS lint passes.

No published migration payload was changed by these corrections. Runtime helper changes require updating the candidate projector pin in the composed release.

## Confirm the clock together with the zone

A follow-up real Strapi regression changed the online-switch scenario to reject a timezone-only update, then accept an update explicitly containing both `timeZone` and `startTime`. Before the correction the same integration command produced 12 passing tests and one failure (`Missing expected rejection`); afterwards all 13 tests pass.

The zone input now keeps manual IANA edits as local pending input until the editor presses the confirmation button. The button names the displayed clock and target zone (for example, «Подтвердить 19:00 МСК»), including for manually entered zones. The document service requires an incoming `startTime` when a pending or changed zone is confirmed while an existing nonempty clock is retained. No new persisted field or migration payload is introduced.

## Independent acceptance on the composed revision

Two independent code reviews closed P0/P1/P2 findings on 61875cdfbf5f020e1e5f8e637caf344a8127f7d4. Independent actual Strapi integration: 13/13; browser: 21/21 across three zones. Both public cards passed scoped axe WCAG 2/2.1 A/AA at 375px with no horizontal overflow. CMS editor login through a browser was not part of this acceptance.

A separate simplification pass proposed removing the redundant DOM offer fallback in start-visibility.ts. Deferred as nonblocking cleanup to preserve the reviewed behavior; no new change or PR is needed for this release.

The migration preserved all 24 original columns of all 192 physical versions of 96 documents. Its 110 tests passed, including private-inventory verification and negative audit mutations. New time values remain null because historical clocks were not confirmed. Existing original dates and notes are retained.

Independent local production-paired recovery on copies restored the source SQLite bytes and both pointers, checked integrity and foreign keys, rejected a wrong fingerprint, and verified recovery replay. Generic runner activation/rollback and refusal after an editor write also passed. Systemd/health were mocked; media was empty in the recovery fixture, while separate real capture acceptance compared the full 3783-media projection. This is not live production activation.

The builder/operator/host proof pathsets include the shared clock. A real extracted proof archive imported content-contract.ts successfully. Root Python proof/operator suites: 132 tests OK, 3 skipped for an unavailable older private 43b0/9fad backup; the fresh production-copy acceptance was performed separately. Raw RED logs preserve their original trailing whitespace; no claim is made that a full historical PR diff whitespace check is clean.

The reviewed projector contract is 82544b71a785c8b8088e968d4c415c45f21b2b8d195d17cd5a3d4c7b63337c1c; schema is ba8d40b4712b7fc2508b5645af112ed4613132974f913064f31063407e9535a0. Actual operator computation on the composed source admitted this pair without mocked Git/schema lookup. The unit test uses an independently measured fixed fixture rather than asserting every future HEAD remains that contract.

Old renderer plus a new snapshot containing explicit clocks is incompatible and forbidden. Restore the verified old pair through paired recovery; after editor writes, restoration must preserve new writes. The live release still requires canonical main CI, an admitted published release, a quiesced backup, protected host preparation and post-activation checks.

Full CMS CI initially exposed 24 older fixtures that omitted the newly required explicit zone. Three test files were aligned without runtime/importer changes; the original published-city reimport trigger is retained as a negative test that verifies published data survives refusal. The complete local CMS suite then passed: 633 tests, 632 passed, zero failed, one private-inventory skip. Final PR/main CI remains a release gate.
