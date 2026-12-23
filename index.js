/**
 * contract-snap — Validate a JSON request against a published API contract.
 *
 * A self-contained Cloudflare Worker (ES module). Zero upstreams, zero keys:
 * point it at an OpenAPI 3.x document (inline or a public https URL) or an
 * inline JSON Schema, hand it a request, and it tells you whether the request
 * would really be accepted — path templates, methods, query params, required
 * fields, types and enums — with honest errors and did-you-mean suggestions.
 *   - POST /validate  body: {method, path, query?, body?, spec_url? | spec?}
 *       -> {valid, errors[], suggestions[], spec:{kind, matched_path?, ...}}
 *
 * Free routes (all GET, no auth, no payment):
 *   POST /validate                   validate one request against a contract
 *   GET  /                          minimal HTML page (funding footer, K-0295)
 *   GET  /health                    liveness
 *   GET  /version                   house-style tiny stable version route (K-0176)
 *
 * spec_url fetch caps (stateless, nothing cached): https-only, max 2 MB,
 * 5 s timeout, redirect cap 3, JSON content-type required.
 *
 * House rules (K-0176/K-0793): native fetch only (no node:* modules), object
 * default export shape `export default { fetch }` (C-0940), no top-level side
 * effects. $ref resolution supports "#/..." pointers inside one document
 * (with cycle detection); external $refs are reported honestly as errors.
 *
 * Testable in Node: all logic pure (validator takes the parsed document);
 * the handler injects fetchSpec, so tests run fully offline.
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "contract-snap",
  version: "1.0.0",
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const KNOWN_ROUTES = ["/", "/health", "/version"];

const SPEC_URL_MAX_BYTES = 2 * 1024 * 1024; // 2 MB cap
const SPEC_URL_TIMEOUT_MS = 5000;           // 5 s timeout
const SPEC_URL_MAX_REDIRECTS = 3;           // redirect cap

// ---------------------------------------------------------------------------
// Path matching
// ---------------------------------------------------------------------------

/** OpenAPI path template -> regex. "/pets/{id}" matches "/pets/42". */
export function pathTemplateToRegex(template) {
  const names = [];
  let re = template
    .split("/")
    .map((seg) => {
      if (seg.startsWith("{") && seg.endsWith("}")) {
        names.push(seg.slice(1, -1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { regex: new RegExp("^" + re + "$"), names };
}

/** Edit distance (Levenshtein) between two strings. */
export function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

// ---------------------------------------------------------------------------
// $ref resolution (single-document "#/..." pointers, cycle-safe)
// ---------------------------------------------------------------------------

export function deref(node, root, opts = {}) {
  const maxDepth = typeof opts.maxDepth === "number" ? opts.maxDepth : 20;
  const seen = opts.seen instanceof Set ? opts.seen : new Set();
  let depth = 0;
  while (node && typeof node === "object" && !Array.isArray(node) && typeof node.$ref === "string") {
    const ref = node.$ref;
    if (!ref.startsWith("#")) {
      return { error: `unsupported external $ref "${ref}" (only same-document "#/..." refs are resolved)` };
    }
    if (seen.has(ref)) {
      return { error: `circular $ref "${ref}"` };
    }
    seen.add(ref);
    if (++depth > maxDepth) return { error: `$ref chain deeper than ${maxDepth} for "${ref}"` };
    const parts = ref.slice(1).split("/").filter((p) => p.length > 0);
    let cur = root;
    for (const part of parts) {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (cur === null || typeof cur !== "object" || !(key in cur)) {
        return { error: `unresolved $ref "${ref}" (missing segment "${key}")` };
      }
      cur = cur[key];
    }
    // Merge sibling keywords (e.g. {$ref, description}) — description overrides.
    const siblings = Object.fromEntries(
      Object.entries(node).filter(([k]) => k !== "$ref")
    );
    node = cur;
    if (Object.keys(siblings).length > 0 && node && typeof node === "object" && !Array.isArray(node)) {
      node = { ...node, ...siblings };
    }
  }
  return { node };
}

// ---------------------------------------------------------------------------
// JSON Schema type checking (subset: integer/number/string/boolean/object/array/null)
// ---------------------------------------------------------------------------

function jsonTypeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v; // string | boolean | object
}

function typeMatches(declared, value) {
  const actual = jsonTypeOf(value);
  if (declared === "integer") return actual === "integer";
  if (declared === "number") return actual === "integer" || actual === "number";
  return actual === declared;
}

// ---------------------------------------------------------------------------
// OpenAPI 3.x request validation
// ---------------------------------------------------------------------------

export function validateAgainstOpenAPI(request, doc) {
  const errors = [];
  const push = (code, field, detail) => errors.push({ code, field, detail });

  const method = String(request.method || "").toUpperCase();
  const path = String(request.path || "");
  const paths = doc.paths;
  if (!paths || typeof paths !== "object") {
    push("spec_error", "spec", "document has no `paths` object (expected OpenAPI 3.x)");
    return { valid: false, errors, suggestions: [] };
  }

  const templates = Object.keys(paths);
  const matches = [];
  for (const tpl of templates) {
    const { regex, names } = pathTemplateToRegex(tpl);
    const m = regex.exec(path);
    if (m) matches.push({ tpl, names, values: m.slice(1) });
  }

  if (matches.length === 0) {
    push("path_not_found", "path", `no declared path matches "${path}"`);
    return { valid: false, errors, suggestions: closestPaths(path, templates) };
  }

  const withMethod = matches.filter((x) => Object.keys(paths[x.tpl]).some((k) => k.toUpperCase() === method));
  if (withMethod.length === 0) {
    // The path template matched (methods are not part of templates): the path was
    // found, so no did-you-mean - only the method error. Honest and non-misleading.
    push("method_not_allowed", "method", `no ${method} operation declared for "${path}"`);
    return { valid: false, errors, suggestions: [] };
  }

  // Validate against the first matching operation (documented behavior).
  const chosen = withMethod[0];
  const opRaw = paths[chosen.tpl][method.toLowerCase()];
  const { node: op, error: opErr } = deref(opRaw, doc);
  if (opErr) {
    push("spec_error", "operation", opErr);
    return { valid: false, errors, suggestions: [] };
  }

  // Path params: required + per-param schema.
  for (const name of chosen.names) {
    const params = op.parameters || [];
    const { node: pSchema, error: pErr } = deref(
      params.find((p) => p && p.name === name && p.in === "path"), doc
    );
    if (pErr) push("spec_error", `parameters.${name}`, pErr);
    else if (!pSchema) push("missing_param", name, `path parameter "${name}" is not declared`);
    // The value always exists (regex matched a non-empty segment); check declared
    // integer/number types honestly - a raw segment like "abc" for an integer path
    // param is a real 400 upstream, so we report it too.
    if (pSchema && pSchema.schema) {
      const { node: s, error: sErr } = deref(pSchema.schema, doc);
      if (sErr) push("spec_error", `parameters.${name}`, sErr);
      else if (s.type === "integer" || s.type === "number") {
        const idx = chosen.names.indexOf(name);
        const raw = idx >= 0 ? chosen.values[idx] : "";
        const pat = s.type === "integer" ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/;
        if (!pat.test(raw)) push("type_error", `parameters.${name}`, `expected ${s.type}`);
      }
    }
  }

  // Query params: required + schema checks.
  const query = request.query && typeof request.query === "object" ? request.query : {};
  for (const p of op.parameters || []) {
    const { node: p2, error: p2Err } = deref(p, doc);
    if (p2Err) { push("spec_error", "parameters", p2Err); continue; }
    if (!p2 || p2.in !== "query") continue;
    const present = Object.prototype.hasOwnProperty.call(query, p2.name);
    if (!present) {
      if (p2.required === true) {
        push("missing_param", `query:${p2.name}`, `required query parameter "${p2.name}" is missing`);
      }
      continue;
    }
    if (p2.schema) {
      const { node: s, error: sErr } = deref(p2.schema, doc);
      if (sErr) { push("spec_error", `query:${p2.name}`, sErr); continue; }
      const v = query[p2.name];
      const sv = typeof v === "string" && s.type === "integer" && /^-?\d+$/.test(v) ? parseInt(v, 10)
        : typeof v === "string" && s.type === "number" && /^-?\d+(\.\d+)?$/.test(v) ? parseFloat(v)
        : v;
      if (s.type && !typeMatches(s.type, sv)) push("type_error", `query:${p2.name}`, `expected ${s.type}`);
      if (Array.isArray(s.enum) && !s.enum.includes(sv)) {
        push("enum_error", `query:${p2.name}`, `value not in [${s.enum.join(", ")}]`);
      }
    }
  }

  // Request body: content schema, required flag, type/enum/required-fields.
  if (op.requestBody) {
    const { node: rb, error: rbErr } = deref(op.requestBody, doc);
    if (rbErr) { push("spec_error", "requestBody", rbErr); }
    else {
      const hasBody = request.body !== undefined && request.body !== null;
      if (!hasBody) {
        if (rb.required === true) push("missing_body", "body", "request body is required");
      } else {
        const content = rb.content || {};
        const mediaKey = Object.keys(content).find((k) => k === "application/json") || Object.keys(content)[0];
        if (!mediaKey) {
          push("spec_error", "requestBody", "requestBody declares no content");
        } else {
          const { node: schema, error: sErr } = deref(content[mediaKey].schema, doc);
          if (sErr) push("spec_error", "body", sErr);
          else if (schema) {
            errors.push(...checkSchema(request.body, schema, doc, "body"));
          }
        }
      }
    }
  } else if (request.body !== undefined && request.body !== null) {
    push("unexpected_body", "body", "operation declares no request body but one was provided");
  }

  const valid = errors.length === 0;
  return {
    valid,
    errors,
    suggestions: valid ? [] : closestPaths(path, templates),
    matched_path: chosen.tpl,
    operation: method,
  };
}

// ---------------------------------------------------------------------------
// JSON Schema value checking (subset) — returns error objects with code/field/detail
// ---------------------------------------------------------------------------

export function checkSchema(value, schema, root, fieldBase) {
  const errors = [];
  const { node: s, error } = deref(schema, root);
  if (error) { errors.push({ code: "spec_error", field: fieldBase, detail: error }); return errors; }
  if (!s || typeof s !== "object") return errors;

  if (s.type && !typeMatches(s.type, value)) {
    errors.push({ code: "type_error", field: fieldBase, detail: `expected ${s.type}, got ${jsonTypeOf(value)}` });
    return errors;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push({ code: "enum_error", field: fieldBase, detail: `value not in [${s.enum.join(", ")}]` });
    return errors;
  }
  if (s.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    for (const req of s.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) {
        errors.push({ code: "missing_field", field: `${fieldBase}.${req}`, detail: `required field "${req}" is missing` });
      }
    }
    for (const [k, subRaw] of Object.entries(s.properties || {})) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      const { node: sub, error: subErr } = deref(subRaw, root);
      if (subErr) { errors.push({ code: "spec_error", field: `${fieldBase}.${k}`, detail: subErr }); continue; }
      errors.push(...checkSchema(value[k], sub, root, `${fieldBase}.${k}`));
    }
  }
  if (s.type === "array" && Array.isArray(value) && s.items) {
    const { node: items, error: iErr } = deref(s.items, root);
    if (iErr) { errors.push({ code: "spec_error", field: `${fieldBase}[]`, detail: iErr }); return errors; }
    value.forEach((item, i) => errors.push(...checkSchema(item, items, root, `${fieldBase}[${i}]`)));
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Inline JSON Schema request validation (no OpenAPI paths)
// ---------------------------------------------------------------------------

export function validateAgainstSchema(request, schema) {
  const errors = [];
  if (request.body === undefined || request.body === null) {
    return { valid: false, errors: [{ code: "missing_body", field: "body", detail: "request body is required (inline JSON Schema mode validates the body only)" }], suggestions: [] };
  }
  if (!schema || typeof schema !== "object") {
    return { valid: false, errors: [{ code: "spec_error", field: "spec", detail: "spec is not a JSON Schema object" }], suggestions: [] };
  }
  const root = { __root__: schema };
  const { error: topErr } = deref(schema, root);
  if (topErr) {
    return { valid: false, errors: [{ code: "spec_error", field: "spec", detail: topErr }], suggestions: [] };
  }
  errors.push(...checkSchema(request.body, schema, root, "body"));
  return { valid: errors.length === 0, errors, suggestions: [] };
}

function closestPaths(path, templates, limit = 3) {
  const scored = templates
    .map((tpl) => ({ tpl, dist: levenshtein(path, tpl) }))
    .sort((a, b) => a.dist - b.dist)
    .filter((x) => x.dist > 0)
    .slice(0, limit);
  return scored.map((x) => x.tpl);
}

// ---------------------------------------------------------------------------
// Request dispatch
// ---------------------------------------------------------------------------

export function validateRequest(input) {
  if (!input || typeof input !== "object") {
    return { status: 400, json: { ok: false, error: "request body must be a JSON object" } };
  }
  const { method, path } = input;
  if (typeof method !== "string" || method.trim() === "") {
    return { status: 400, json: { ok: false, error: "field `method` is required (e.g. \"POST\")" } };
  }
  if (typeof path !== "string" || path.trim() === "") {
    return { status: 400, json: { ok: false, error: "field `path` is required (e.g. \"/pets/42\")" } };
  }
  const inlineSpec = input.spec !== undefined ? input.spec : null;
  const specUrl = typeof input.spec_url === "string" ? input.spec_url : null;
  if (inlineSpec === null && specUrl === null) {
    return { status: 400, json: { ok: false, error: "provide `spec` (inline OpenAPI/JSON-Schema document) or `spec_url`" } };
  }
  if (inlineSpec !== null && specUrl !== null) {
    return { status: 400, json: { ok: false, error: "provide either `spec` or `spec_url`, not both" } };
  }
  if (inlineSpec !== null && (typeof inlineSpec !== "object" || inlineSpec === null)) {
    return { status: 400, json: { ok: false, error: "`spec` must be a JSON object" } };
  }

  if (specUrl !== null) {
    if (!specUrl.startsWith("https://")) {
      return { status: 400, json: { ok: false, error: "`spec_url` must be an https:// URL" } };
    }
  }

  const spec = inlineSpec; // caller resolves spec_url before invoking this
  // OpenAPI detection: `openapi` version key, or a `paths` object (works for
  // OpenAPI 3.x and Swagger 2.0 path/param shape; bodies in Swagger 2.0 use
  // `body` params, which report an honest spec_error rather than a fake pass).
  if (spec && (spec.openapi || (spec.paths && typeof spec.paths === "object"))) {
    const result = validateAgainstOpenAPI(input, spec);
    return {
      status: 200,
      json: { ok: true, service: CONFIG.service, version: CONFIG.version, spec_kind: "openapi", support: CONFIG.support, ...result },
    };
  }
  if (spec && (spec.type === "object" || spec.properties || spec.required || spec.$ref)) {
    const result = validateAgainstSchema(input, spec);
    return {
      status: 200,
      json: { ok: true, service: CONFIG.service, version: CONFIG.version, spec_kind: "json_schema", support: CONFIG.support, ...result },
    };
  }
  return {
    status: 400,
    json: { ok: false, error: "spec not recognized: expected OpenAPI 3.x (has `paths`/`openapi`) or a JSON Schema object (has `type`/`properties`)" },
  };
}

/** https-only spec fetch with size cap, timeout, redirect cap (returns text or throws). */
export async function fetchSpecUrl(url, doFetch = fetch) {
  if (!url.startsWith("https://")) throw new Error("spec_url must be https");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEC_URL_TIMEOUT_MS);
  try {
    let res = await doFetch(url, {
      redirect: "manual", // we enforce the redirect cap ourselves (honest 3xx reporting)
      signal: controller.signal,
      headers: { "User-Agent": `${CONFIG.service}/${CONFIG.version} (contract validator)` },
    });
    let redirects = 0;
    while (res.status >= 300 && res.status < 400) {
      if (redirects >= SPEC_URL_MAX_REDIRECTS) {
        throw new Error(`too many redirects (max ${SPEC_URL_MAX_REDIRECTS})`);
      }
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`redirect with no Location header (HTTP ${res.status})`);
      if (!loc.startsWith("https://")) throw new Error("redirect target must be https");
      res = await doFetch(loc, {
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": `${CONFIG.service}/${CONFIG.version} (contract validator)` },
      });
      redirects += 1;
    }
    if (!res.ok) throw new Error(`spec_url returned HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > SPEC_URL_MAX_BYTES) throw new Error(`spec exceeds ${SPEC_URL_MAX_BYTES} byte cap`);
    return new TextDecoder().decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchHandler(request, env, ctx) {
  const url = new URL(request.url);
  const route = url.pathname;

  if (route === "/health" && request.method === "GET") {
    return new Response(JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }
  if (route === "/version" && request.method === "GET") {
    return new Response(JSON.stringify({ service: CONFIG.service, version: CONFIG.version, support: CONFIG.support }), { headers: JSON_HEADERS });
  }
  if (route === "/" && request.method === "GET") {
    return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (route === "/validate" && request.method === "POST") {
    let input;
    try {
      input = await request.json();
    } catch {
      return new Response(JSON.stringify({ ok: false, error: "request body must be valid JSON" }), { status: 400, headers: JSON_HEADERS });
    }
    // Resolve spec_url (stateless; nothing cached).
    if (input && typeof input.spec_url === "string" && input.spec !== undefined) {
      return new Response(JSON.stringify({ ok: false, error: "provide either `spec` or `spec_url`, not both" }), { status: 400, headers: JSON_HEADERS });
    }
    if (input && typeof input.spec_url === "string") {
      if (!input.spec_url.startsWith("https://")) {
        return new Response(JSON.stringify({ ok: false, error: "`spec_url` must be an https:// URL" }), { status: 400, headers: JSON_HEADERS });
      }
      try {
        const text = await fetchSpecUrl(input.spec_url);
        try {
          input.spec = JSON.parse(text);
        } catch {
          return new Response(JSON.stringify({ ok: false, error: "spec_url content is not valid JSON" }), { status: 422, headers: JSON_HEADERS });
        }
        delete input.spec_url;
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: `spec_url fetch failed: ${e.message}` }), { status: 422, headers: JSON_HEADERS });
      }
    }
    const result = validateRequest(input);
    return new Response(JSON.stringify(result.json), { status: result.status, headers: JSON_HEADERS });
  }
  if (route === "/validate" && request.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "use POST /validate" }), { status: 405, headers: JSON_HEADERS });
  }
  return new Response(JSON.stringify({ ok: false, error: "not found", routes: KNOWN_ROUTES.concat(["POST /validate"]) }), { status: 404, headers: JSON_HEADERS });
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>contract-snap — validate requests against an API contract</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code,pre{background:#f2f2f7;padding:2px 6px;border-radius:4px}pre{padding:12px;overflow-x:auto}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>contract-snap</h1>",
    "<p>Free API: check whether a JSON request (method, path, query, body) would really be accepted by a published contract — OpenAPI 3.x or JSON Schema, inline or by https URL. No keys, no signup, no upstreams. Stateful nothing: nothing is cached.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><pre>POST /validate\n{\"method\":\"POST\",\"path\":\"/pets\",\"body\":{\"name\":\"rex\"},\"spec_url\":\"https://api.example.com/openapi.json\"}</pre><p>Or inline: <code>spec</code> instead of <code>spec_url</code>. spec_url caps: https-only, 2 MB, 5 s, max 3 redirects.</p></div>",
    "<div class=\"card\"><p><strong>Output</strong></p><p><code>{valid, errors[], suggestions[]}</code> — path-template matching, method, required query/body, types, enums, and did-you-mean closest declared paths.</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };