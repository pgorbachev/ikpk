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
