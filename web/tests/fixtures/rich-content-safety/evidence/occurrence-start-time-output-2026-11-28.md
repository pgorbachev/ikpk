# Occurrence start-time dist gate alignment

Reviewed source: PR #555 at `a787652565ccd6b9bda8f944f91428a1a7ad55e5`.
Build input: the CI content snapshot copied to `/private/tmp/ikpk-occurrence-ci-snapshot-a787`, `CHAT_LOADER_SRC=none`.

The old output identity `script|type=module|body:0c57f3cba76b46de` was attributed to `News.astro:L139` by the earlier bundled-module projection. The current output proves that this occurrence belongs to `StartVisibility.astro:L1`: it loads `/_astro/StartVisibility.astro_astro_type_script_index_0_lang.BNXiiXit.js`. The asset contains the occurrence time-zone/boundary calculation and start visibility refresh code. Its SHA-256 is `6bca978b9b5a7e8598cb0e1b6147f84966522f0c0db7acca59b35b24d6588143`. News remains a distinct inline module with body identity `ac0ef609df54b089` and the news-slider selectors.

The reviewed registry update changes exactly 160 rules from that old body to the exact external src, type=module, empty-body identity and the StartVisibility source slot. All 11,237 rules retain their route, placement, count and build profiles. No wildcard or provenance/matching rule changes. There are 154 affected production rules and 160 demo rules.

The controlled fixture now builds at 11:00 Moscow, after the accepted 10:00 local boundary for its same-day occurrence with no specified time. It retains the existing assertions excluding started offers, and still checks future dates and manager fallback. Each concurrent controlled build receives its own Astro sync and Vite cache through a temporary config importing the production config.

The ordinary historical seminar parity assertion checks structure. The controlled parity scenario derives the exact expected start-date multiset from its own normalized snapshot, immutable fixture buildNow and scheduleBelongsToSeminar identity resolution. It proves both online webinar and in-person seminar CTA labels, plus the visible empty panel and both phone links from the controlled snapshot. This avoids comparing an earlier build with a later wall clock.

Validation logs are local handoff artifacts: initial RED `/tmp/ikpk-occurrence-dist-local.log`; targeted GREEN `/tmp/ikpk-dist-align-targeted-final.log` (29 passed, 1 skipped); existing hazard/projection negative tests `/tmp/ikpk-dist-align-negative.log` (126 passed). Full production dist suite: 27 files passed, 298 tests passed, 6 skipped. ESLint passed for both changed TypeScript files. Full production build and dist suite logs: `/tmp/ikpk-dist-align-build.log`, `/tmp/ikpk-dist-align-full.log`.

Demo cross-check: `CONTENT_SNAPSHOT_DIR=/private/tmp/ikpk-occurrence-ci-snapshot-a787 npm run build:demo` and `npx vitest run --config vitest.demo.config.ts tests/rich-content-hazard.demo.test.ts` passed. The demo StartVisibility asset has the same name and SHA-256 as production. Logs: `/tmp/ikpk-dist-align-demo-build.log`, `/tmp/ikpk-dist-align-demo-hazard.log`.

Scoped parity follow-up: the controlled scenario failed with the old `new Date()` expectation (two rendered future cards against zero wall-clock candidates), `/tmp/ikpk-parity-clock-red.log`. Using the fixture build clock, the relevant parity/seminar-date/month build checks pass: four files, 29 tests passed, one remote-only test skipped (`/tmp/ikpk-parity-clock-final.log`). Changed TypeScript ESLint passes (`/tmp/ikpk-parity-clock-lint.log`). No runtime, package or registry changes in this follow-up.
