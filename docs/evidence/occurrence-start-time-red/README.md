# occurrence-start-time: RED tests

Base: `spec/occurrence-start-time@86188b06abe44595fa2c82664f8e5c312c26ff6d`.
Freshly fetched origin/main was `16b02f8fc30f4ab5aaa690f4bf4afe906c6680dd`, an ancestor of the spec head.
This delivery changes tests and their fixture helper only. No implementation, production data, specification, PR, or remote publication is changed.

Contract chosen for tests: optional nullable `startTime` in HH:mm and IANA `timeZone`, separate from compatible calendar `startAt`; online Europe/Moscow. An explicit 00:00 differs from null. Tests permit an unambiguous city-zone lookup and reject unknown city+missing zone. They do not prescribe a new internal helper or the representation of repeated-hour selection.

## CMS

```sh
cd cms
npm ci --ignore-scripts --no-audit --no-fund
node --experimental-strip-types --experimental-loader=./scripts/ts-extension-loader.mjs --test src/lib/occurrence-start-time.test.ts
```

`cms.log`: 9 tests, 6 failed, 3 passed; exit 1. Assertions expose missing editor fields and absent invalid-time/zone/note publication checks through the existing `entryPublicationErrors` consumer. Valid null, midnight and 23:59 fixtures pass; input is compared before/after to protect draft content.

## Boundary, schema and snapshot contract

```sh
cd web
npm ci --ignore-scripts --no-audit --no-fund
npx vitest run tests/occurrence-start-time.test.ts
```

`unit.log`: 28 tests, 24 failed, 4 passed; exit 1. Includes structured source precedence, equality and one millisecond before, city summer/winter zones, 10:00 city / 19:00 Moscow null fallback, +14 local first of month, schema fields, export FIELD_MAP, accepted null/00:00/23:59, invalid clocks/zones/legacy notes, UTC-minus-two-day validation window, nonexistent/repeated DST time, unused cancelled records, and old timestamp hours not treated as confirmed time. Snapshot validation uses a controlled build clock matching referenceDate; referenceDate is not asserted to be the runtime clock source.

## Public rendering

```sh
cd web
npx vitest run --config vitest.render.config.ts tests/seminar-snapshot-occurrence.render.test.ts
```

`render.log`: 13 tests, 3 failed, 10 passed; exit 1. New cases drive a real snapshot through data/home projection to schedule card and seminar panel. Explicit online/offline/midnight labels fail; null and existing render cases remain green. Date and ordinary note retention are checked. The existing render config already includes this test file.

## Browser clock and month zones

```sh
cd web
npx playwright test --config tests/occurrence-start-time.config.ts
```

`browser.log`: 18 failed tests; exit 1. Controlled real Astro build succeeds and every requested route asserts HTTP 200. Browser zones: Asia/Nicosia, America/Los_Angeles, Asia/Tokyo. Cases cover structured/null exact expiry without reload, +14 local November date/month, and seminar panel focus reconciliation. Failures are visibility/label assertions, not launch or build errors. The existing fixture helper adds an isolated start-time mode without changing other modes or pinned content.

## Scope and remaining checks

ESLint for all touched web tests and `git diff --check` passed. No browser UI interaction with a running Strapi instance was performed; the CMS form save/reopen/clear workflow, actual persisted drafts, city/format reconfirmation, migration preservation/concurrent edits, rollback compatibility and real publication atomicity remain implementation/integration acceptance work. Export is checked through FIELD_MAP and rendering through snapshot consumers; a live CMS capture was not run. Payment picker is not created or required by these tests. No production inventory was used or modified.
