# Image and Helm chart (OCI) repositories. Tags are immutable, so a tag
# (git SHA or release) always names the same digest.
resource "aws_ecr_repository" "this" {
  for_each             = var.create_ci_role ? toset(["reviewsignal", "charts/reviewsignal"]) : toset([])
  name                 = each.key
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
  }

  tags = local.tags
}

resource "aws_ecr_lifecycle_policy" "images" {
  count      = var.create_ci_role ? 1 : 0
  repository = aws_ecr_repository.this["reviewsignal"].name
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep release images"
        selection = {
          tagStatus      = "tagged"
          tagPatternList = ["v*"]
          countType      = "imageCountMoreThan"
          countNumber    = 500
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Keep the last 200 main-branch images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 200
        }
        action = { type = "expire" }
      },
    ]
  })
}
