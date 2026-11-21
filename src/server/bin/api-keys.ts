import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  CreateSecretCommand,
  PutSecretValueCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { z } from "zod";

import { ApiKeyService } from "@/server/api/api-keys";
import type { Role } from "@/server/api/auth";
import { createPool } from "@/server/db/pool";

/**
 * Manages service API keys (ADR 0007). Runs as a one-off Kubernetes Job with
 * the API's configuration, or locally against a dev database.
 *
 *   apikey create  --name loomit-core --roles service [--publishers a,b] [--routes "GET /v1/apps/*"]
 *                  [--rate-limit 1200] [--expires-days 365] (--secret-name NAME | --out FILE | --print)
 *   apikey rotate  --name loomit-core [--overlap-days 7] (--secret-name NAME | --out FILE | --print)
 *   apikey revoke  (--key-id ID | --name NAME)
 *   apikey list
 *
 * The plaintext key is written to the consumer's Secrets Manager secret or a
 * 0600 file. `--print` writes it to stdout and is refused in production.
 */
const env = z
  .object({
    NODE_ENV: z.string().default("development"),
    DATABASE_URL: z.string().min(1),
    API_KEY_PEPPER: z.string().min(32, "API_KEY_PEPPER must be at least 32 characters"),
    API_KEY_ENVIRONMENT: z.string().regex(/^[a-z0-9]{1,12}$/).default("dev"),
    AWS_REGION: z.string().optional(),
    API_KEY_ACTOR: z.string().default("apikey-cli"),
  })
  .parse(process.env);

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    roles: { type: "string", default: "service" },
    publishers: { type: "string" },
    routes: { type: "string" },
    "rate-limit": { type: "string" },
    "expires-days": { type: "string" },
    "overlap-days": { type: "string", default: "7" },
    "key-id": { type: "string" },
    "secret-name": { type: "string" },
    out: { type: "string" },
    print: { type: "boolean", default: false },
  },
});

const list = (value: string | undefined) =>
  value === undefined ? null : value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);

async function deliver(key: string, name: string, keyId: string): Promise<string> {
  const payload = JSON.stringify({ apiKey: key, client: name, keyId, environment: env.API_KEY_ENVIRONMENT });
  if (values["secret-name"]) {
    const secrets = new SecretsManagerClient({ region: env.AWS_REGION });
    const SecretId = values["secret-name"];
    try {
      await secrets.send(new PutSecretValueCommand({ SecretId, SecretString: payload }));
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
      await secrets.send(new CreateSecretCommand({ Name: SecretId, SecretString: payload, Tags: [{ Key: "app", Value: "reviewsignal" }] }));
    }
    return `written to Secrets Manager secret ${SecretId}`;
  }
  if (values.out) {
    writeFileSync(values.out, `${payload}\n`, { mode: 0o600 });
    return `written to ${values.out} (mode 0600)`;
  }
  if (values.print) {
    if (env.NODE_ENV === "production") throw new Error("--print is not allowed in production; use --secret-name");
    process.stdout.write(`${key}\n`);
    return "printed to stdout";
  }
  throw new Error("Choose where the key goes: --secret-name, --out or --print");
}

/** Checked before a key is issued, so a refused destination never strands a new key. */
function requireDestination(): void {
  if (!values["secret-name"] && !values.out && !values.print) throw new Error("Choose where the key goes: --secret-name, --out or --print");
  if (values.print && !values["secret-name"] && !values.out && env.NODE_ENV === "production") {
    throw new Error("--print is not allowed in production; use --secret-name");
  }
}

async function main(): Promise<void> {
  const pool = createPool(env.DATABASE_URL, 2);
  const keys = new ApiKeyService({ pool, pepper: env.API_KEY_PEPPER, environment: env.API_KEY_ENVIRONMENT });
  try {
    switch (positionals[0]) {
      case "create": {
        if (!values.name) throw new Error("--name is required");
        requireDestination();
        const expiresDays = values["expires-days"] ? Number(values["expires-days"]) : null;
        const { key, client } = await keys.issue({
          name: values.name,
          roles: (list(values.roles) ?? []) as Role[],
          allowedPublishers: list(values.publishers),
          allowedRoutes: list(values.routes),
          rateLimitPerMinute: values["rate-limit"] ? Number(values["rate-limit"]) : null,
          expiresAt: expiresDays ? new Date(Date.now() + expiresDays * 86_400_000) : null,
          createdBy: env.API_KEY_ACTOR,
        });
        console.error(`[apikey] created ${client.name}/${client.keyId}; ${await deliver(key, client.name, client.keyId)}`);
        break;
      }
      case "rotate": {
        if (!values.name) throw new Error("--name is required");
        requireDestination();
        const overlapMs = Number(values["overlap-days"]) * 86_400_000;
        const { key, client } = await keys.rotate(values.name, env.API_KEY_ACTOR, overlapMs);
        console.error(`[apikey] rotated ${client.name} to ${client.keyId}; ${await deliver(key, client.name, client.keyId)}`);
        break;
      }
      case "revoke": {
        const target = values["key-id"] ? { keyId: values["key-id"] } : values.name ? { name: values.name } : null;
        if (!target) throw new Error("--key-id or --name is required");
        console.error(`[apikey] revoked ${await keys.revoke(target, env.API_KEY_ACTOR)} key(s)`);
        break;
      }
      case "list": {
        for (const client of await keys.list()) {
          const state = client.revokedAt ? "revoked" : client.expiresAt && client.expiresAt <= new Date() ? "expired" : "live";
          console.log(
            [
              client.name,
              client.keyId,
              state,
              client.roles.join(","),
              client.allowedPublishers?.join(",") ?? "*",
              client.allowedRoutes?.join(",") ?? "*",
              client.expiresAt?.toISOString() ?? "-",
              client.lastUsedAt?.toISOString() ?? "-",
            ].join("\t"),
          );
        }
        break;
      }
      default:
        throw new Error("Usage: apikey create|rotate|revoke|list [options]");
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`[apikey] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
