# ADR 0008: Build on GitLab CI, deploy with Argo CD, expose privately

- **Status:** Accepted
- **Date:** 2026-11-21
- **Deciders:** Fede (CTO), ReviewSignal developer; platform team to confirm the open items
- **Supersedes:** [ADR 0002](0002-ci-platform.md)
- **Related:** [ADR 0007](0007-service-api-keys.md), [GitLab CI setup](../operations/gitlab-ci.md), [internal API guide](../operations/internal-api.md)

## Context

ReviewSignal is embedded in Loomit and runs in X3M's EKS cluster (Istio,
Argo CD). Loomit builds with GitLab CI. Development of ReviewSignal stays on
GitHub for now.

## Decision

1. **Source and CI.** GitHub stays the development repository and pull-request
   gate (GitHub Actions). A GitLab project pull-mirrors it and runs
   `.gitlab-ci.yml`: the same checks, GitLab SAST, secret detection and
   dependency scanning, the OpenAPI breaking-change gate, the Kotlin client
   for Loomit core, the image and the chart.
2. **Artifacts.** The image goes to ECR with immutable tags (git SHA on main,
   `vX.Y.Z` on releases), scanned with Trivy, signed with cosign through a KMS
   key, with an SPDX SBOM attestation. The chart goes to ECR as an OCI
   artifact. GitLab reaches AWS with its OIDC token and a role limited to
   `main` and `v*` tags of this project; no static AWS keys.
3. **Deployment (GitOps).** CI commits the chart version and image digest to a
   GitOps repository (`deploy/gitops/` is its template). Argo CD deploys a
   multi-source Application: chart from ECR, values from the GitOps
   repository. Staging syncs automatically on every merge to `main`;
   production is promoted from a release tag by a manual, protected job and
   synced manually. Rollback is a `git revert` in the GitOps repository.
4. **Exposure.** No internet-facing endpoint. Loomit core calls the ClusterIP
   service through the mesh (mTLS + AuthorizationPolicy + API key). Other VPCs
   and accounts reach an internal Istio gateway behind an internal NLB through
   PrivateLink, resolved by a Route 53 private zone, TLS from ACM Private CA.
   Only `/v1/` is routed there.

## Consequences

- Two CI systems run the same checks; `.gitlab-ci.yml` and
  `.github/workflows/ci.yml` must be kept in step (both are short).
- The platform team owns: the GitLab mirror and variables, the Terraform in
  `deploy/terraform/reviewsignal`, the internal gateway, Argo CD's ECR
  credentials, and the cluster policy that admits only signed images.
- Image runners: the image job uses Docker-in-Docker; if runners are not
  privileged, swap that job for the platform's standard builder (BuildKit
  rootless or Kaniko).
- Open items: internal DNS name and consumer accounts/VPCs (PrivateLink may
  be unnecessary where a Transit Gateway already connects them); whether an
  internal gateway exists; GitOps repository location; runner type.
