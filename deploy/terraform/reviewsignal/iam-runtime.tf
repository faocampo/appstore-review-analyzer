# IRSA roles. Runtime (API and worker): per-publisher secrets under
# reviewsignal/<env>/, the two buckets and the data key. The runtime secret
# (reviewsignal-runtime/<env>) is read by External Secrets, not by this role.
locals {
  secrets_prefix_arn = "arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:reviewsignal/${var.environment}/*"
  clients_prefix_arn = "arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:reviewsignal-clients/${var.environment}/*"
}

data "aws_iam_policy_document" "irsa_trust" {
  for_each = {
    runtime = var.service_account
    apikey  = "${var.service_account}-apikey-admin"
  }
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [var.eks_oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${var.eks_oidc_provider_url}:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "${var.eks_oidc_provider_url}:sub"
      values   = ["system:serviceaccount:${var.namespace}:${each.value}"]
    }
  }
}

resource "aws_iam_role" "runtime" {
  name               = local.name
  assume_role_policy = data.aws_iam_policy_document.irsa_trust["runtime"].json
  tags               = local.tags
}

data "aws_iam_policy_document" "runtime" {
  statement {
    sid = "PublisherSecrets"
    actions = [
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
      "secretsmanager:TagResource",
    ]
    resources = [local.secrets_prefix_arn]
  }
  statement {
    sid       = "Buckets"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.uploads.arn}/*", "${aws_s3_bucket.exports.arn}/*"]
  }
  statement {
    sid       = "ListBuckets"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.uploads.arn, aws_s3_bucket.exports.arn]
  }
  statement {
    sid       = "DataKey"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "runtime" {
  name   = local.name
  role   = aws_iam_role.runtime.id
  policy = data.aws_iam_policy_document.runtime.json
}

# apikey CLI job: writes consumer API keys to reviewsignal-clients/<env>/*.
resource "aws_iam_role" "apikey_admin" {
  name               = "${local.name}-apikey-admin"
  assume_role_policy = data.aws_iam_policy_document.irsa_trust["apikey"].json
  tags               = local.tags
}

data "aws_iam_policy_document" "apikey_admin" {
  statement {
    actions = [
      "secretsmanager:CreateSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:PutSecretValue",
      "secretsmanager:TagResource",
    ]
    resources = [local.clients_prefix_arn]
  }
  statement {
    actions   = ["kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "apikey_admin" {
  name   = "${local.name}-apikey-admin"
  role   = aws_iam_role.apikey_admin.id
  policy = data.aws_iam_policy_document.apikey_admin.json
}
