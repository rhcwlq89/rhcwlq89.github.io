---
title: "AWS CLI Setup and Resource Query Guide"
description: "Practical guide to AWS CLI v2 authentication (CloudShell, IAM Identity Center, aws-vault), resource inspection across compute, network, storage, DB, and observability services, plus JMESPath and jq tips."
pubDate: "2026-02-03T11:00:00+09:00"
updatedDate: "2026-12-17T04:30:00+09:00"
lang: en
tags: ["AWS", "CLI", "IAM Identity Center", "CloudShell", "Cloud", "DevOps", "Infrastructure"]
heroImage: "../../../assets/AWSCliGuide.png"
---

## Introduction

Clicking through multiple AWS Console screens slows down incident response and routine audits. **AWS CLI v2** lets you inspect dozens of resources in a single tabular command and automate repeatable operational checks.

Using the AWS CLI well comes down to two habits: authenticating with **short-lived temporary credentials** (IAM Identity Center or CloudShell) instead of static access keys, and filtering noise with `--filters`, `--query` (JMESPath), and `--output table`.

This guide covers authentication setup, high-frequency inspection commands grouped by domain, and everyday productivity patterns.
For deeper credential architecture, see [AWS Credential & Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive); for OS-level server access, see [AWS Bastion Host Guide](/en/blog/aws-bastion-host-guide).

---

## TL;DR

- <strong>Avoid plaintext long-lived keys in `~/.aws/credentials`</strong> — default to `IAM Identity Center` (`aws configure sso`) for teams, `AWS CloudShell` for quick lookups, and OIDC role assumption for CI/CD.
- <strong>IAM Identity Center authenticates AWS APIs; Bastion and SSM enter the OS shell</strong> — query instance IDs via CLI first, then open a shell with SSM or ProxyJump.
- <strong>Pair `--query` with `--output table` to scan fleets faster than the console</strong> — extract only the columns you need instead of scrolling through raw JSON.
- <strong>Stream live logs with `aws logs tail --follow`</strong> — skip looking up log stream names manually during incidents.
- <strong>Always verify `aws sts get-caller-identity` before mutating resources</strong> — prevents cross-account mistakes when switching profiles.

---

## 1. AWS CLI Authentication Strategy

### 1.1 Choosing an Authentication Method

AWS recommends short-lived temporary credentials over static IAM user keys across every workflow.

| Method | Security | Local Setup | Recommended Use |
|--------|----------|-------------|-----------------|
| **AWS CloudShell** | High | None | Quick browser lookups and one-off commands (1 GB free per Region) |
| **IAM Identity Center** | High | AWS CLI v2 | Daily team and multi-account operations (free, centralized MFA & permission sets) |
| **OIDC Role Assumption** | High | None | GitHub Actions and GitLab CI pipelines |
| **Access Keys + `aws-vault`** | Medium | CLI + `aws-vault` | Legacy accounts without SSO; encrypts keys in OS keychain |
| **Plaintext Access Keys** | Low | AWS CLI v2 | Discouraged (immediate exposure if leaked) |

A common point of confusion is **IAM Identity Center vs. Bastion Host**.
IAM Identity Center authenticates HTTPS calls to the AWS Control Plane (listing EC2 instances, inspecting S3 buckets, modifying RDS). Bastion Hosts and SSM Session Manager connect inside an EC2 operating system to inspect application logs or local processes.

### 1.2 Setting Up IAM Identity Center (`aws configure sso`)

Install AWS CLI v2 (for example, `brew install awscli` on macOS). Once your organization administrator enables IAM Identity Center and shares the access portal URL, register your session once:

```bash
aws configure sso
```

Provide four values at the prompts:

- `SSO session name`: local label for your SSO configuration (such as `company-sso`).
- `SSO start URL`: portal URL shared by your admin (`https://<org>.awsapps.com/start`).
- `SSO region`: Region where IAM Identity Center is enabled (such as `ap-northeast-2`).
- `CLI profile name`: profile alias used with `--profile` (such as `prod`, `dev`).

The resulting `~/.aws/config` looks like this:

```ini
[sso-session company-sso]
sso_start_url = https://my-company.awsapps.com/start
sso_region = ap-northeast-2
sso_registration_scopes = sso:account:access

[profile prod]
sso_session = company-sso
sso_account_id = 123456789012
sso_role_name = ReadOnlyAccess
region = ap-northeast-2
output = json
```

Refresh your session daily and confirm the active account and role before running commands:

```bash
aws sso login --profile prod
export AWS_PROFILE=prod
aws sts get-caller-identity
```

- `aws sso login`: opens the browser for MFA authentication and caches temporary tokens.
- `aws sts get-caller-identity`: prints the active AWS account ID and assumed role ARN.

### 1.3 Legacy Access Keys with `aws-vault`

For CI/CD pipelines, prefer OIDC federation over static IAM keys.
When an older sandbox account still requires access keys, store them encrypted in your OS keychain with **`aws-vault`** instead of plaintext `~/.aws/credentials`:

```bash
brew install aws-vault
aws-vault add dev-legacy
aws-vault exec dev-legacy -- aws sts get-caller-identity
```

- `aws-vault add`: encrypts static keys inside macOS Keychain or your OS keyring.
- `aws-vault exec`: mints temporary STS credentials and injects only short-lived tokens into the subprocess.

---

## 2. Compute and Container Inspection

### 2.1 EC2, EBS, and Security Groups

List running EC2 instances with Name tags in a compact table:

```bash
aws ec2 describe-instances \
  --filters "Name=instance-state-name,Values=running" \
  --query 'Reservations[*].Instances[*].[InstanceId,InstanceType,PrivateIpAddress,Placement.AvailabilityZone,Tags[?Key==`Name`].Value|[0]]' \
  --output table
```

Find unattached (`available`) EBS volumes incurring idle charges and list Security Groups in a VPC:

```bash
aws ec2 describe-volumes \
  --filters "Name=status,Values=available" \
  --query 'Volumes[*].[VolumeId,Size,VolumeType,AvailabilityZone,CreateTime]' \
  --output table
```

```bash
aws ec2 describe-security-groups \
  --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'SecurityGroups[*].[GroupId,GroupName,Description]' \
  --output table
```

- `--filters`: filters server-side before returning JSON, reducing payload size and latency.
- `Tags[?Key==\`Name\`].Value|[0]`: standard JMESPath idiom to pull a single tag value.

### 2.2 ECS, EKS, and Lambda

Inspect container services, Kubernetes clusters, and Lambda functions:

```bash
aws ecs describe-services \
  --cluster <cluster-name> \
  --services <service-name> \
  --query 'services[*].[serviceName,status,runningCount,desiredCount,pendingCount]' \
  --output table
```

```bash
aws eks describe-cluster \
  --name <cluster-name> \
  --query 'cluster.{Name:name,Status:status,Version:version,Endpoint:endpoint}' \
  --output table
```

```bash
aws lambda list-functions \
  --query 'Functions[*].[FunctionName,Runtime,MemorySize,Timeout,LastModified]' \
  --output table
```

- When ECS `runningCount` lags behind `desiredCount`, inspect the latest five service events via `describe-services --query 'services[0].events[:5]'`.

---

## 3. Networking, Storage, and Databases

### 3.1 VPC, Subnets, ALB, Route 53, and CloudFront

Check remaining IPv4 addresses per subnet (`AvailableIpAddressCount`)—the first check during EKS pod scheduling or Auto Scaling failures:

```bash
aws ec2 describe-subnets \
  --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'Subnets[*].[SubnetId,CidrBlock,AvailabilityZone,AvailableIpAddressCount,Tags[?Key==`Name`].Value|[0]]' \
  --output table
```

Inspect load balancers and target health:

```bash
aws elbv2 describe-load-balancers \
  --query 'LoadBalancers[*].[LoadBalancerName,Type,Scheme,State.Code,DNSName]' \
  --output table
```

```bash
aws elbv2 describe-target-health \
  --target-group-arn <target-group-arn> \
  --query 'TargetHealthDescriptions[*].[Target.Id,Target.Port,TargetHealth.State,TargetHealth.Reason]' \
  --output table
```

List Route 53 hosted zones and CloudFront distributions:

```bash
aws route53 list-hosted-zones \
  --query 'HostedZones[*].[Id,Name,ResourceRecordSetCount]' \
  --output table
```

```bash
aws cloudfront list-distributions \
  --query 'DistributionList.Items[*].[Id,DomainName,Status,Origins.Items[0].DomainName]' \
  --output table
```

### 3.2 S3, RDS, Aurora, DynamoDB, and ElastiCache

Summarize S3 bucket object count and total storage size:

```bash
aws s3 ls s3://<bucket-name>/ --recursive --human-readable --summarize
```

Check RDS instances and Aurora clusters:

```bash
aws rds describe-db-instances \
  --query 'DBInstances[*].[DBInstanceIdentifier,DBInstanceClass,Engine,DBInstanceStatus,Endpoint.Address]' \
  --output table
```

```bash
aws rds describe-db-clusters \
  --query 'DBClusters[*].[DBClusterIdentifier,Engine,Status,Endpoint]' \
  --output table
```

Inspect DynamoDB tables and ElastiCache replication groups:

```bash
aws dynamodb describe-table \
  --table-name <table-name> \
  --query 'Table.[TableName,TableStatus,ItemCount,TableSizeBytes,BillingModeSummary.BillingMode]' \
  --output table
```

```bash
aws elasticache describe-replication-groups \
  --query 'ReplicationGroups[*].[ReplicationGroupId,Status,NodeGroups[0].PrimaryEndpoint.Address]' \
  --output table
```

- Avoid unbounded `aws dynamodb scan` on production tables; prefer `query` or cap reads with `--max-items 10`.

---

## 4. Messaging, Security, and Observability

### 4.1 IAM, Secrets Manager, and SSM Parameter Store

Audit lingering static access keys and confirm SSM Agent connectivity:

```bash
aws iam list-access-keys --user-name <user-name>
aws iam get-access-key-last-used --access-key-id <access-key-id>
```

```bash
aws ssm describe-instance-information \
  --query 'InstanceInformationList[*].[InstanceId,PingStatus,PlatformName,IPAddress]' \
  --output table
```

```bash
aws secretsmanager list-secrets \
  --query 'SecretList[*].[Name,LastChangedDate,LastAccessedDate]' \
  --output table
```

```bash
aws ssm get-parameter --name <parameter-path> --with-decryption
```

- Keep `--with-decryption` and `get-secret-value` outputs out of shared terminals and shell logs.

### 4.2 CloudWatch Alarms, Live Logs, and SQS

List firing alarms, tail live logs, and check SQS queue backlog depth:

```bash
aws cloudwatch describe-alarms \
  --state-value ALARM \
  --query 'MetricAlarms[*].[AlarmName,MetricName,StateReason]' \
  --output table
```

```bash
aws logs tail <log-group-name> --since 30m --follow --format short
```

```bash
aws sqs get-queue-attributes \
  --queue-url <queue-url> \
  --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
```

- `aws logs tail` aggregates across all streams in a log group automatically and supports `--filter-pattern "ERROR"` for quick triage.

---

## 5. Productivity Patterns for Daily Operations

### 5.1 Mastering `--query` (JMESPath) and `jq`

AWS CLI v2 evaluates **JMESPath** expressions client-side via `--query`:

| Goal | JMESPath Expression |
|------|---------------------|
| Project named fields | `--query 'Items[*].{Name:Name,Status:Status}'` |
| Filter by literal (wrap in backticks) | `--query 'Items[?Status==\`ACTIVE\`]'` |
| Sort and take latest | `--query 'sort_by(Images, &CreationDate)[-1].ImageId'` |
| Flatten nested lists | `--query 'Reservations[].Instances[].InstanceId'` |

For complex transformations, pipe JSON output into `jq`:

```bash
aws ec2 describe-instances --no-cli-pager \
  | jq -r '.Reservations[].Instances[] | [.InstanceId, .State.Name, .InstanceType] | @tsv'
```

- `--no-cli-pager` disables the interactive `less` pager in scripts (or set `cli_pager =` globally in `~/.aws/config`).

### 5.2 Safe Multi-Account Habits and Quick Summary Script

Three habits prevent costly CLI mistakes in production:

1. **Test mutations with `--dry-run`**: validate IAM permissions and parameters on EC2/VPC APIs before executing real changes.
2. **Display `AWS_PROFILE` in your shell prompt**: use `starship` or a zsh prompt segment so the active account is always visible.
3. **Default to a read-only profile**: keep daily terminals on `ReadOnlyAccess` and pass `--profile prod-admin` explicitly only when applying changes.

<details>
<summary>More detail: 10-second multi-service health summary script</summary>

```bash
#!/usr/bin/env bash
set -euo pipefail

export AWS_PAGER=""

echo "=== Identity ==="
aws sts get-caller-identity --output table

echo "=== Running EC2 ==="
aws ec2 describe-instances \
  --filters "Name=instance-state-name,Values=running" \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,PrivateIpAddress,Tags[?Key==`Name`].Value|[0]]' \
  --output table

echo "=== RDS Instances ==="
aws rds describe-db-instances \
  --query 'DBInstances[].[DBInstanceIdentifier,DBInstanceClass,Engine,DBInstanceStatus]' \
  --output table

echo "=== CloudWatch Alarms (ALARM) ==="
aws cloudwatch describe-alarms \
  --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName,MetricName]' \
  --output table
```

- Setting `export AWS_PAGER=""` ensures every section prints sequentially without pausing on a pager.

</details>

---

## Recap

Mastering the AWS CLI requires only consistent authentication hygiene and a handful of reusable query patterns:

- **Authentication (§1)**: replace plaintext static keys with **IAM Identity Center** (`aws configure sso`) and **CloudShell**, and use OIDC federation for CI/CD.
- **Domain queries (§2–§4)**: combine server-side `--filters` with `--query` and `--output table`, and use `aws logs tail --follow` for live incident logs.
- **Operational guardrails (§5)**: rely on `aws sts get-caller-identity`, `--dry-run`, and read-only default profiles to avoid cross-account accidents.

---

## Appendix

### Related Guides and Official References

- [AWS Credential & Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive) — STS temporary credentials, IAM Identity Center, and OIDC federation
- [AWS EC2 Guide](/en/blog/aws-ec2-guide) — EC2 generations, EBS, Auto Scaling, and troubleshooting
- [AWS Bastion Host Guide](/en/blog/aws-bastion-host-guide) — comparing SSM Session Manager, EICE, and Bastion Hosts
- [AWS CLI v2 User Guide](https://docs.aws.amazon.com/cli/latest/userguide/)
- [AWS CLI Command Reference](https://awscli.amazonaws.com/v2/documentation/api/latest/index.html)
- [JMESPath Tutorial](https://jmespath.org/tutorial.html)
