# Uploads: publisher CSVs (raw review text), deleted after a retention period.
# Exports: Parquet/JSONL for Databricks and Druid.
resource "aws_s3_bucket" "uploads" {
  bucket = "x3m-${local.name}-uploads"
  tags   = local.tags
}

resource "aws_s3_bucket" "exports" {
  bucket = "x3m-${local.name}-export"
  tags   = local.tags
}

locals {
  buckets = {
    uploads = aws_s3_bucket.uploads
    exports = aws_s3_bucket.exports
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each                = local.buckets
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = local.buckets
  bucket   = each.value.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = local.buckets
  bucket   = each.value.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.data.arn
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "tls_only" {
  for_each = local.buckets
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value.arn, "${each.value.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = local.buckets
  bucket   = each.value.id
  policy   = data.aws_iam_policy_document.tls_only[each.key].json
}

resource "aws_s3_bucket_lifecycle_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id
  rule {
    id     = "expire-uploads"
    status = "Enabled"
    filter {}
    expiration {
      days = var.uploads_retention_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# Runtime secret synced by External Secrets into the pods. Its value (a JSON
# object with DATABASE_URL, OPENROUTER_API_KEY, LOOMIT_NOTIFY_SECRET,
# X3M_GOOGLE_SERVICE_ACCOUNT_JSON, API_KEY_PEPPER) is set out of band, never
# in Terraform state.
resource "aws_secretsmanager_secret" "runtime" {
  name       = "reviewsignal-runtime/${var.environment}"
  kms_key_id = aws_kms_key.data.arn
  tags       = local.tags
}
