# Occurrence time runtime verification

The separate RED delivery is recorded in `occurrence-start-time-red/README.md`.
Runtime uses nullable `startTime` (HH:mm), `timeZone` (IANA) and optional `startTimeOffset` for repeated local hours. Original datetime anchors retain their public calendar day.

Observed local checks:

- New boundary/schema/snapshot tests: 29 passing, including known-city zone mismatch rejection; related boundary, display and rich-content checks: 88 passing together.
- Public snapshot rendering: 13 passing.
- Browser occurrence timing: 18 passing across Asia/Nicosia, America/Los_Angeles and Asia/Tokyo, with a real controlled Astro build.
- CMS clock and real Strapi tests: 23 passing. The actual document service saves explicit midnight, clears time without changing the date, invalidates an old zone on city change, rejects publishing until confirmation, then publishes the confirmed zone and clock.
- Live snapshot capture, media capture, executable source registry and schedule display: 135 passing, including isolated capture/prebuild/build.
- Payment startup/release modes/persistence/rate checks: 76 passing after installing this worktree's payments dependencies. No payment implementation changes.
- CMS and web typechecking pass; CMS lint and targeted changed-web-file lint pass.

Source executable slot maintenance changed only 10 locations after added imports/markup. All 149 file/node/identity entries remain identical to the previous registry; output references were mapped to the corresponding new source locations. No new executable identity was approved by regeneration.

An earlier full web run had 10 failing files: missing new fields in old CMS stubs, missing payments dependencies, moved source slot locations, old midnight expectations and a detached registration-checker closure missing the shared CMS helper. Focused reruns cover the corrected runtime/fixture causes. The registration checker packaging is delivered separately by the host proof task; full CI and release checks remain required on the composed final revision.
