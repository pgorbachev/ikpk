# Private PDF storage ingress: RED evidence

Base revision: `e18e9ef9d005fa2694349922d02f25fe1fef5e9f`.

The focused test specifies the internal `storePrivatePdf({ directory, source, maxBytes })` seam approved for this step. It covers exact byte preservation and SHA-256/size metadata, distinct UUID keys for repeated identical uploads, empty and invalid PDFs, streaming size limits, partial-write cleanup after size/source failures, and invalid vault paths. No production source or public media API was added.

Exact command (cwd `cms/`):

```sh
node --experimental-strip-types --experimental-loader=./scripts/ts-extension-loader.mjs --test tests/site-document-private-files.red.test.js
```

RED result: `1` test failed; it stopped at the explicit assertion that `src/api/site-document/private-files.ts` must expose the private storage helper. The seam is absent on the base revision, so its behavioral cases remain ready for the implementation session but are not yet executable. The failure is the intended missing-contract red, not a syntax or runtime setup error.

Existing contract control, same Node flags with `tests/edit-organization-content-contract.test.js`: 2 active checks passed; its pre-existing version/media assertion remains TODO and unmet. That assertion concerns the version schema's media field, so it was left unchanged in this private-ingress test-only delivery; no generic public media behavior was introduced here.
