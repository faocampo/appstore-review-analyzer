# GitLab CI and deployment setup

One-time setup of the GitLab pipeline (`.gitlab-ci.yml`) and the GitOps
deployment described in [ADR 0008](../adr/0008-gitlab-ci-argocd.md). Most
steps belong to the platform team.

## 1. AWS (Terraform)

Apply `deploy/terraform/reviewsignal` per environment ([README](../../deploy/terraform/reviewsignal/README.md)).
Its outputs feed the variables below and the GitOps values.

## 2. GitLab project

1. Create the project (e.g. `x3m/reviewsignal`) as a **pull mirror** of the
   GitHub repository (Settings > Repository > Mirroring repositories, with a
   read-only GitHub token). Enable "Trigger pipelines for mirror updates".
2. Protect `main` and tags `v*`; only release managers may create tags.
3. Create the environments `staging` and `production`; protect
   `production` (deployment approval by release managers).
4. Set Pages visibility to project members (internal API docs).

## 3. CI/CD variables

| Variable | Value | Flags |
| --- | --- | --- |
| `AWS_REGION` | e.g. `us-east-1` | |
| `ECR_REGISTRY` | Terraform output `ecr_registry` | |
| `CI_AWS_ROLE_ARN` | Terraform output `ci_role_arn` | protected |
| `COSIGN_KMS_KEY` | Terraform output `cosign_key` | protected |
| `GITOPS_REPO_URL` | https URL of the GitOps repository | protected |
| `GITOPS_TOKEN` | project access token on the GitOps repository, `write_repository` only | protected, masked |
| `ARGOCD_SERVER` | Argo CD API host | protected |
| `ARGOCD_AUTH_TOKEN` | token of an Argo CD account with `get` and `sync` on the two ReviewSignal apps only | protected, masked |
| `SMOKE_URL_STAGING`, `SMOKE_URL_PRODUCTION` | internal URLs | protected |
| `SMOKE_API_KEY_STAGING`, `SMOKE_API_KEY_PRODUCTION` | keys for client `ci-smoke`, route `GET /v1/onboarding` only | protected, masked |

## 4. Runners

- Default jobs run on any Linux runner.
- `image` uses Docker-in-Docker (privileged runner). If the runners are not
  privileged, replace that job with the platform's standard builder.
- `smoke-staging` and `smoke-production` carry the tag `aws-vpc`: they must
  run inside the VPC so the private name resolves.
- Mirror the tool images to the internal registry or an ECR pull-through
  cache and pin them by digest.

## 5. GitOps repository and Argo CD

1. Create the GitOps repository from `deploy/gitops/` and replace the
   PLACEHOLDERs (ECR registry, repository URL, cluster names, account
   values in `environments/<env>/values.yaml`).
2. Register in Argo CD: the GitOps repository, and the ECR registry as a
   Helm OCI repository (`enableOCI: true`) with credentials the platform
   keeps refreshed (ECR tokens last 12 hours).
3. Add `apps/` to the app-of-apps, or apply the two Applications once.
4. Enforce signed images with the cluster admission policy (Kyverno or
   Gatekeeper) using the cosign public key (`cosign public-key --key $COSIGN_KMS_KEY`).

## 6. Release flow

| Event | What runs |
| --- | --- |
| Merge request | verify, security scans, contract checks (no AWS access) |
| Merge to `main` | all checks, image and chart to ECR, `deploy-staging` commits to GitOps, Argo CD syncs staging, `verify-staging` waits for health, `smoke-staging` calls the internal URL |
| Tag `vX.Y.Z` | the same build, Kotlin client and API docs published; `deploy-production` (manual, protected) commits to GitOps; `sync-production` (manual) syncs and waits; `smoke-production` |

Rollback: revert the promotion commit in the GitOps repository (staging
resyncs automatically; production on the next sync).
