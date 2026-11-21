output "runtime_role_arn" {
  description = "IRSA role for the API and worker (serviceAccount.irsaRoleArn)."
  value       = aws_iam_role.runtime.arn
}

output "apikey_admin_role_arn" {
  description = "IRSA role for the apikey CLI job (apiKeys.admin.serviceAccount.irsaRoleArn)."
  value       = aws_iam_role.apikey_admin.arn
}

output "ci_role_arn" {
  description = "GitLab CI role (CI_AWS_ROLE_ARN)."
  value       = try(aws_iam_role.ci[0].arn, null)
}

output "cosign_key" {
  description = "cosign key reference (COSIGN_KMS_KEY)."
  value       = try("awskms:///${aws_kms_alias.cosign[0].name}", null)
}

output "ecr_registry" {
  description = "ECR registry host (ECR_REGISTRY)."
  value       = "${local.account_id}.dkr.ecr.${local.region}.amazonaws.com"
}

output "uploads_bucket" {
  value = aws_s3_bucket.uploads.bucket
}

output "exports_bucket" {
  value = aws_s3_bucket.exports.bucket
}

output "runtime_secret_name" {
  description = "externalSecrets.remoteKey."
  value       = aws_secretsmanager_secret.runtime.name
}

output "database_endpoint" {
  value = try(aws_db_instance.this[0].address, null)
}

output "database_master_secret_arn" {
  description = "RDS-managed master credentials; used once to create the application role."
  value       = try(aws_db_instance.this[0].master_user_secret[0].secret_arn, null)
}

output "endpoint_service_name" {
  description = "PrivateLink service name that consumers connect to."
  value       = try(aws_vpc_endpoint_service.api[0].service_name, null)
}

output "private_zone_id" {
  value = try(aws_route53_zone.internal[0].zone_id, null)
}
