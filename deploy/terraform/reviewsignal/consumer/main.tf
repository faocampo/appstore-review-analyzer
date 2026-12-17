# Consumer side of the PrivateLink connection, applied in each VPC (and
# account) that calls ReviewSignal: an interface endpoint to the endpoint
# service, a security group that only admits the consumer's own clients, and
# a private zone so the same internal name resolves to the endpoint.
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

variable "name" {
  description = "Name prefix, e.g. reviewsignal-production-databricks."
  type        = string
}

variable "vpc_id" {
  description = "Consumer VPC."
  type        = string
}

variable "subnet_ids" {
  description = "Consumer subnets for the endpoint (one per AZ)."
  type        = list(string)
}

variable "client_cidr_blocks" {
  description = "CIDR blocks of the clients allowed to call the API (HTTPS)."
  type        = list(string)
}

variable "endpoint_service_name" {
  description = "Output endpoint_service_name of the provider module."
  type        = string
}

variable "private_zone_name" {
  description = "Same zone name as the provider side, e.g. internal.x3m.example."
  type        = string
}

variable "internal_host" {
  description = "Host name in the zone, e.g. reviewsignal."
  type        = string
  default     = "reviewsignal"
}

variable "tags" {
  type    = map(string)
  default = {}
}

resource "aws_security_group" "endpoint" {
  name        = "${var.name}-endpoint"
  description = "HTTPS to ReviewSignal through PrivateLink"
  vpc_id      = var.vpc_id
  tags        = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  for_each          = toset(var.client_cidr_blocks)
  security_group_id = aws_security_group.endpoint.id
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "HTTPS from ReviewSignal clients"
}

resource "aws_vpc_endpoint" "api" {
  vpc_id              = var.vpc_id
  service_name        = var.endpoint_service_name
  vpc_endpoint_type   = "Interface"
  subnet_ids          = var.subnet_ids
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = false
  tags                = merge(var.tags, { Name = "${var.name}-endpoint" })
}

resource "aws_route53_zone" "internal" {
  name = var.private_zone_name
  vpc {
    vpc_id = var.vpc_id
  }
  tags = var.tags
}

resource "aws_route53_record" "api" {
  zone_id = aws_route53_zone.internal.zone_id
  name    = "${var.internal_host}.${var.private_zone_name}"
  type    = "A"
  alias {
    name                   = aws_vpc_endpoint.api.dns_entry[0].dns_name
    zone_id                = aws_vpc_endpoint.api.dns_entry[0].hosted_zone_id
    evaluate_target_health = true
  }
}

output "endpoint_id" {
  description = "Interface endpoint; the provider accepts the connection (acceptance_required)."
  value       = aws_vpc_endpoint.api.id
}

output "api_url" {
  value = "https://${var.internal_host}.${var.private_zone_name}"
}
