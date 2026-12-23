/**
 * Offline tests for contract-snap (no network; all logic pure or fetch-injected).
 * Run: node --test worker/contract-snap/test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG, pathTemplateToRegex, levenshtein, deref, checkSchema,
  validateAgainstOpenAPI, validateAgainstSchema, validateRequest,
  fetchSpecUrl, fetchHandler,
} from "./index.js";

// --- Fixtures ---------------------------------------------------------------

const PETSTORE = {
  openapi: "3.0.3",
  paths: {
    "/pets": {
      get: {
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "status", in: "query", required: true, schema: { type: "string", enum: ["available", "pending", "sold"] } },
        ],
        responses: { "200": { description: "ok" } },
      },
      post: {
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } },
        },
        responses: { "201": { description: "created" } },
      },
    },
    "/pets/{petId}": {
      get: {
        parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }],
        responses: { "200": { description: "ok" } },
      },
    },
    "/store/order": {
      post: {
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
        },
        responses: { "200": { description: "ok" } },
      },
    },
  },
  components: {
    schemas: {
      NewPet: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
          tag: { type: "string" },
          status: { type: "string", enum: ["available", "pending", "sold"] },
        },
      },
      Order: {
        type: "object",
        required: ["petId", "quantity"],
        properties: {
          petId: { type: "integer" },
          quantity: { type: "integer" },
          ship: { type: "boolean" },
        },
      },
    },
  },
};

const INLINE_SCHEMA = {
  type: "object",
  required: ["email"],
  properties: {
    email: { type: "string" },
    age: { type: "integer" },
    role: { type: "string", enum: ["admin", "user"] },
    tags: { type: "array", items: { type: "string" } },
  },
};

// --- Unit: path templates ----------------------------------------------------

test("pathTemplateToRegex matches params and rejects over/under segments", () => {
  const { regex, names } = pathTemplateToRegex("/pets/{petId}");
  assert.deepEqual(names, ["petId"]);
  assert.ok(regex.test("/pets/42"));
  assert.ok(regex.test("/pets/abc-def"));
  assert.ok(!regex.test("/pets"));
  assert.ok(!regex.test("/pets/42/extra"));
  assert.ok(!regex.test("/petz/42"));
});

test("levenshtein: identity, single edits, empty", () => {
  assert.equal(levenshtein("abc", "abc"), 0);
  assert.equal(levenshtein("/pets", "/pet"), 1);
  assert.equal(levenshtein("/pets", "/petss"), 1);
  assert.equal(levenshtein("/store/order", "/pets/order"), 5);
  assert.equal(levenshtein("/store/order", "/store/orders"), 1);
  assert.equal(levenshtein("", "abc"), 3);
});

// --- Unit: $ref resolution ---------------------------------------------------

test("deref: resolves #/components/schemas refs and merges sibling keywords", () => {
  const { node } = deref({ $ref: "#/components/schemas/NewPet", description: "a new pet" }, PETSTORE);
  assert.equal(node.type, "object");
  assert.deepEqual(node.required, ["name"]);
  assert.equal(node.description, "a new pet"); // sibling merged
});

test("deref: external refs and unresolvable pointers are honest errors", () => {
  assert.match(deref({ $ref: "https://example.com/other.json#/x" }, PETSTORE).error, /external/);
  assert.match(deref({ $ref: "#/components/schemas/Nope" }, PETSTORE).error, /unresolved/);
});

test("deref: circular refs are caught, not looped", () => {
  const doc = { a: { $ref: "#/b" }, b: { $ref: "#/a" } };
  assert.match(deref(doc.a, doc).error, /circular/);
});

// --- Unit: JSON Schema checking ---------------------------------------------

test("checkSchema: type, required, enum, nested array items", () => {
  const root = { __root__: INLINE_SCHEMA };
  assert.deepEqual(checkSchema({ email: "a@b.c" }, INLINE_SCHEMA, root, "body"), []);
  let errs = checkSchema({}, INLINE_SCHEMA, root, "body");
  assert.equal(errs.length, 1);
  assert.equal(errs[0].code, "missing_field");
  errs = checkSchema({ email: 42 }, INLINE_SCHEMA, root, "body");
  assert.equal(errs[0].code, "type_error");
  errs = checkSchema({ email: "a", role: "root" }, INLINE_SCHEMA, root, "body");
  assert.equal(errs[0].code, "enum_error");
  errs = checkSchema({ email: "a", tags: ["x", 7] }, INLINE_SCHEMA, root, "body");
  assert.equal(errs.length, 1);
  assert.equal(errs[0].field, "body.tags[1]");
});

// --- Unit: OpenAPI validation -------------------------------------------------

test("validateAgainstOpenAPI: valid POST /pets with $ref body schema passes", () => {
  const r = validateAgainstOpenAPI({ method: "POST", path: "/pets", body: { name: "rex", status: "available" } }, PETSTORE);
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.matched_path, "/pets");
});

test("validateAgainstOpenAPI: missing required field in $ref body is caught", () => {
  const r = validateAgainstOpenAPI({ method: "POST", path: "/pets", body: { status: "available" } }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "missing_field" && e.field === "body.name"));
});

test("validateAgainstOpenAPI: enum violation on body field", () => {
  const r = validateAgainstOpenAPI({ method: "POST", path: "/pets", body: { name: "rex", status: "flying" } }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "enum_error" && e.field === "body.status"));
});

test("validateAgainstOpenAPI: required query param missing + wrong type", () => {
  let r = validateAgainstOpenAPI({ method: "GET", path: "/pets", query: {} }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "missing_param" && e.field === "query:status"));
  r = validateAgainstOpenAPI({ method: "GET", path: "/pets", query: { status: "available", limit: "ten" } }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "type_error" && e.field === "query:limit"));
});

test("validateAgainstOpenAPI: valid query params pass (integer string coerced)", () => {
  const r = validateAgainstOpenAPI({ method: "GET", path: "/pets", query: { status: "sold", limit: "10" } }, PETSTORE);
  assert.equal(r.valid, true);
});

test("validateAgainstOpenAPI: integer path param type check on raw segment", () => {
  let r = validateAgainstOpenAPI({ method: "GET", path: "/pets/42" }, PETSTORE);
  assert.equal(r.valid, true);
  r = validateAgainstOpenAPI({ method: "GET", path: "/pets/abc" }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "type_error" && e.field === "parameters.petId"));
});

test("validateAgainstOpenAPI: method_not_allowed when path exists without method", () => {
  const r = validateAgainstOpenAPI({ method: "DELETE", path: "/pets" }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "method_not_allowed"));
});

test("validateAgainstOpenAPI: unexpected body on an operation without requestBody", () => {
  const r = validateAgainstOpenAPI({ method: "GET", path: "/pets/42", body: { x: 1 } }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "unexpected_body"));
});

test("validateAgainstOpenAPI: did-you-mean suggestions for near-miss paths", () => {
  const r = validateAgainstOpenAPI({ method: "POST", path: "/petz" }, PETSTORE);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.code === "path_not_found"));
  assert.ok(r.suggestions.includes("/pets"), `expected /pets in suggestions, got ${JSON.stringify(r.suggestions)}`);
  // DELETE /store/order: the path template matches (methods are not part of the
  // template), so the honest verdict is method_not_allowed with NO path
  // suggestions (the path itself was found).
  const m = validateAgainstOpenAPI({ method: "DELETE", path: "/store/order" }, PETSTORE);
  assert.ok(m.errors.some((e) => e.code === "method_not_allowed"));
  assert.deepEqual(m.suggestions, []);
  const m2 = validateAgainstOpenAPI({ method: "DELETE", path: "/store/orderz" }, PETSTORE);
  assert.ok(m2.errors.some((e) => e.code === "path_not_found"));
  assert.ok(m2.suggestions.includes("/store/order"));
});

// --- Inline JSON Schema mode ---------------------------------------------------

test("spec detection: paths-object without `openapi` key is treated as OpenAPI", () => {
  const sw2 = { swagger: "2.0", paths: { "/pets": { get: { responses: { "200": { description: "ok" } } } } } };
  const r = validateRequest({ method: "GET", path: "/pets", spec: sw2 });
  assert.equal(r.status, 200);
  assert.equal(r.json.valid, true);
  assert.equal(r.json.spec_kind, "openapi");
});

test("validateAgainstSchema: inline schema validates body only", () => {
  assert.equal(validateAgainstSchema({ method: "POST", path: "/x", body: { email: "a@b.c", age: 3 } }, INLINE_SCHEMA).valid, true);
  const bad = validateAgainstSchema({ method: "POST", path: "/x", body: { age: "old" } }, INLINE_SCHEMA);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.code === "type_error" && e.field === "body.age"));
  const missing = validateAgainstSchema({ method: "POST", path: "/x" }, INLINE_SCHEMA);
  assert.equal(missing.valid, false);
  assert.equal(missing.errors[0].code, "missing_body");
});

// --- Handler-level: validateRequest input contract -----------------------------

test("validateRequest: input contract errors (missing fields, both/neither spec)", () => {
  assert.equal(validateRequest({}).status, 400);
  assert.equal(validateRequest({ method: "GET", path: "/x" }).status, 400); // no spec
  assert.equal(validateRequest({ method: "GET", path: "/x", spec: PETSTORE, spec_url: "https://a.example/s.json" }).status, 400);
  assert.equal(validateRequest({ method: "GET", path: "/x", spec_url: "http://a.example/s.json" }).status, 400); // https-only
  const ok = validateRequest({ method: "GET", path: "/pets/42", spec: PETSTORE });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.valid, true);
  assert.equal(ok.json.spec_kind, "openapi");
  assert.equal(ok.json.service, CONFIG.service);
});

// --- Handler-level: routes + fetchSpecUrl caps ---------------------------------

test("fetchHandler: /version /health /landing /404 /405 are JSON/HTML, not fake-404 HTML", async () => {
  const mk = (path, method = "GET") => new Request("https://contract-snap.example" + path, { method });
  const v = await fetchHandler(mk("/version"));
  const vj = await v.json();
  assert.equal(v.status, 200);
  assert.equal(vj.version, CONFIG.version);
  assert.match(vj.support, /0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6/); // K-0295 /version surface
  const h = await (await fetchHandler(mk("/health"))).json();
  assert.equal(h.ok, true);
  const landing = await fetchHandler(mk("/"));
  assert.equal(landing.headers.get("Content-Type").startsWith("text/html"), true);
  const landingText = await landing.text();
  assert.match(landingText, /0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6/); // K-0295 footer
  const nf = await fetchHandler(mk("/nope"));
  assert.equal(nf.status, 404);
  const nm = await fetchHandler(mk("/validate", "GET"));
  assert.equal(nm.status, 405);
});

test("fetchHandler: POST /validate end-to-end with inline spec (valid + invalid)", async () => {
  const mkPost = (obj) => new Request("https://contract-snap.example/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj),
  });
  const good = await fetchHandler(mkPost({ method: "POST", path: "/store/order", body: { petId: 1, quantity: 2 }, spec: PETSTORE }));
  const gj = await good.json();
  assert.equal(good.status, 200);
  assert.equal(gj.valid, true);
  const bad = await fetchHandler(mkPost({ method: "POST", path: "/store/order", body: { petId: "x" }, spec: PETSTORE }));
  const bj = await bad.json();
  assert.equal(bad.status, 200);
  assert.equal(bj.valid, false);
  assert.ok(bj.errors.some((e) => e.code === "type_error" || e.code === "missing_field"));
  const garbage = await fetchHandler(new Request("https://contract-snap.example/validate", { method: "POST", body: "not json" }));
  assert.equal(garbage.status, 400);
});

test("fetchSpecUrl: https-only guard, timeout abort, size cap, redirect cap", { timeout: 15000 }, async () => {
  // https-only guard
  await assert.rejects(fetchSpecUrl("http://example.com/s.json"), /https/);
  // Timeout: injected fetch that never settles + 5s cap -> we simulate abort via signal.
  await assert.rejects(
    fetchSpecUrl("https://example.com/s.json", (u, opts) =>
      new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))))),
    /aborted/
  );
  // Size cap: injected fetch returns > 2MB.
  const big = new Response("x".repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(fetchSpecUrl("https://example.com/s.json", async () => big), /byte cap/);
  // Redirect cap: injected fetch always 302 to https.
  const looping = async () => new Response("", { status: 302, headers: { location: "https://example.com/loop" } });
  await assert.rejects(fetchSpecUrl("https://example.com/s.json", looping), /redirects/);
  // Redirect to non-https is refused.
  const evil = async () => new Response("", { status: 302, headers: { location: "http://example.com/x" } });
  await assert.rejects(fetchSpecUrl("https://example.com/s.json", evil), /https/);
  // Happy path.
  const okFetch = async () => new Response(JSON.stringify({ openapi: "3.0.0" }));
  const text = await fetchSpecUrl("https://example.com/s.json", okFetch);
  assert.equal(JSON.parse(text).openapi, "3.0.0");
});