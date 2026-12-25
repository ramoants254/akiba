output "cluster_name" { value = aws_eks_cluster.main.name }
output "cluster_endpoint" { value = aws_eks_cluster.main.endpoint }
output "ecr_repositories" { value = { for name, repo in aws_ecr_repository.service : name => repo.repository_url } }
output "private_subnet_ids" { value = values(aws_subnet.private)[*].id }
output "vpc_id" { value = aws_vpc.main.id }
output "postgres_address" { value = aws_db_instance.postgres.address }
output "postgres_database" { value = aws_db_instance.postgres.db_name }
output "redis_primary_endpoint" { value = aws_elasticache_replication_group.redis.primary_endpoint_address }
output "rabbitmq_amqps_endpoint" { value = aws_mq_broker.rabbitmq.instances[0].endpoints[0] }
output "backup_bucket" { value = aws_s3_bucket.backups.bucket }
