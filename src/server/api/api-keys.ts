import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { PublicError } from "@/lib/errors";
import type { Principal, Role } from "@/server/api/auth";
import { SYSTEM, withScope, type Client, type Pool } from "@/server/db/pool";
import { audit } from "@/server/repo/tenants";

/**
 * Service-to-service API keys (ADR 0007).
 *
 * Format: `rsk_<environment>_<keyId>_<secret>`. The `rsk_` prefix lets secret
 * scanners recognise a leaked key, the environment stops a staging key from
 * working in production, the key id is the public lookup handle, and the
 * secret is 32 random bytes in base64url. Only HMAC-SHA256(pepper, secret)
 * is stored.
 */
const KEY_PATTERN = /^rsk_([a-z0-9]{1,12})_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ROUTE_PATTERN = /^(GET|POST|PUT|DELETE|\*) \/v1\/[A-Za-z0-9/:._*-]*$/;
const PUBLISHER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const KEY_ROLES = new Set<Role>(["service", "x3m_admin"]);

export interface ApiClient {
  keyId: string;
  name: string;
  environment: string;
  roles: Role[];
  allowedPublishers: string[] | null;
  allowedRoutes: string[] | null;
  rateLimitPerMinute: number | null;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

interface ApiClientRow {
  key_id: string;
  name: string;
  environment: string;
  secret_digest: Buffer;
  roles: Role[];
  allowed_publishers: string[] | null;
  allowed_routes: string[] | null;
  rate_limit_per_minute: number | null;
  created_by: string;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

function toClient(row: ApiClientRow): ApiClient {
  return {
    keyId: row.key_id,
    name: row.name,
    environment: row.environment,
    roles: row.roles,
    allowedPublishers: row.allowed_publishers,
    allowedRoutes: row.allowed_routes,
    rateLimitPerMinute: row.rate_limit_per_minute,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

export function parseApiKey(value: string): { environment: string; keyId: string; secret: string } | null {
  const match = KEY_PATTERN.exec(value.trim());
  return match ? { environment: match[1], keyId: match[2], secret: match[3] } : null;
}

function keyDigest(pepper: string, secret: string): Buffer {
  return createHmac("sha256", pepper).update(secret, "utf8").digest();
}

/** `GET /v1/apps/:appId/*` style patterns; a trailing `*` matches any suffix. */
export function routeAllowed(allowedRoutes: string[] | null, method: string, route: string): boolean {
  if (!allowedRoutes) return true;
  return allowedRoutes.some((entry) => {
    const [allowedMethod, pattern] = entry.split(" ", 2);
    if (allowedMethod !== "*" && allowedMethod !== method) return false;
    return pattern.endsWith("*") ? route.startsWith(pattern.slice(0, -1)) : route === pattern;
  });
}

export interface IssueOptions {
  name: string;
  roles: Role[];
  allowedPublishers?: string[] | null;
  allowedRoutes?: string[] | null;
  rateLimitPerMinute?: number | null;
  expiresAt?: Date | null;
  createdBy: string;
}

function validateIssue(options: IssueOptions): void {
  if (!NAME_PATTERN.test(options.name)) throw new PublicError("The client name must be lowercase letters, digits, '.', '_' or '-'.");
  if (!options.roles.length || options.roles.some((role) => !KEY_ROLES.has(role))) {
    throw new PublicError("API keys can only carry the service or x3m_admin roles.");
  }
  for (const publisher of options.allowedPublishers ?? []) {
    if (!PUBLISHER_PATTERN.test(publisher)) throw new PublicError(`Invalid publisher id: ${publisher}`);
  }
  for (const route of options.allowedRoutes ?? []) {
    if (!ROUTE_PATTERN.test(route)) throw new PublicError(`Invalid route pattern: ${route}. Use "GET /v1/apps/*".`);
  }
  if (options.allowedPublishers && !options.allowedPublishers.length) throw new PublicError("allowedPublishers cannot be empty; omit it to allow all.");
  if (options.allowedRoutes && !options.allowedRoutes.length) throw new PublicError("allowedRoutes cannot be empty; omit it to allow all.");
}

export interface ApiKeyServiceOptions {
  pool: Pool;
  pepper: string;
  environment: string;
  /** How long a verified key stays cached in this process (revocation lag). */
  cacheTtlMs?: number;
  /** Minimum interval between `last_used_at` writes for one key. */
  touchIntervalMs?: number;
  now?: () => number;
}

export type ApiKeyOutcome = "ok" | "malformed" | "unknown" | "wrong_environment" | "invalid" | "revoked" | "expired";

export class ApiKeyError extends PublicError {
  constructor(readonly outcome: ApiKeyOutcome) {
    super("The API key is invalid, expired or revoked.", 401);
  }
}

/** Issues, verifies, rotates and revokes API keys. */
export class ApiKeyService {
  private readonly cache = new Map<string, { row: ApiClientRow; loadedAt: number }>();
  private readonly touched = new Map<string, number>();
  private readonly cacheTtlMs: number;
  private readonly touchIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: ApiKeyServiceOptions) {
    if (options.pepper.length < 32) throw new Error("API_KEY_PEPPER must be at least 32 characters");
    if (!/^[a-z0-9]{1,12}$/.test(options.environment)) throw new Error("API_KEY_ENVIRONMENT must be 1-12 lowercase letters or digits");
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.touchIntervalMs = options.touchIntervalMs ?? 300_000;
    this.now = options.now ?? Date.now;
  }

  /** Creates a key and returns its plaintext once. The caller must store it. */
  async issue(options: IssueOptions, client?: Client): Promise<{ key: string; client: ApiClient }> {
    validateIssue(options);
    const keyId = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const run = async (db: Client) => {
      const { rows } = await db.query<ApiClientRow>(
        `insert into api_client (key_id, name, environment, secret_digest, roles, allowed_publishers, allowed_routes,
           rate_limit_per_minute, created_by, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
        [
          keyId,
          options.name,
          this.options.environment,
          keyDigest(this.options.pepper, secret),
          options.roles,
          options.allowedPublishers ?? null,
          options.allowedRoutes ?? null,
          options.rateLimitPerMinute ?? null,
          options.createdBy,
          options.expiresAt ?? null,
        ],
      );
      await audit(db, {
        tenantId: null,
        actor: options.createdBy,
        action: "api_key.create",
        target: `${options.name}/${keyId}`,
        details: { roles: options.roles, allowedPublishers: options.allowedPublishers ?? null, allowedRoutes: options.allowedRoutes ?? null },
      });
      return rows[0];
    };
    const row = client ? await run(client) : await withScope(this.options.pool, SYSTEM, run);
    return { key: `rsk_${this.options.environment}_${keyId}_${secret}`, client: toClient(row) };
  }

  /**
   * Issues a new key for `name` with the newest live key's settings, and
   * makes every other live key of that client expire after `overlapMs`.
   */
  async rotate(name: string, actor: string, overlapMs = 7 * 24 * 3_600_000): Promise<{ key: string; client: ApiClient }> {
    return withScope(this.options.pool, SYSTEM, async (db) => {
      const { rows } = await db.query<ApiClientRow>(
        `select * from api_client where name = $1 and environment = $2 and revoked_at is null
           and (expires_at is null or expires_at > now()) order by created_at desc for update`,
        [name, this.options.environment],
      );
      if (!rows.length) throw new PublicError(`No live API key for client ${name}.`, 404);
      const current = rows[0];
      const issued = await this.issue(
        {
          name,
          roles: current.roles,
          allowedPublishers: current.allowed_publishers,
          allowedRoutes: current.allowed_routes,
          rateLimitPerMinute: current.rate_limit_per_minute,
          createdBy: actor,
        },
        db,
      );
      const overlapEnds = new Date(this.now() + overlapMs);
      await db.query(
        `update api_client set expires_at = least(coalesce(expires_at, $3), $3)
           where name = $1 and environment = $2 and key_id <> $4 and revoked_at is null`,
        [name, this.options.environment, overlapEnds, issued.client.keyId],
      );
      await audit(db, { tenantId: null, actor, action: "api_key.rotate", target: name, details: { newKeyId: issued.client.keyId, overlapEnds } });
      for (const row of rows) this.cache.delete(row.key_id);
      return issued;
    });
  }

  /** Revokes one key (by id) or every key of a client (by name). Returns how many. */
  async revoke(target: { keyId: string } | { name: string }, actor: string): Promise<number> {
    return withScope(this.options.pool, SYSTEM, async (db) => {
      const { rows } = await db.query<{ key_id: string }>(
        "keyId" in target
          ? "update api_client set revoked_at = now() where key_id = $1 and revoked_at is null returning key_id"
          : "update api_client set revoked_at = now() where name = $1 and environment = $2 and revoked_at is null returning key_id",
        "keyId" in target ? [target.keyId] : [target.name, this.options.environment],
      );
      for (const row of rows) this.cache.delete(row.key_id);
      await audit(db, {
        tenantId: null,
        actor,
        action: "api_key.revoke",
        target: "keyId" in target ? target.keyId : target.name,
        details: { keyIds: rows.map((row) => row.key_id) },
      });
      return rows.length;
    });
  }

  async list(): Promise<ApiClient[]> {
    return withScope(this.options.pool, SYSTEM, async (db) => {
      const { rows } = await db.query<ApiClientRow>("select * from api_client where environment = $1 order by name, created_at", [
        this.options.environment,
      ]);
      return rows.map(toClient);
    });
  }

  private async load(keyId: string): Promise<ApiClientRow | null> {
    const cached = this.cache.get(keyId);
    if (cached && this.now() - cached.loadedAt < this.cacheTtlMs) return cached.row;
    const row = await withScope(this.options.pool, SYSTEM, async (db) => {
      const { rows } = await db.query<ApiClientRow>("select * from api_client where key_id = $1", [keyId]);
      return rows[0] ?? null;
    });
    if (row) {
      this.cache.set(keyId, { row, loadedAt: this.now() });
      if (this.cache.size > 1_000) this.cache.delete(this.cache.keys().next().value as string);
    } else {
      this.cache.delete(keyId);
    }
    return row;
  }

  /** Verifies a presented key and returns the client, or throws ApiKeyError (401). */
  async verify(presented: string): Promise<ApiClient> {
    const parsed = parseApiKey(presented);
    if (!parsed) throw new ApiKeyError("malformed");
    if (parsed.environment !== this.options.environment) throw new ApiKeyError("wrong_environment");
    const row = await this.load(parsed.keyId);
    if (!row) throw new ApiKeyError("unknown");
    const expected = row.secret_digest;
    const actual = keyDigest(this.options.pepper, parsed.secret);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new ApiKeyError("invalid");
    if (row.revoked_at) throw new ApiKeyError("revoked");
    if (row.expires_at && row.expires_at.getTime() <= this.now()) throw new ApiKeyError("expired");
    this.touch(row.key_id);
    return toClient(row);
  }

  private touch(keyId: string): void {
    const last = this.touched.get(keyId) ?? 0;
    if (this.now() - last < this.touchIntervalMs) return;
    this.touched.set(keyId, this.now());
    void withScope(this.options.pool, SYSTEM, (db) => db.query("update api_client set last_used_at = now() where key_id = $1", [keyId])).catch(
      (error: unknown) => console.error("[reviewsignal] could not record API key use", error instanceof Error ? error.message : error),
    );
  }
}

/** Extracts a presented API key from `Authorization: ApiKey …` or, without an Authorization header, `X-API-Key`. */
export function presentedApiKey(authorization: string | undefined, header: string | string[] | undefined): string | null {
  const trimmed = authorization?.trim();
  if (trimmed) {
    // An explicit Authorization header wins: a bearer token is never mixed with a key.
    const match = /^ApiKey\s+(.+)$/i.exec(trimmed);
    return match ? match[1].trim() : null;
  }
  const value = Array.isArray(header) ? header[0] : header;
  return value?.trim() ? value.trim() : null;
}

export function principalForClient(client: ApiClient): Principal {
  return {
    subject: `api-key:${client.name}`,
    roles: new Set(client.roles),
    publisherId: null,
    publisherName: null,
    apiClient: {
      name: client.name,
      keyId: client.keyId,
      allowedPublishers: client.allowedPublishers,
      allowedRoutes: client.allowedRoutes,
      rateLimitPerMinute: client.rateLimitPerMinute,
    },
  };
}
