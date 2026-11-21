# ReviewSignal AWS reference module

Terraform for the AWS resources in ADR 0008, for the platform team to apply
in its own layout. No backend and no provider block: instantiate it per
environment and pass the EKS, VPC and GitLab values. `terraform validate`
runs against it, but it has not been applied in an X3M account yet.

| File | Resources |
| --- | --- |
| `ecr.tf` | `reviewsignal` and `charts/reviewsignal` (immutable tags, scan on push, lifecycle) |
| `iam-ci.tf` | GitLab OIDC provider and `gitlab-reviewsignal-ci` (main and `v*` tags of one project; ECR push, KMS sign) |
| `iam-runtime.tf` | IRSA roles: runtime (publisher secrets, buckets, data key) and apikey admin (consumer secrets) |
| `kms.tf` | Data key (secrets, S3, RDS) and the cosign signing key |
| `storage.tf` | Uploads (30-day expiry) and export buckets, TLS-only and KMS-encrypted; the runtime secret shell |
| `database.tf` | RDS PostgreSQL 16, private, TLS forced, pods-only security group, RDS-managed master password |
| `network.tf` | PrivateLink endpoint service on the internal NLB, Route 53 private zone and record |
| `consumer/` | Per consumer VPC: interface endpoint, security group, private zone record |

Order of operations:

1. Apply this module with `internal_nlb_arn` empty.
2. Install the internal Istio gateway (`deploy/platform/istio-internal-gateway-values.yaml`); the AWS Load Balancer Controller creates the internal NLB.
3. Set `internal_nlb_arn`, `internal_nlb_dns_name`, `internal_nlb_zone_id` and `consumer_principals`; apply again.
4. Each consumer applies `consumer/`; accept the endpoint connection on the provider side.

```hcl
module "reviewsignal_production" {
  source = "./deploy/terraform/reviewsignal"

  environment                = "production"
  eks_oidc_provider_arn      = module.eks.oidc_provider_arn
  eks_oidc_provider_url      = module.eks.oidc_provider
  vpc_id                     = module.vpc.vpc_id
  private_subnet_ids         = module.vpc.private_subnets
  eks_node_security_group_id = module.eks.node_security_group_id
  gitlab_project_path        = "x3m/reviewsignal"
  private_zone_name          = "internal.x3m.example"
  consumer_principals        = ["arn:aws:iam::111111111111:root"]
  db_multi_az                = true
}
```
