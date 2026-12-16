---
title: "AWS CLI 설정부터 리소스 조회까지 완벽 가이드"
description: "AWS CLI v2 인증(CloudShell·IAM Identity Center·aws-vault)과 컴퓨팅·네트워크·스토리지·DB·관측성 서비스별 실전 조회 명령어, JMESPath·jq 쿼리 패턴을 정리합니다."
pubDate: 2026-02-03T11:00:00+09:00
updatedDate: 2026-12-17T04:30:00+09:00
tags:
  - AWS
  - CLI
  - IAM Identity Center
  - CloudShell
  - Cloud
  - DevOps
  - Infrastructure
heroImage: "../../assets/AWSCliGuide.png"
---

## 서론

AWS 콘솔은 화면을 여러 번 눌러야 리소스 상태를 확인하지만, **AWS CLI v2**는 터미널 한 줄로 수십 개 리소스를 테이블로 뽑고 스크립트로 자동화한다.

실무에서 AWS CLI를 잘 쓰는 기준은 두 가지다.
장기 액세스 키 대신 <strong>임시 자격 증명(IAM Identity Center·CloudShell)</strong>으로 안전하게 인증하는 것과, `--query`(JMESPath)와 `--filters`를 조합해 원하는 필드만 빠르게 추출하는 것이다.

이 글은 AWS CLI 인증 전략과 서비스 영역별 핵심 조회 명령어, 실무 쿼리 팁을 한 번에 찾아 쓸 수 있게 정리한다.
임시 자격 증명과 OIDC 페더레이션 내부 동작은 [AWS Credential & Federation 심화 가이드](/blog/aws-credential-federation-deep-dive)에서, 서버 내부 셸 접속은 [AWS Bastion Host 가이드](/blog/aws-bastion-host-guide)에서 다룬다.

---

## TL;DR

- <strong>평문 장기 액세스 키(`~/.aws/credentials`)를 쓰지 않는다</strong> — 조직 환경은 `IAM Identity Center`(`aws configure sso`), 즉석 조회는 `AWS CloudShell`, CI/CD는 OIDC 역할 위임을 표준으로 삼는다.
- <strong>IAM Identity Center는 AWS API 인증, Bastion·SSM은 서버 내부 셸 접속이다</strong> — 역할이 다르므로 API로 인스턴스 ID를 조회한 뒤 SSM이나 ProxyJump로 서버에 들어간다.
- <strong>`--query`와 `--output table`을 조합하면 콘솔보다 훨씬 빠르게 리소스를 훑는다</strong> — 기본 JSON 전체를 읽지 말고 필요한 컬럼만 추려낸다.
- <strong>로그 실시간 확인은 `aws logs tail --follow`를 쓴다</strong> — 스트림 이름을 일일이 찾는 `get-log-events`보다 장애 대응 속도가 빠르다.
- <strong>운영 변경 명령 전에는 `aws sts get-caller-identity`로 현재 계정·역할을 먼저 확인한다</strong> — 다중 계정 환경에서 프로필 혼동으로 인한 사고를 막는다.

---

## 1. AWS CLI 인증 전략과 초기 설정

### 1.1 인증 방식 선택: CloudShell · IAM Identity Center · 액세스 키

AWS는 영구 액세스 키 대신 수명이 짧은 임시 자격 증명을 기본값으로 권장한다.

| 인증 방식 | 보안 수준 | 로컬 설치 | 권장 상황 |
|----------|----------|----------|----------|
| **AWS CloudShell** | 높음 | 불필요 | 브라우저에서 즉석 리소스 조회·테스트 (리전별 1GB 무료 홈) |
| **IAM Identity Center** | 높음 | AWS CLI v2 | 회사·다중 계정 환경의 일상 운영 (무료, MFA·권한 세트 통합) |
| **OIDC Role Assumption** | 높음 | 불필요 | GitHub Actions·GitLab CI 파이프라인 |
| **액세스 키 + `aws-vault`** | 중간 | CLI + `aws-vault` | SSO가 없는 레거시 계정에서 로컬 작업 시 OS 키체인 암호화 |
| **평문 액세스 키** | 낮음 | AWS CLI v2 | 비권장 (유출 시 즉시 침해 위험) |

처음 AWS를 다루면 **IAM Identity Center**와 **Bastion Host** 역할을 헷갈리기 쉽다.
IAM Identity Center는 AWS API(EC2 목록 조회, S3 버킷 확인, RDS 설정 변경)를 호출하기 위한 인증이고, Bastion Host나 SSM Session Manager는 EC2 운영체제 안으로 들어가 로그와 프로세스를 확인하는 경로다.

### 1.2 IAM Identity Center (`aws configure sso`) 설정

macOS에서는 `brew install awscli`로 AWS CLI v2를 설치한다.
관리자가 AWS Organizations 관리 계정에서 IAM Identity Center를 활성화하고 포털 URL을 공유하면, 사용자는 아래 명령 한 번으로 SSO 세션을 등록한다.

```bash
aws configure sso
```

프롬프트에서 입력하는 핵심 값은 네 가지다.

- `SSO session name`: 로컬 설정 묶음 이름(예: `company-sso`).
- `SSO start URL`: 관리자가 공유한 액세스 포털 URL(`https://<org>.awsapps.com/start`).
- `SSO region`: IAM Identity Center를 활성화한 리전(예: `ap-northeast-2`).
- `CLI profile name`: 터미널에서 `--profile`로 부를 별칭(예: `prod`, `dev`).

설정을 마치면 `~/.aws/config`에 아래처럼 저장한다.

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

매일 작업을 시작할 때 SSO 로그인을 갱신하고, 현재 계정과 역할을 확인한 뒤 명령을 실행한다.

```bash
aws sso login --profile prod
export AWS_PROFILE=prod
aws sts get-caller-identity
```

- `aws sso login`: 브라우저로 MFA 인증을 통과해 임시 토큰을 받는다.
- `aws sts get-caller-identity`: 현재 세션이 가리키는 AWS 계정 ID와 IAM 역할 ARN을 출력한다.

### 1.3 불가피한 액세스 키와 `aws-vault`

CI/CD 파이프라인이라면 정적 키 대신 GitHub Actions OIDC로 IAM 역할을 임시 위임한다.
개인 실습 계정처럼 SSO가 없어 액세스 키를 써야 한다면 `~/.aws/credentials` 평문 파일 대신 **`aws-vault`**로 OS 키체인에 암호화해 보관한다.

```bash
brew install aws-vault
aws-vault add dev-legacy
aws-vault exec dev-legacy -- aws sts get-caller-identity
```

- `aws-vault add`: 액세스 키를 macOS Keychain이나 OS 키링에 암호화해 저장한다.
- `aws-vault exec`: STS 임시 세션 토큰을 자동 발급해 하위 명령에 주입하므로 장기 키가 프로세스 환경에 직접 노출하지 않는다.

---

## 2. 컴퓨팅·컨테이너 리소스 조회

### 2.1 EC2·EBS·보안 그룹 조회

운영 중 가장 자주 확인하는 실행 중인 EC2 요약 테이블이다.

```bash
aws ec2 describe-instances \
  --filters "Name=instance-state-name,Values=running" \
  --query 'Reservations[*].Instances[*].[InstanceId,InstanceType,PrivateIpAddress,Placement.AvailabilityZone,Tags[?Key==`Name`].Value|[0]]' \
  --output table
```

미연결(`available`) 상태로 비용만 나가는 고아 EBS 볼륨과 특정 VPC의 보안 그룹을 조회한다.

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

- `--filters`: 서버 측에서 먼저 걸러 받아 응답 크기와 실행 시간을 줄인다.
- `Tags[?Key==\`Name\`].Value|[0]`: 태그 배열에서 `Name` 값 하나만 꺼내는 JMESPath 관용구다.

### 2.2 ECS·EKS·Lambda 조회

컨테이너와 서버리스 상태를 한눈에 확인하는 명령 모음이다.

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

- ECS 서비스에서 `runningCount`와 `desiredCount`가 계속 어긋나면 `describe-services --query 'services[0].events[:5]'`로 최근 배포 실패 원인을 확인한다.

---

## 3. 네트워크·스토리지·데이터베이스 조회

### 3.1 VPC·서브넷·ALB·Route 53·CloudFront

서브넷별 남은 IPv4 주소 수(`AvailableIpAddressCount`)는 EKS 파드나 오토스케일링 장애 점검에서 가장 먼저 본다.

```bash
aws ec2 describe-subnets \
  --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'Subnets[*].[SubnetId,CidrBlock,AvailabilityZone,AvailableIpAddressCount,Tags[?Key==`Name`].Value|[0]]' \
  --output table
```

로드 밸런서와 타깃 그룹 헬스 상태를 확인한다.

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

DNS 호스팅 영역과 CloudFront 배포 목록 조회 명령이다.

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

### 3.2 S3·RDS·Aurora·DynamoDB·ElastiCache

S3 버킷 총 용량과 객체 수를 확인한다.

```bash
aws s3 ls s3://<bucket-name>/ --recursive --human-readable --summarize
```

RDS 인스턴스와 Aurora 클러스터 상태를 조회한다.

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

DynamoDB 테이블과 ElastiCache 복제 그룹 상태 조회 명령이다.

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

- `aws dynamodb scan`은 테이블 전체를 읽어 RCU 비용이 급증하므로 운영 테이블에서는 `query`나 `--max-items 10`으로 제한한다.

---

## 4. 메시징·보안·관측성 조회

### 4.1 IAM·Secrets Manager·SSM Parameter Store

장기 액세스 키가 남아 있는지 감사하고, 관리형 인스턴스 SSM 연결 상태를 확인한다.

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

- `secretsmanager get-secret-value`나 `ssm get-parameter --with-decryption` 출력은 터미널 히스토리나 공유 화면에 남지 않게 주의한다.

### 4.2 CloudWatch 경보·로그와 SQS·SNS

현재 `ALARM` 상태인 경보만 추리고, 애플리케이션 로그를 실시간으로 스트리밍한다.

```bash
aws cloudwatch describe-alarms \
  --state-value ALARM \
  --query 'MetricAlarms[*].[AlarmName,MetricName,StateReason]' \
  --output table
```

```bash
aws logs tail <log-group-name> --since 30m --follow --format short
```

SQS 큐에 쌓인 대기·처리 중 메시지 수(적체 여부)를 확인한다.

```bash
aws sqs get-queue-attributes \
  --queue-url <queue-url> \
  --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
```

- `aws logs tail`: 로그 스트림 이름을 몰라도 그룹 전체의 최신 로그를 실시간으로 보며, `--filter-pattern "ERROR"`로 에러만 걸러낼 수 있다.

---

## 5. 실무 생산성을 높이는 CLI 쿼리 패턴

### 5.1 `--query`(JMESPath)와 `jq` 조합

AWS CLI v2는 서버 응답 JSON을 클라이언트에서 필터링하는 **JMESPath**(`--query`)를 내장한다.

| 목적 | JMESPath 표현식 예시 |
|------|---------------------|
| 필요한 필드만 객체로 매핑 | `--query 'Items[*].{Name:Name,Status:Status}'` |
| 조건 필터링 (백틱으로 리터럴 감싸기) | `--query 'Items[?Status==\`ACTIVE\`]'` |
| 특정 키 기준 정렬 | `--query 'sort_by(Images, &CreationDate)[-1].ImageId'` |
| 중첩 배열 평탄화 | `--query 'Reservations[].Instances[].InstanceId'` |

복잡한 가공이나 집계는 JSON 출력에 `jq`를 파이프로 잇는 편이 읽기 쉽다.

```bash
aws ec2 describe-instances --no-cli-pager \
  | jq -r '.Reservations[].Instances[] | [.InstanceId, .State.Name, .InstanceType] | @tsv'
```

- `--no-cli-pager`: AWS CLI v2 기본 페이저(`less`)가 스크립트 실행을 멈추지 않도록 해제한다. `~/.aws/config`에 `cli_pager =`를 비워 두면 전역으로 끈다.

### 5.2 안전한 운영 습관과 일괄 점검 스크립트

운영 계정에서 CLI를 실행할 때 실수를 줄이는 세 가지 습관이다.

1. **변경 전 `--dry-run` 검증**: EC2·VPC 계열 변경 API는 `--dry-run`으로 IAM 권한과 파라미터 유효성을 실제 변경 없이 먼저 확인한다.
2. **프롬프트에 `AWS_PROFILE` 표시**: `starship`이나 zsh 프롬프트에 현재 `AWS_PROFILE`을 띄워 운영 계정 오조작을 막는다.
3. **읽기 전용 프로필 기본 사용**: 일상 조회는 `ReadOnlyAccess` 프로필을 쓰고, 변경 작업 시에만 명시적으로 `--profile prod-admin`을 넘긴다.

<details>
<summary>더 자세히: 계정 주요 리소스 10초 요약 스크립트</summary>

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

- `export AWS_PAGER=""`를 선언해 각 명령이 페이저에서 멈추지 않고 한 번에 출력하게 만든다.

</details>

---

## 정리

AWS CLI를 안전하고 빠르게 쓰려면 인증 방식과 조회 패턴 두 축만 먼저 잡으면 충분하다.

- **인증 기준 (1절)**: 평문 액세스 키를 버리고 **IAM Identity Center**(`aws configure sso`)와 **CloudShell**을 표준으로 삼으며, CI/CD는 OIDC 역할 위임을 쓴다.
- **영역별 조회 (2~4절)**: `--filters`로 서버 측 범위를 좁히고 `--query`와 `--output table`로 핵심 컬럼만 확인하며, 로그 실시간 추적에는 `aws logs tail --follow`를 활용한다.
- **실무 안전장치 (5절)**: `aws sts get-caller-identity`, `--dry-run`, 읽기 전용 기본 프로필 습관으로 다중 계정 환경의 오조작을 예방한다.

---

## 부록

### 관련 글과 공식 참고 자료

- [AWS Credential & Federation 심화 가이드](/blog/aws-credential-federation-deep-dive) — STS 임시 자격 증명, IAM Identity Center, OIDC 동작 원리
- [AWS EC2 가이드](/blog/aws-ec2-guide) — EC2·EBS·Auto Scaling·트러블슈팅 실무 기준
- [AWS Bastion Host 가이드](/blog/aws-bastion-host-guide) — SSM Session Manager, EICE, Bastion 접속 비교
- [AWS CLI v2 공식 사용자 가이드](https://docs.aws.amazon.com/cli/latest/userguide/)
- [AWS CLI 명령어 레퍼런스](https://awscli.amazonaws.com/v2/documentation/api/latest/index.html)
- [JMESPath 공식 튜토리얼](https://jmespath.org/tutorial.html)
