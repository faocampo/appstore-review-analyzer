import { writeFileSync } from "node:fs";

import { openApiDocument } from "@/server/api/openapi";

/**
 * Writes the API v1 OpenAPI document. CI checks that docs/api/openapi.json
 * matches the code, diffs it against the last release for breaking changes
 * and generates the Kotlin client from it.
 *
 *   npm run openapi:export [-- path]   (default docs/api/openapi.json)
 */
const target = process.argv[2] ?? "docs/api/openapi.json";
writeFileSync(target, `${JSON.stringify(openApiDocument, null, 2)}\n`);
console.error(`[openapi] wrote ${target}`);
