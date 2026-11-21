# PostgreSQL 16 for the service. The master password is managed by RDS in
# Secrets Manager. The application connects as a separate NOSUPERUSER
# NOBYPASSRLS role (docs/operations/internal-api.md#database-role), so
# row-level security applies to it.
resource "aws_db_subnet_group" "this" {
  count      = var.create_database ? 1 : 0
  name       = local.name
  subnet_ids = var.private_subnet_ids
  tags       = local.tags
}

resource "aws_security_group" "database" {
  count       = var.create_database ? 1 : 0
  name        = "${local.name}-db"
  description = "ReviewSignal PostgreSQL: EKS pods only"
  vpc_id      = var.vpc_id
  tags        = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "database_from_eks" {
  count                        = var.create_database ? 1 : 0
  security_group_id            = aws_security_group.database[0].id
  referenced_security_group_id = var.eks_node_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "PostgreSQL from EKS"
}

resource "aws_db_parameter_group" "this" {
  count  = var.create_database ? 1 : 0
  name   = local.name
  family = "postgres16"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  tags = local.tags
}

resource "aws_db_instance" "this" {
  count                               = var.create_database ? 1 : 0
  identifier                          = local.name
  engine                              = "postgres"
  engine_version                      = "16"
  instance_class                      = var.db_instance_class
  allocated_storage                   = var.db_allocated_storage
  max_allocated_storage               = var.db_allocated_storage * 4
  storage_type                        = "gp3"
  storage_encrypted                   = true
  kms_key_id                          = aws_kms_key.data.arn
  db_name                             = "reviewsignal"
  username                            = "reviewsignal_admin"
  manage_master_user_password         = true
  db_subnet_group_name                = aws_db_subnet_group.this[0].name
  vpc_security_group_ids              = [aws_security_group.database[0].id]
  parameter_group_name                = aws_db_parameter_group.this[0].name
  publicly_accessible                 = false
  multi_az                            = var.db_multi_az
  backup_retention_period             = 14
  deletion_protection                 = true
  copy_tags_to_snapshot               = true
  final_snapshot_identifier           = "${local.name}-final"
  auto_minor_version_upgrade          = true
  performance_insights_enabled        = true
  performance_insights_kms_key_id     = aws_kms_key.data.arn
  iam_database_authentication_enabled = false
  tags                                = local.tags
}
