# PrivateLink endpoint service in front of the internal NLB of the internal
# Istio gateway, so other VPCs and accounts reach the API without peering or
# public exposure. Consumers create an interface endpoint (see ./consumer).
resource "aws_vpc_endpoint_service" "api" {
  count                      = var.internal_nlb_arn == "" ? 0 : 1
  acceptance_required        = true
  network_load_balancer_arns = [var.internal_nlb_arn]
  allowed_principals         = var.consumer_principals
  tags                       = merge(local.tags, { Name = "${local.name}-api" })
}

# Private zone inside the EKS VPC (and any VPC routed to it). Consumers that
# use PrivateLink create the same name in their own private zone, pointing at
# their endpoint.
resource "aws_route53_zone" "internal" {
  count = var.private_zone_name == "" ? 0 : 1
  name  = var.private_zone_name
  vpc {
    vpc_id = var.vpc_id
  }
  tags = local.tags

  lifecycle {
    # More VPCs are associated with aws_route53_zone_association.
    ignore_changes = [vpc]
  }
}

resource "aws_route53_record" "api" {
  count   = var.private_zone_name != "" && var.internal_nlb_dns_name != "" ? 1 : 0
  zone_id = aws_route53_zone.internal[0].zone_id
  name    = "${var.internal_host}.${var.private_zone_name}"
  type    = "A"
  alias {
    name                   = var.internal_nlb_dns_name
    zone_id                = var.internal_nlb_zone_id
    evaluate_target_health = true
  }
}
