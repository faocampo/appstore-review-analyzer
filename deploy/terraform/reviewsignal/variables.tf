variable "environment" {
  description = "Environment name: staging or production."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production."
  }
}

variable "tags" {
  description = "Tags added to every resource."
  type        = map(string)
  default     = {}
}

# --- EKS ---------------------------------------------------------------------
variable "eks_oidc_provider_arn" {
  description = "ARN of the EKS cluster's IAM OIDC provider (IRSA)."
  type        = string
}

variable "eks_oidc_provider_url" {
  description = "Issuer URL of the EKS OIDC provider, without https:// (oidc.eks.<region>.amazonaws.com/id/<id>)."
  type        = string
}

variable "namespace" {
  description = "Kubernetes namespace of the release."
  type        = string
  default     = "reviewsignal"
}

variable "service_account" {
  description = "Service account of the API and worker (the chart's fullname)."
  type        = string
  default     = "reviewsignal"
}

variable "vpc_id" {
  description = "VPC of the EKS cluster."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets for the database."
  type        = list(string)
}

variable "eks_node_security_group_id" {
  description = "Security group of the EKS nodes (pods), allowed to reach the database."
  type        = string
}

# --- GitLab CI ---------------------------------------------------------------
variable "create_ci_role" {
  description = "Create the GitLab CI role (once per account; usually only in the account that owns ECR)."
  type        = bool
  default     = true
}

variable "gitlab_url" {
  description = "GitLab instance URL used as the OIDC issuer, e.g. https://gitlab.com."
  type        = string
  default     = "https://gitlab.com"
}

variable "gitlab_oidc_provider_arn" {
  description = "Existing IAM OIDC provider for GitLab. Empty creates one."
  type        = string
  default     = ""
}

variable "gitlab_project_path" {
  description = "GitLab project that builds ReviewSignal, e.g. x3m/reviewsignal."
  type        = string
}

# --- Private exposure ----------------------------------------------------------
variable "internal_nlb_arn" {
  description = "ARN of the internal NLB in front of the internal Istio gateway (created by the AWS Load Balancer Controller). Empty skips the PrivateLink endpoint service."
  type        = string
  default     = ""
}

variable "consumer_principals" {
  description = "IAM principals (account roots or roles) allowed to create endpoints to the PrivateLink service."
  type        = list(string)
  default     = []
}

variable "private_zone_name" {
  description = "Route 53 private zone for internal names, e.g. internal.x3m.example. Empty skips it."
  type        = string
  default     = ""
}

variable "internal_host" {
  description = "Host name of the API in the private zone, e.g. reviewsignal (reviewsignal.internal.x3m.example)."
  type        = string
  default     = "reviewsignal"
}

variable "internal_nlb_dns_name" {
  description = "DNS name of the internal NLB, for the record inside the EKS VPC."
  type        = string
  default     = ""
}

variable "internal_nlb_zone_id" {
  description = "Hosted zone id of the internal NLB."
  type        = string
  default     = ""
}

# --- Data ---------------------------------------------------------------------
variable "create_database" {
  description = "Create the RDS PostgreSQL 16 instance. Disable to use a shared cluster."
  type        = bool
  default     = true
}

variable "db_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.medium"
}

variable "db_allocated_storage" {
  description = "Initial storage in GiB."
  type        = number
  default     = 50
}

variable "db_multi_az" {
  description = "Multi-AZ deployment (recommended for production)."
  type        = bool
  default     = false
}

variable "uploads_retention_days" {
  description = "Days before uploaded CSVs are deleted."
  type        = number
  default     = 30
}
