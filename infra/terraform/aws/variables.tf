variable "name" {
  type    = string
  default = "akiba"
}
variable "environment" {
  type        = string
  description = "Environment name such as staging or production"
}
variable "aws_region" {
  type    = string
  default = "af-south-1"
}
variable "kubernetes_version" {
  type        = string
  description = "An EKS Kubernetes version currently supported in the selected region"
}
variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}
variable "operator_cidrs" {
  type        = list(string)
  description = "Public IPv4 CIDRs allowed to reach the EKS API; use your fixed office/VPN CIDR"
}
variable "node_instance_types" {
  type    = list(string)
  default = ["t3.large"]
}
variable "node_min_size" {
  type    = number
  default = 2
}
variable "node_desired_size" {
  type    = number
  default = 2
}
variable "node_max_size" {
  type    = number
  default = 6
}
variable "az_count" {
  type        = number
  default     = 3
  description = "Three availability zones support the multi-AZ RabbitMQ broker."
  validation {
    condition     = var.az_count == 3
    error_message = "The selected RabbitMQ cluster mode requires exactly three availability zones."
  }
}
variable "postgres_engine_version" {
  type        = string
  default     = null
  description = "Optional exact supported PostgreSQL engine version."
}
variable "postgres_instance_class" {
  type    = string
  default = "db.t4g.medium"
}
variable "postgres_allocated_storage" {
  type    = number
  default = 50
}
variable "postgres_max_allocated_storage" {
  type    = number
  default = 200
}
variable "postgres_multi_az" {
  type    = bool
  default = true
}
variable "database_name" {
  type    = string
  default = "akiba"
}
variable "database_username" {
  type    = string
  default = "akiba"
}
variable "database_password" {
  type      = string
  sensitive = true
}
variable "redis_engine_version" {
  type    = string
  default = null
}
variable "redis_instance_class" {
  type    = string
  default = "cache.t4g.small"
}
variable "redis_auth_token" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.redis_auth_token) >= 16 && length(var.redis_auth_token) <= 128
    error_message = "ElastiCache Redis auth tokens must be 16 to 128 characters."
  }
}
variable "rabbitmq_engine_version" {
  type        = string
  description = "A RabbitMQ engine version supported by Amazon MQ in the selected region."
}
variable "rabbitmq_instance_type" {
  type    = string
  default = "mq.m7g.large"
}
variable "rabbitmq_username" {
  type    = string
  default = "akiba"
}
variable "rabbitmq_password" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.rabbitmq_password) >= 12 && length(var.rabbitmq_password) <= 250
    error_message = "RabbitMQ password must be between 12 and 250 characters."
  }
}
