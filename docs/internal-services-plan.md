# ReviewSignal as a Loomit feature: internal API services on EKS, built with GitLab CI

## Context

ReviewSignal (PR faocampo/appstore-review-analyzer#8) already ships one image with three processes, described in `docs/service-contract.md`:

- **API:** Fastify, `/v1`, OpenAPI at `/v1/openapi.json`.
- **Worker:** pg-boss.
- **Migrate:** a one-off migration job.

It also has a Helm chart at `deploy/helm/reviewsignal` with ExternalSecrets, Istio mTLS and AuthorizationPolicy, ServiceMonitor and PrometheusRule. Argo CD apps live in `deploy/argocd`, and CI runs on GitHub Actions.

Today the API only authenticates end users through OIDC, plus a `service` role for the Loomit backend carried in an OIDC token.

**Goal:** make ReviewSignal a feature of Loomit, deployed in X3M's EKS cluster. Its API services must be callable company-wide but only from inside AWS, never from the internet.

**Decisions taken (Fede):**

- **Consumers:**
  - Loomit core calls the API through the Istio mesh.
  - Other internal systems in other VPCs (Databricks, other accounts) call it through a private endpoint.
- **Service authentication:** shared API keys, one per consuming service, rotatable and stored in Secrets Manager. End users of the panels keep OIDC.
- **Delivery:** GitLab CI tests, builds and pushes; Argo CD deploys to EKS (GitOps).
- **Source:** development stays on GitHub. GitLab pull-mirrors it and runs CI/CD.
- **Registry (default, not asked):** Amazon ECR, pushed from GitLab with OIDC to an IAM role (no long-lived AWS keys).

## 1. Target topology

```
                         ┌──────────────── X3M AWS account (EKS VPC) ────────────────┐
 Loomit core (mesh) ─mTLS─► reviewsignal-api (ClusterIP :8080) ◄── Istio AuthorizationPolicy
                         │        ▲                                                    │
 Other VPCs / accounts   │        │ mTLS                                               │
  (Databricks, tools) ──PrivateLink──► internal NLB ──► istio internal ingress gateway ─┘
        DNS: reviewsignal.internal.x3m (Route 53 private zone), TLS from ACM Private CA
                         │  worker ─► RDS Postgres, S3, Secrets Manager (VPC endpoints)
                         │  egress (REGISTRY_ONLY + ServiceEntries) ─► Google, Apple, OpenRouter
                         └─────────────────────────────────────────────────────────────┘
 GitHub (dev) ─mirror─► GitLab CI ─► ECR (image + Helm chart OCI) ─► GitOps repo (tag bump) ─► Argo CD ─► EKS
```

**Two entry paths, the same API:**

1. **In-mesh.** Loomit core calls `http://reviewsignal-api.reviewsignal.svc.cluster.local:8080`.
   - Istio provides mTLS.
   - The AuthorizationPolicy allows the `loomit-backend` principal.
   - The call carries an API key.
2. **Cross-VPC.** Callers use a dedicated internal Istio ingress gateway, `istio-ingress-internal`.
   - It sits behind an internal NLB (AWS Load Balancer Controller, `scheme: internal`), exposed to other VPCs and accounts as a VPC endpoint service (PrivateLink).
   - TLS terminates at the gateway, with a certificate from ACM Private CA through cert-manager.
   - Callers resolve the name `reviewsignal.internal.x3m` (placeholder) in a Route 53 private hosted zone associated with their VPCs.
   - Only `/v1/*` and `/v1/openapi.json` are routed; `/metrics` and the health checks are never exposed.

Nothing is internet-facing: no public ALB, no public DNS, and no 0.0.0.0/0 security-group rules.

## 2. Service-to-service API keys

**Data model** (migration `0006_api_clients`, system scope, no RLS):

| Column | Purpose |
| --- | --- |
| `name` | Consuming service, e.g. `loomit-core`, `databricks-exports`. |
| `key_id` | Public prefix of the key, used to look it up. |
| `secret_digest` | HMAC-SHA256 of the secret with a server pepper (`API_KEY_PEPPER` from Secrets Manager). Keys are 256-bit random, so a fast keyed digest is appropriate; never store plaintext. |
| `roles` | `service` and/or `x3m_admin`. |
| `allowed_publishers` | Null means any publisher; an array restricts the client to those publishers. |
| `allowed_routes` | Optional route allowlist, e.g. Databricks gets read endpoints only. |
| `expires_at`, `revoked_at`, `last_used_at` | Lifecycle. |
| `created_by` | Who issued the key. |

**Key format:** `rsk_<env>_<keyId>_<secret>`, so a leaked key is recognizable to secret scanners. Add a GitLab and GitHub secret-detection custom rule for the prefix.

**Request:** `Authorization: ApiKey <key>`, or `X-API-Key`.

- The API resolves the key into the same `Principal` as OIDC (`src/server/api/auth.ts`), so `actingPublisher`, role checks, rate limits and RLS work unchanged.
- The `X-Loomit-Publisher-Id` header is still required for `service` keys, and is checked against `allowed_publishers`.
- **Code to reuse:**
  - `authenticate()` / `actingPublisher()` in `src/server/api/auth.ts`;
  - `requireRole` and the per-tenant limiter in `src/server/api/app.ts`;
  - `timingSafeEqual` comparison, the pattern already used in `src/lib/access.ts`.

**Lifecycle, without UI in v1:**

- `npm run apikey -- create|list|rotate|revoke`, through `scripts/api-keys.ts`, run as a one-off Kubernetes Job by an X3M admin.
- The create command writes the key straight into the consumer's Secrets Manager secret. It never prints it to logs.
- Rotation keeps two keys valid during an overlap window (default 7 days).
- Every use updates `last_used_at` (throttled), and every create, rotate and revoke goes to `audit_log`.
- A per-key rate limit applies on top of the per-tenant limit.
- New metric: `reviewsignal_api_key_requests_total{client,outcome}`.

**Defence in depth:** keys are not the only control.

- In-mesh calls also need an allowed SPIFFE principal.
- Cross-VPC calls also need to come through the internal gateway, whose NLB security group and endpoint-service allowlist only admit the approved accounts and VPCs.

## 3. Publishing the API internally

- **Contract:** `/v1/openapi.json` stays the source of truth.
  - CI fails on breaking changes against the last released spec (`oasdiff breaking`).
  - Versioning: additive changes stay in `/v1`; breaking changes need `/v2`, with a deprecation header and a 90-day overlap.
- **Kotlin client for Loomit core:** generated in CI from the spec with openapi-generator (Kotlin/OkHttp or Ktor) and published to the GitLab Package Registry (Maven) with each release, so Loomit core consumes a typed, versioned client.
- **Developer docs:** the spec is rendered as static HTML (Redoc) and published as a GitLab Pages site visible only to the company. It covers the API-key how-to, the endpoints for Loomit core (experiment link, guardrails, apps, onboarding) and the read endpoints for data consumers.

## 4. GitLab CI (`.gitlab-ci.yml`)

**Mirroring:** a GitLab project pull-mirrors GitHub. Pipelines run on `main`, on release tags (`v*`) and on merge-request mirrors. GitHub Actions stay as the PR gate.

| Stage | Jobs | Notes |
| --- | --- | --- |
| `verify` | `lint`, `typecheck`, `test` (with a `postgres:16` service and `TEST_DATABASE_ADMIN_URL`), `build-web`, `build-server`, `smoke` | Mirrors `.github/workflows/ci.yml`; Node 24 image with npm cache. |
| `security` | GitLab templates: SAST, Secret Detection, Dependency Scanning; `trivy fs` | Fails on high and critical findings. |
| `contract` | `openapi-export` (boot the API and save the spec), `oasdiff breaking` against the last tag, `client-kotlin` (generate and test) | The client is published only on tags. |
| `package` | `image` (BuildKit/Kaniko, multi-arch amd64/arm64 if the nodes need it), `trivy image`, `cosign sign` with the KMS key, `sbom` (syft) | Tags: the git SHA and the release tag. Pushed to ECR with `id_tokens`, `AssumeRoleWithWebIdentity` to `gitlab-reviewsignal-ci`; ECR tags are immutable. |
| `chart` | `helm lint`/`template` for every overlay, `kubeconform`, `promtool` on the spec, `sync-alerts --check`, `helm push` of the chart as OCI to ECR | Chart version = app version. |
| `deploy` | `deploy-staging` (auto on `main`), `deploy-production` (manual, on `v*` tags, protected environment) | Commits the new image digest and chart version to the GitOps repo, with a project access token limited to that repo. Argo CD syncs. |
| `verify-deploy` | Wait for Argo CD health (`argocd app wait` with a read-only token), then a smoke test against the internal URL with a CI API key | Fails the pipeline if the rollout is unhealthy. |

The pipeline uses no static AWS keys: OIDC handles ECR and the KMS signing key, and Argo CD does the cluster access, not GitLab.

## 5. GitOps and Argo CD

- **New GitLab repo `loomit-deploy/reviewsignal`** (or a path in the existing Loomit GitOps repo):
  - `environments/{staging,production}/values.yaml`, the current overlays with real values;
  - `image.digest`;
  - `chart.version`.
- **Argo CD Applications:** a multi-source Application uses the chart (OCI from ECR) plus the values from the GitOps repo. They replace `deploy/argocd/application.yaml`.
- **Sync policy:** staging syncs automatically with self-heal; production is manual. Migrations run as a PreSync hook, which already exists in `templates/migrations-job.yaml`.
- **Argo CD Image Updater: not used.** The tag bump is an explicit, reviewed commit for production.

## 6. Chart and infrastructure changes

**Chart** (`deploy/helm/reviewsignal`):

- `istio.internalGateway`: new `Gateway` and `VirtualService` objects bound to `istio-ingress-internal`, for the host `reviewsignal.internal.x3m`, with a TLS secret from cert-manager.
  - Only `/v1/` is routed.
  - The AuthorizationPolicy allows the gateway principal on `/v1/*` only.
- `apiKeys.enabled`, plus the `API_KEY_PEPPER` key in the ExternalSecret.
- `istio.serviceEntries.enabled: true`, with the mesh set to REGISTRY_ONLY egress, recommended by the security review.
- The image is referenced by digest, and `cosign` verification is enforced by the cluster policy (Kyverno or Gatekeeper, owned by the platform team).

**Infrastructure** (Terraform, owned by the platform team; I provide a reference module in `deploy/terraform/reviewsignal` with variables only, no state):

| Resource | Details |
| --- | --- |
| ECR | `reviewsignal` (image) and `charts/reviewsignal`, with immutable tags and scan-on-push. |
| IAM | `gitlab-reviewsignal-ci`, an OIDC trust on the GitLab project and protected refs that can push to ECR and sign with KMS. `reviewsignal-runtime` (IRSA) gets S3 on the uploads and exports buckets, Secrets Manager on the `reviewsignal/<env>/` prefix, and KMS decrypt. |
| RDS Postgres 16 | Non-superuser application role (NOBYPASSRLS), private subnets, a security group that only admits EKS nodes. |
| S3 | Uploads (lifecycle: 30 days) and exports buckets, encrypted with KMS. |
| Secrets Manager | Runtime secret: `DATABASE_URL`, `OPENROUTER_API_KEY`, `LOOMIT_NOTIFY_SECRET`, `X3M_GOOGLE_SERVICE_ACCOUNT_JSON`, `API_KEY_PEPPER`. |
| Networking | Internal NLB (created by the AWS Load Balancer Controller from the gateway Service annotations); VPC endpoint service with allowed principals per consuming account; Route 53 private zone shared with consumer VPCs; ACM Private CA with cert-manager `AWSPCAClusterIssuer`. |
| VPC endpoints | S3, Secrets Manager, STS, ECR, CloudWatch, so AWS traffic never leaves the VPC. |

## 7. Milestones

Estimates assume 1 developer with platform-team support.

| # | Scope | Environment | Exit gate |
| --- | --- | --- | --- |
| **E1 GitLab CI** (≈1 week) | Mirror; `.gitlab-ci.yml` verify, security and package stages; ECR push through OIDC; chart push to OCI | GitLab + ECR | Green pipeline on `main`; signed image and chart in ECR |
| **E2 API keys** (≈1 week) | Migration 0006, key auth in `auth.ts`, CLI, rate limit, metrics, audit, tests (unit plus Postgres) | Local | Tests green; the key authenticates as a `service` principal with publisher allowlist enforcement |
| **E3 Internal exposure** (≈1 week, plus platform) | Internal gateway objects in the chart, AuthorizationPolicy update, egress ServiceEntries; Terraform reference module; private DNS and TLS | Staging | Loomit core in the mesh and a test client in another VPC through PrivateLink both call `/v1` with keys; internet access is impossible (verified) |
| **E4 GitOps deploy** (≈3 days) | GitOps repo, multi-source Argo CD apps, `deploy` and `verify-deploy` jobs | Staging, then production | Merge to `main` deploys staging automatically; a tag deploys production after manual approval |
| **E5 Contract and client** (≈4 days) | Spec export, oasdiff gate, Kotlin client in the GitLab Maven registry, internal docs site | GitLab | Loomit core builds against the published client |

**Dependencies:**

- **Platform team:** Terraform apply, the internal gateway, PrivateLink approvals, cluster policy for signed images.
- **Loomit core team:** adopt the Kotlin client and the API key.
- **Security:** review the key design and network exposure.

**Opportunity cost:** about 4 weeks of 1 developer, plus about 1 week of platform-team time.

## 8. Critical files

| Status | Files |
| --- | --- |
| New | `.gitlab-ci.yml`, `src/server/db/migrations/0006_api_clients.ts`, `src/server/api/api-keys.ts` (+ tests), `scripts/api-keys.ts`, `deploy/helm/reviewsignal/templates/istio-internal-gateway.yaml`, `deploy/terraform/reviewsignal/` (reference), `docs/operations/internal-api.md` (consumer onboarding), `docs/adr/0007-service-api-keys.md`, `docs/adr/0008-gitlab-ci-argocd.md` |
| Changed | `src/server/api/auth.ts` (resolve API keys into `Principal`), `src/server/api/app.ts` (per-key limits, route allowlist), `src/server/config.ts` (`API_KEY_PEPPER`), Helm `values*.yaml` and `istio-authorizationpolicy.yaml`, `deploy/argocd/application.yaml` (multi-source), `docs/service-contract.md` |
| Kept | `.github/workflows/ci.yml` stays the PR gate on GitHub |

## 9. Verification

- **Unit and integration:** Postgres-backed tests for key create, verify, rotate and revoke, the publisher and route allowlists, expiry, timing-safe comparison, rate limits, and that RLS still isolates tenants when calls come through a key.
- **Pipeline:** the GitLab pipeline must pass on a mirror of PR #8 before it is merged.
- **ECR:** the image digest is signed and passes `cosign verify`; the chart pulls as OCI.
- **Staging, network:**
  - from a pod in the mesh as `loomit-backend` with a key, `200`;
  - without a key, `401`;
  - from a disallowed service account, `403` from Istio;
  - from another VPC through the PrivateLink endpoint and private DNS, `200`;
  - from the internet: the name does not resolve and there is no public listener (checked with an external probe).
- **Staging, delivery:** a merge to `main` takes the new digest to staging with no manual step; rollback is `git revert` in the GitOps repo, with Argo CD restoring the previous digest.
- **Load:** `loadtest/k6-panel.js` through the internal gateway, with an API key, meets p95 < 500 ms.

## 10. Open items to confirm

1. Internal DNS name, VPC and account IDs of consumers, and whether Transit Gateway already connects them (if it does, PrivateLink may be unnecessary).
2. Whether an internal Istio ingress gateway already exists, or the platform team adds one.
3. GitOps repo location (new repo or the existing Loomit deploy repo).
4. GitLab runner type (shared or self-hosted in AWS) for BuildKit and the OIDC trust.
