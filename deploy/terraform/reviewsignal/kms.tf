# Data key: Secrets Manager (runtime and per-publisher secrets), S3 and RDS.
resource "aws_kms_key" "data" {
  description         = "${local.name} data"
  enable_key_rotation = true
  tags                = local.tags
}

resource "aws_kms_alias" "data" {
  name          = "alias/${local.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

# Image signing key for cosign (awskms://). Asymmetric, sign/verify only.
resource "aws_kms_key" "cosign" {
  count                    = var.create_ci_role ? 1 : 0
  description              = "ReviewSignal image signing (cosign)"
  key_usage                = "SIGN_VERIFY"
  customer_master_key_spec = "ECC_NIST_P256"
  tags                     = local.tags
}

resource "aws_kms_alias" "cosign" {
  count         = var.create_ci_role ? 1 : 0
  name          = "alias/reviewsignal-cosign"
  target_key_id = aws_kms_key.cosign[0].key_id
}
