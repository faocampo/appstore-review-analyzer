# GitOps repository template

Seed for the GitLab repository Argo CD watches for ReviewSignal (ADR 0008),
e.g. `loomit-deploy/reviewsignal`, or a `reviewsignal/` folder in the
existing Loomit GitOps repository. Copy this directory's contents to its root.

```
apps/
  reviewsignal-staging.yaml       Argo CD Application (chart from ECR + values here)
  reviewsignal-production.yaml
environments/
  staging/values.yaml             account-specific values (platform team)
  staging/release.yaml            image digest, written by CI
  production/...
```

- **Promotion:** the `deploy-staging` and `deploy-production` jobs in
  `.gitlab-ci.yml` run `deploy/scripts/gitops-promote.sh`, which sets the chart
  version in `apps/reviewsignal-<env>.yaml` and the image digest in
  `environments/<env>/release.yaml`, and commits.
- **Staging** syncs automatically. **Production** syncs manually, through the
  `sync-production` job or an operator in Argo CD.
- **Rollback:** `git revert` the promotion commit. Argo CD returns to the
  previous chart version and image digest (staging at once, production on the
  next sync).
- **Access:** CI pushes with a project access token limited to this
  repository (`write_repository`). Protect `main`, allow that token's bot user
  to push, and require review for human changes.
