# Internal API: consumers and operations

How internal systems call the ReviewSignal API, and how operators issue and
rotate their keys. Design: [ADR 0007](../adr/0007-service-api-keys.md) and
[ADR 0008](../adr/0008-gitlab-ci-argocd.md). Contract:
[`docs/api/openapi.json`](../api/openapi.json) (also served at
`/v1/openapi.json`).

## How to reach the API

| Caller | URL | Network controls |
| --- | --- | --- |
| Loomit core and other workloads in the Istio mesh | `http://reviewsignal-api.reviewsignal.svc.cluster.local:8080` | mTLS; the caller's service account must be in `istio.authorizationPolicy.apiPrincipals` |
| Systems in other VPCs or accounts (Databricks, tools) | `https://reviewsignal.internal.x3m.example` (placeholder) | PrivateLink interface endpoint in the caller's VPC, private DNS, TLS from the X3M private CA |

Nothing is reachable from the internet. Only `/v1/` is routed through the
internal gateway; `/metrics` and health checks are not.

## Calling the API

Every request carries an API key, and requests that act for a publisher name
it:

```bash
curl -sS https://reviewsignal.internal.x3m.example/v1/apps \
  -H "X-API-Key: $REVIEWSIGNAL_API_KEY" \
  -H "X-Loomit-Publisher-Id: pub-123"
```

`Authorization: ApiKey <key>` works too. Responses:

| Status | Meaning |
| --- | --- |
| 401 | Missing, malformed, unknown, revoked or expired key, or a key from another environment |
| 403 | The key may not act for that publisher, call that route, or lacks the role |
| 429 | Per-key or per-publisher rate limit; retry after a short wait |

Loomit core should use the generated Kotlin client
(`com.x3m.loomit:reviewsignal-client`, published to the GitLab Maven registry
on every release tag) and read the key from its own secret.

## Issuing a key (operators)

Keys are issued with the `apikey` CLI, run in the cluster as a one-off Job
with the `reviewsignal-apikey-admin` service account (its IAM role can only
write `reviewsignal-clients/<env>/*`). The key goes straight to the
consumer's secret; nobody sees it.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  generateName: reviewsignal-apikey-
  namespace: reviewsignal
spec:
  ttlSecondsAfterFinished: 600
  backoffLimit: 0
  template:
    metadata:
      annotations:
        sidecar.istio.io/inject: "true"
        proxy.istio.io/config: '{"holdApplicationUntilProxyStarts": true}'
    spec:
      restartPolicy: Never
      serviceAccountName: reviewsignal-apikey-admin
      securityContext: { runAsNonRoot: true, runAsUser: 1000 }
      containers:
        - name: apikey
          image: <the image digest currently deployed>
          command: ["/bin/sh", "-c"]
          args:
            - >-
              node dist/server/api-keys.js create --name databricks-exports --roles x3m_admin
              --routes "GET /v1/admin/*" --expires-days 365
              --secret-name reviewsignal-clients/production/databricks-exports;
              code=$?;
              node -e "fetch('http://localhost:15020/quitquitquit',{method:'POST'}).catch(()=>{})";
              exit $code
          envFrom:
            - configMapRef: { name: reviewsignal-config }
            - secretRef: { name: reviewsignal-env }
          env:
            - { name: API_KEY_ACTOR, value: "ops@x3m: TICKET-123" }
```

The consumer reads `apiKey` from that secret (JSON with `apiKey`, `client`,
`keyId`, `environment`). Grant the consumer's role `secretsmanager:GetSecretValue`
on its own secret only.

Typical keys:

| Client | Roles | Allowlists |
| --- | --- | --- |
| `loomit-core` | `service` | none (acts for any publisher) |
| `databricks-exports` | `x3m_admin` | routes `GET /v1/admin/*` |
| A tool for one publisher | `service` | `--publishers pub-123`, read routes only |

Other commands, with the same Job and a different `args`:

- `rotate --name <client> --overlap-days 7 --secret-name <secret>`: issues a new key with the same settings, writes it to the secret, and expires the old key after the overlap. Consumers pick up the new value on their next secret refresh.
- `revoke --name <client>` or `revoke --key-id <id>`: effective within 60 seconds on every pod.
- `list`: name, key id, state, roles, allowlists, expiry and last use (no secrets).

Monitor `reviewsignal_api_key_requests_total`: a rise in `client="unknown"`
outcomes (invalid, revoked, wrong_environment) means someone holds a bad or
leaked key.

## Database role

The service must connect as a role that row-level security applies to. With
the RDS master credentials (`database_master_secret_arn` output of the
Terraform module), once per environment:

```sql
create role reviewsignal login nosuperuser nobypassrls password '<generated>';
grant connect on database reviewsignal to reviewsignal;
alter database reviewsignal owner to reviewsignal;
```

Put `postgres://reviewsignal:<password>@<endpoint>:5432/reviewsignal?sslmode=verify-full`
in the runtime secret as `DATABASE_URL`, with the RDS CA bundle available to
Node (`NODE_EXTRA_CA_CERTS`) or `sslmode=require` until it is.

## Runtime secret

`reviewsignal-runtime/<env>` (Secrets Manager, JSON) holds `DATABASE_URL`,
`OPENROUTER_API_KEY`, `LOOMIT_NOTIFY_SECRET`,
`X3M_GOOGLE_SERVICE_ACCOUNT_JSON` and `API_KEY_PEPPER` (at least 32 random
characters, for example `openssl rand -base64 48`). Changing the pepper
invalidates every API key.
