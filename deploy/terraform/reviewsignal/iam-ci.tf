# GitLab CI role, assumed with the job's OIDC token (id_tokens in
# .gitlab-ci.yml). Only main and release tags of the ReviewSignal project
# match; merge-request pipelines get no AWS access.
resource "aws_iam_openid_connect_provider" "gitlab" {
  count          = var.create_ci_role && var.gitlab_oidc_provider_arn == "" ? 1 : 0
  url            = var.gitlab_url
  client_id_list = ["sts.amazonaws.com"]
  # AWS validates OIDC issuers through its own trust store; the thumbprint is
  # required by the API but not used for public issuers.
  thumbprint_list = ["0000000000000000000000000000000000000000"]
  tags            = local.tags
}

locals {
  gitlab_provider_arn = var.gitlab_oidc_provider_arn != "" ? var.gitlab_oidc_provider_arn : try(aws_iam_openid_connect_provider.gitlab[0].arn, "")
  gitlab_host         = trimprefix(var.gitlab_url, "https://")
}

data "aws_iam_policy_document" "ci_trust" {
  count = var.create_ci_role ? 1 : 0
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.gitlab_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.gitlab_host}:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringLike"
      variable = "${local.gitlab_host}:sub"
      values = [
        "project_path:${var.gitlab_project_path}:ref_type:branch:ref:main",
        "project_path:${var.gitlab_project_path}:ref_type:tag:ref:v*",
      ]
    }
  }
}

resource "aws_iam_role" "ci" {
  count                = var.create_ci_role ? 1 : 0
  name                 = "gitlab-reviewsignal-ci"
  assume_role_policy   = data.aws_iam_policy_document.ci_trust[0].json
  max_session_duration = 3600
  tags                 = local.tags
}

data "aws_iam_policy_document" "ci" {
  count = var.create_ci_role ? 1 : 0
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid = "EcrPush"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [for repo in aws_ecr_repository.this : repo.arn]
  }
  statement {
    sid       = "Sign"
    actions   = ["kms:Sign", "kms:GetPublicKey", "kms:DescribeKey"]
    resources = [aws_kms_key.cosign[0].arn]
  }
}

resource "aws_iam_role_policy" "ci" {
  count  = var.create_ci_role ? 1 : 0
  name   = "reviewsignal-ci"
  role   = aws_iam_role.ci[0].id
  policy = data.aws_iam_policy_document.ci[0].json
}
