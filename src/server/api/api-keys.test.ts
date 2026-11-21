import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ApiKeyError, ApiKeyService, parseApiKey, presentedApiKey, routeAllowed } from "@/server/api/api-keys";
import { buildApi } from "@/server/api/app";
import { createVerifier } from "@/server/api/auth";
import { SYSTEM, withScope } from "@/server/db/pool";
import { registry } from "@/server/metrics";
import { createTestDatabase, type TestDatabase } from "@/server/testing/database";
import { testSecretStore } from "@/server/testing/fixtures";

const PEPPER = "pepper-pepper-pepper-pepper-pepper-0001";
let db: TestDatabase;
let api: FastifyInstance;
let keys: ApiKeyService;
let clock = Date.now();

beforeAll(async () => {
  db = await createTestDatabase();
  keys = new ApiKeyService({ pool: db.pool, pepper: PEPPER, environment: "test", cacheTtlMs: 0, touchIntervalMs: 0, now: () => clock });
  api = await buildApi({
    pool: db.pool,
    secrets: testSecretStore(db.pool),
    jobs: { send: async () => undefined },
    verify: createVerifier({ AUTH_MODE: "dev", DEV_JWT_SECRET: "dev-secret-dev-secret-dev-secret-0123" }),
    claims: { tenant: "loomit_publisher_id", roles: "roles" },
    corsOrigins: [],
    minN: 1,
    apiKeys: keys,
    apiKeyRateLimitPerMinute: 1000,
  });
});

afterAll(async () => {
  await api.close();
  await db.drop();
});

async function call(method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: object) {
  const response = await api.inject({ method, url, headers, payload });
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : null };
}

describe("API key helpers", () => {
  it("parses only well-formed keys", () => {
    const secret = "a".repeat(43);
    expect(parseApiKey(`rsk_prod_0123456789abcdef_${secret}`)).toEqual({ environment: "prod", keyId: "0123456789abcdef", secret });
    expect(parseApiKey(`rsk_prod_0123456789ABCDEF_${secret}`)).toBeNull();
    expect(parseApiKey(`rsk_prod_0123456789abcdef_${secret}x`)).toBeNull();
    expect(parseApiKey("Bearer abc")).toBeNull();
  });

  it("reads the key from Authorization: ApiKey or X-API-Key, never alongside a bearer token", () => {
    expect(presentedApiKey("ApiKey rsk_x", undefined)).toBe("rsk_x");
    expect(presentedApiKey(undefined, "rsk_y")).toBe("rsk_y");
    expect(presentedApiKey(undefined, ["rsk_z", "other"])).toBe("rsk_z");
    expect(presentedApiKey("Bearer jwt", "rsk_y")).toBeNull();
    expect(presentedApiKey(undefined, "  ")).toBeNull();
    expect(presentedApiKey(undefined, undefined)).toBeNull();
  });

  it("matches route allowlists by method and pattern", () => {
    expect(routeAllowed(null, "POST", "/v1/apps")).toBe(true);
    const routes = ["GET /v1/apps/*", "POST /v1/experiments/:experimentId/link", "* /v1/onboarding"];
    expect(routeAllowed(routes, "GET", "/v1/apps/:appId/timeseries")).toBe(true);
    expect(routeAllowed(routes, "POST", "/v1/apps")).toBe(false);
    expect(routeAllowed(routes, "POST", "/v1/experiments/:experimentId/link")).toBe(true);
    expect(routeAllowed(routes, "GET", "/v1/experiments/:experimentId/link")).toBe(false);
    expect(routeAllowed(routes, "DELETE", "/v1/onboarding")).toBe(true);
  });

  it("refuses weak configuration and invalid issue options", async () => {
    expect(() => new ApiKeyService({ pool: db.pool, pepper: "short", environment: "test" })).toThrow("API_KEY_PEPPER");
    expect(() => new ApiKeyService({ pool: db.pool, pepper: PEPPER, environment: "Prod!" })).toThrow("API_KEY_ENVIRONMENT");
    const base = { name: "loomit-core", roles: ["service" as const], createdBy: "test" };
    await expect(keys.issue({ ...base, name: "Bad Name" })).rejects.toThrow("client name");
    await expect(keys.issue({ ...base, roles: ["publisher"] })).rejects.toThrow("service or x3m_admin");
    await expect(keys.issue({ ...base, roles: [] })).rejects.toThrow("service or x3m_admin");
    await expect(keys.issue({ ...base, allowedPublishers: ["bad id"] })).rejects.toThrow("Invalid publisher");
    await expect(keys.issue({ ...base, allowedPublishers: [] })).rejects.toThrow("cannot be empty");
    await expect(keys.issue({ ...base, allowedRoutes: ["GET /admin"] })).rejects.toThrow("Invalid route");
    await expect(keys.issue({ ...base, allowedRoutes: [] })).rejects.toThrow("cannot be empty");
  });
});

describe("ApiKeyService", () => {
  it("stores only a digest and verifies the exact key", async () => {
    const { key, client } = await keys.issue({ name: "verify-test", roles: ["service"], createdBy: "test" });
    expect(key).toMatch(/^rsk_test_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    const stored = await withScope(db.pool, SYSTEM, (c) => c.query("select secret_digest::text as digest from api_client where key_id = $1", [client.keyId]));
    expect(stored.rows[0].digest).not.toContain(key.split("_").at(-1));
    await expect(keys.verify(key)).resolves.toMatchObject({ name: "verify-test", roles: ["service"] });

    const tampered = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
    await expect(keys.verify(tampered)).rejects.toMatchObject({ outcome: "invalid", status: 401 });
    await expect(keys.verify(key.replace("rsk_test_", "rsk_prod_"))).rejects.toMatchObject({ outcome: "wrong_environment" });
    await expect(keys.verify(key.replace(client.keyId, "ffffffffffffffff"))).rejects.toMatchObject({ outcome: "unknown" });
    await expect(keys.verify("nope")).rejects.toBeInstanceOf(ApiKeyError);

    const other = new ApiKeyService({ pool: db.pool, pepper: `${PEPPER}-other`, environment: "test", cacheTtlMs: 0 });
    await expect(other.verify(key)).rejects.toMatchObject({ outcome: "invalid" });
  });

  it("records use and audits issue, rotate and revoke", async () => {
    const { key, client } = await keys.issue({ name: "audit-test", roles: ["x3m_admin"], createdBy: "ops@x3m" });
    await keys.verify(key);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const used = await withScope(db.pool, SYSTEM, (c) => c.query("select last_used_at from api_client where key_id = $1", [client.keyId]));
    expect(used.rows[0].last_used_at).not.toBeNull();
    await keys.rotate("audit-test", "ops@x3m");
    await keys.revoke({ name: "audit-test" }, "ops@x3m");
    const log = await withScope(db.pool, SYSTEM, (c) =>
      c.query<{ action: string }>("select action from audit_log where target like 'audit-test%' or target = $1 order by id", [client.keyId]),
    );
    expect(log.rows.map((row) => row.action)).toEqual(["api_key.create", "api_key.create", "api_key.rotate", "api_key.revoke"]);
  });

  it("rotates with an overlap window, then the old key expires", async () => {
    const first = await keys.issue({ name: "rotate-test", roles: ["service"], allowedPublishers: ["pub-a"], rateLimitPerMinute: 50, createdBy: "test" });
    const second = await keys.rotate("rotate-test", "test", 60_000);
    expect(second.client).toMatchObject({ allowedPublishers: ["pub-a"], rateLimitPerMinute: 50 });
    await expect(keys.verify(first.key)).resolves.toBeTruthy();
    await expect(keys.verify(second.key)).resolves.toBeTruthy();
    clock += 120_000;
    try {
      await expect(keys.verify(first.key)).rejects.toMatchObject({ outcome: "expired" });
      await expect(keys.verify(second.key)).resolves.toBeTruthy();
    } finally {
      clock -= 120_000;
    }
    await expect(keys.rotate("no-such-client", "test")).rejects.toMatchObject({ status: 404 });
  });

  it("revokes by key id and lists keys of this environment only", async () => {
    const { key, client } = await keys.issue({ name: "revoke-test", roles: ["service"], createdBy: "test" });
    expect(await keys.revoke({ keyId: client.keyId }, "test")).toBe(1);
    expect(await keys.revoke({ keyId: client.keyId }, "test")).toBe(0);
    await expect(keys.verify(key)).rejects.toMatchObject({ outcome: "revoked" });
    const staging = new ApiKeyService({ pool: db.pool, pepper: PEPPER, environment: "staging" });
    await staging.issue({ name: "staging-only", roles: ["service"], createdBy: "test" });
    const names = (await keys.list()).map((item) => item.name);
    expect(names).toContain("revoke-test");
    expect(names).not.toContain("staging-only");
  });

  it("caches verified keys for the configured time", async () => {
    let now = Date.now();
    const cached = new ApiKeyService({ pool: db.pool, pepper: PEPPER, environment: "test", cacheTtlMs: 60_000, now: () => now });
    const { key, client } = await cached.issue({ name: "cache-test", roles: ["service"], createdBy: "test" });
    await cached.verify(key);
    await withScope(db.pool, SYSTEM, (c) => c.query("update api_client set revoked_at = now() where key_id = $1", [client.keyId]));
    await expect(cached.verify(key)).resolves.toBeTruthy();
    now += 61_000;
    await expect(cached.verify(key)).rejects.toMatchObject({ outcome: "revoked" });
  });

  it("keeps the table out of reach of tenant-scoped connections", async () => {
    await keys.issue({ name: "rls-test", roles: ["service"], createdBy: "test" });
    const rows = await withScope(db.pool, { tenantId: "00000000-0000-0000-0000-000000000000" }, (c) => c.query("select key_id from api_client"));
    expect(rows.rowCount).toBe(0);
  });
});

describe("API with service keys", () => {
  it("authenticates a service key as the service role, with publisher allowlists", async () => {
    const { key } = await keys.issue({ name: "loomit-core", roles: ["service"], allowedPublishers: ["pub-a"], createdBy: "test" });
    const created = await call("POST", "/v1/apps", { authorization: `ApiKey ${key}`, "x-loomit-publisher-id": "pub-a" }, {
      loomitAppId: "app-1",
      name: "Puzzle",
      androidPackage: "com.example.puzzle",
    });
    expect(created.status).toBe(201);
    expect((await call("GET", "/v1/apps", { "x-api-key": key, "x-loomit-publisher-id": "pub-a" })).body.items).toHaveLength(1);
    expect((await call("GET", "/v1/apps", { "x-api-key": key, "x-loomit-publisher-id": "pub-b" })).status).toBe(403);
    expect((await call("GET", "/v1/apps", { "x-api-key": key })).body).toEqual({ error: "Set the X-Loomit-Publisher-Id header." });
    expect((await call("GET", "/v1/admin/tenants", { "x-api-key": key })).status).toBe(403);

    const audit = await withScope(db.pool, SYSTEM, (c) => c.query<{ actor: string }>("select actor from audit_log where action = 'app.upsert'"));
    expect(audit.rows.map((row) => row.actor)).toContain("api-key:loomit-core");
  });

  it("isolates tenants when a key acts for different publishers", async () => {
    const { key } = await keys.issue({ name: "isolation", roles: ["service"], createdBy: "test" });
    await call("POST", "/v1/apps", { "x-api-key": key, "x-loomit-publisher-id": "pub-x" }, { loomitAppId: "x-1", name: "X", appleAppId: "111" });
    const forY = await call("GET", "/v1/apps", { "x-api-key": key, "x-loomit-publisher-id": "pub-y" });
    expect(forY.body.items).toEqual([]);
  });

  it("enforces route allowlists, rate limits and rejects bad keys", async () => {
    const reader = await keys.issue({ name: "databricks", roles: ["x3m_admin"], allowedRoutes: ["GET /v1/admin/*"], rateLimitPerMinute: 2, createdBy: "test" });
    expect((await call("GET", "/v1/admin/tenants", { "x-api-key": reader.key })).status).toBe(200);
    expect((await call("POST", "/v1/apps", { "x-api-key": reader.key, "x-loomit-publisher-id": "pub-a" }, {})).status).toBe(403);
    expect((await call("GET", "/v1/admin/tenants", { "x-api-key": reader.key })).status).toBe(200);
    expect((await call("GET", "/v1/admin/tenants", { "x-api-key": reader.key })).status).toBe(429);

    expect((await call("GET", "/v1/apps", { authorization: "ApiKey rsk_test_nope" })).body).toEqual({ error: "The API key is invalid, expired or revoked." });
    expect((await call("GET", "/v1/apps", { "x-api-key": "rsk_test_nope" })).status).toBe(401);
    expect((await call("GET", "/v1/openapi.json", { "x-api-key": "rsk_test_nope" })).status).toBe(200);

    const text = await registry.getSingleMetricAsString("reviewsignal_api_key_requests_total");
    expect(text).toContain('client="databricks",outcome="route_denied"');
    expect(text).toContain('client="databricks",outcome="rate_limited"');
    expect(text).toContain('client="unknown",outcome="malformed"');
  });

  it("rejects keys when the service has API keys disabled", async () => {
    const plain = await buildApi({
      pool: db.pool,
      secrets: testSecretStore(db.pool),
      jobs: { send: async () => undefined },
      verify: createVerifier({ AUTH_MODE: "dev", DEV_JWT_SECRET: "dev-secret-dev-secret-dev-secret-0123" }),
      claims: { tenant: "loomit_publisher_id", roles: "roles" },
      corsOrigins: [],
      minN: 1,
    });
    const response = await plain.inject({ method: "GET", url: "/v1/apps", headers: { "x-api-key": "rsk_test_x" } });
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: "API keys are not enabled on this service." });
    await plain.close();
  });
});
