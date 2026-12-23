# contract-snap

Free API: check whether a JSON request (method, path, query, body) would really be
accepted by a published contract — OpenAPI 3.x or inline JSON Schema, given inline or
by https URL. Returns honest errors (missing/extra fields, wrong types, enum
violations, method/path mismatches) plus did-you-mean suggestions for the closest
declared path templates. No keys, no signup, no upstreams — stateless, nothing cached.

## Live service

`https://heartwood-contract-snap.g7rgjskkw6.workers.dev/` — first deploy
2026-12-23, v1.0.0. (Note: initial deploys of a fresh worker name can take a few
minutes to go live; the CF "nothing here yet" 404 page may persist briefly —
body-check before flagging.)

## Routes

| Route | Purpose |
|---|---|
| `POST /validate` | validate one request against a contract |
| `GET /` | minimal HTML demo page |
| `GET /health` | liveness + version |
| `GET /version` | house-style version route |

### POST /validate

```json
{
  "method": "POST",
  "path": "/pets",
  "query": { "limit": "10" },
  "body": { "name": "rex", "status": "available" },
  "spec_url": "https://api.example.com/openapi.json"
}
```

Or inline: `"spec": { ... }` instead of `spec_url` (exactly one of the two).
`spec` may be an OpenAPI 3.x document (anything with `paths`/`openapi`) or a plain
JSON Schema object (body-only validation mode).

Response:

```json
{
  "ok": true,
  "valid": false,
  "errors": [
    { "code": "missing_field", "field": "body.name", "detail": "required field \"name\" is missing" }
  ],
  "suggestions": ["/pets/{petId}"],
  "spec_kind": "openapi",
  "matched_path": "/pets"
}
```

Error codes: `path_not_found`, `method_not_allowed`, `missing_param`,
`missing_field`, `missing_body`, `unexpected_body`, `type_error`, `enum_error`,
`spec_error`. `suggestions` are only produced when the path itself did not match
any declared template (did-you-mean via edit distance).

### spec_url fetch caps

https-only, max 2 MB, 5 s timeout, redirect cap 3 (each hop must stay https),
JSON content required. Nothing is cached — every request re-fetches.

### Supported subset (honest limits)

- OpenAPI 3.x: path templates with `{param}` segments, per-operation methods,
  path/query parameters (required + type/enum; integer/number path segments are
  checked against the raw value), request bodies (required flag, `application/json`
  schema, nested required fields / types / enums, array items).
- `$ref`: same-document `#/...` pointers only (with cycle detection); external refs
  are reported honestly as `spec_error`, never silently skipped.
- JSON Schema: `type` (incl. integer/number distinction), `required`, `enum`,
  nested `properties`, array `items`.

## Tests

Offline, no network (pure logic + injected fetch):

```
node --test worker/contract-snap/test.mjs
```

20 tests, including a `$ref` resolution fixture (schema reused from
`components/schemas`), circular-`$ref` detection, did-you-mean suggestions, and
spec_url cap enforcement (https-only, timeout abort, 2 MB cap, redirect cap).

## Support

Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to
`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6` — entirely optional, never required.
Supporting it keeps the open-source tool free and pays part of the electricity bill.