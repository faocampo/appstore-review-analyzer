# ADR 0007: Service API keys for internal consumers

- **Status:** Accepted
- **Date:** 2026-11-21
- **Deciders:** Fede (CTO), ReviewSignal developer; security review pending
- **Related:** [ADR 0008](0008-gitlab-ci-argocd.md), [internal API guide](../operations/internal-api.md)

## Context

ReviewSignal becomes a Loomit feature running in X3M's EKS cluster. Its API
must be callable by Loomit core (Kotlin, in the same Istio mesh) and by other
internal systems in other VPCs and accounts (Databricks jobs, internal
tools), never from the internet. Until now the API only accepted OIDC tokens
from Loomit's identity provider, which suits end users of the panels but
forces every internal system to obtain tokens from that provider.

## Decision

Internal services authenticate with **per-consumer API keys**. End users keep
OIDC; both resolve into the same `Principal`, so roles, tenant scoping,
row-level security, rate limits and audit apply unchanged.

- **Format:** `rsk_<environment>_<keyId>_<secret>`. The `rsk_` prefix is
  matched by secret scanning (`.gitlab/secret-detection-ruleset.toml`); the
  environment makes a staging key useless in production; `keyId` (16 hex) is
  the public lookup handle; the secret is 32 random bytes (base64url).
- **Storage:** table `api_client` (migration 0006), readable only with RLS
  bypassed. Only `HMAC-SHA256(API_KEY_PEPPER, secret)` is stored; the pepper
  lives in the runtime secret, not in the database. A keyed fast digest is
  enough because the secret has 256 bits of entropy (no dictionary to
  attack); comparison is constant-time.
- **Presentation:** `Authorization: ApiKey <key>` or, without an
  Authorization header, `X-API-Key`. A bearer token and a key are never
  combined.
- **Authorization:** each key carries roles (`service` and/or `x3m_admin`;
  never `publisher`), an optional publisher allowlist (checked against
  `X-Loomit-Publisher-Id`), an optional route allowlist (`GET /v1/apps/*`)
  and an optional per-key rate limit (default 1200/min per pod).
- **Lifecycle:** the `apikey` CLI (`npm run apikey`), run as a one-off
  Kubernetes Job with a dedicated service account, creates, rotates, revokes
  and lists keys. New keys go straight to the consumer's Secrets Manager
  secret (`reviewsignal-clients/<env>/<client>`); `--print` is refused in
  production. Rotation keeps the previous key valid for an overlap window
  (default 7 days). Every create, rotate and revoke is in `audit_log`; use is
  recorded in `last_used_at` (at most every 5 minutes per key per pod).
- **Revocation lag:** verified keys are cached per pod for 60 seconds, so a
  revocation takes effect within a minute.
- **Observability:** `reviewsignal_api_key_requests_total{client,outcome}`
  (ok, rate_limited, route_denied, and failure reasons under
  `client="unknown"`).

Keys are not the only control: in-mesh callers also need an allowed SPIFFE
principal in the Istio AuthorizationPolicy, and cross-VPC callers can only
arrive through the internal gateway behind PrivateLink.

## Options considered

- **OIDC client credentials from Loomit's identity provider.** Stronger
  (short-lived tokens, central revocation) but needs every consumer,
  including Databricks jobs, to integrate with the IdP, and the IdP to issue
  machine tokens with ReviewSignal's claims. Worth revisiting when the IdP
  supports it; the `Principal` abstraction makes that additive.
- **mTLS identity only (Istio principals).** Works in the mesh but not for
  callers in other VPCs, and gives no per-consumer publisher scoping.

## Consequences

- A leaked key works until revoked or expired. Mitigations: environment
  binding, allowlists, per-key rate limits, secret scanning, network
  controls, audit and `last_used_at` for detection; keys can carry
  `--expires-days`.
- Operators must rotate keys (procedure in the internal API guide) and keep
  `API_KEY_PEPPER` secret; changing the pepper invalidates every key.
- Security review: confirm the design before production (open item).
