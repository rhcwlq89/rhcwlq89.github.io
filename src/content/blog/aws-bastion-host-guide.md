---
title: "AWS Private EC2 접속 가이드: SSM · EICE vs Bastion Host"
description: "Private EC2 관리 접속을 위한 SSM Session Manager, EC2 Instance Connect Endpoint, 전통 Bastion Host 비교와 보안 그룹 체이닝·SSH ProxyJump·보안 강화·Terraform 구성까지 정리합니다."
pubDate: 2026-02-03T10:00:00+09:00
updatedDate: 2026-12-17T03:50:00+09:00
tags:
  - AWS
  - EC2
  - Bastion
  - SSM
  - SSH
  - Security
  - VPC
heroImage: "../../assets/bastion_setting_guide.png"
---

## 서론

운영 환경의 애플리케이션 서버와 데이터베이스는 인터넷에서 직접 닿지 않는 프라이빗 서브넷에 둔다.
문제는 장애 분석이나 긴급 패치, 사내 DB 터널링이 필요할 때 운영자가 프라이빗 EC2에 안전하게 들어가야 한다는 점이다.

오랫동안 퍼블릭 서브넷에 중계 서버(Bastion Host)를 띄우는 방식이 표준이었지만, 2026년 AWS에서는 <strong>SSM Session Manager</strong>와 <strong>EC2 Instance Connect Endpoint(EICE)</strong>가 퍼블릭 IP와 SSH 키 관리 부담을 대체하고 있다.
다만 규제 감사 요구나 고정 출발지 IP 허용, 레거시 SFTP·SSH 도구 호환 때문에 전통 Bastion Host가 여전히 필요한 현장도 있다.

이 글은 프라이빗 EC2 접속 방식 세 가지를 먼저 비교하고, SSM Session Manager·EICE 설정과 전통 Bastion Host 구축·보안 강화·트러블슈팅을 실무 기준으로 정리한다.
VPC 서브넷·NAT·라우팅 기초는 [AWS Private EC2 구축 가이드 1편](/blog/aws-private-ec2-guide-1)과 [AWS VPC & Edge Routing 가이드 0편](/blog/aws-vpc-edge-routing-guide-0)에서 다룬다.

---

## TL;DR

- <strong>신규 운영 환경의 기본 선택은 SSM Session Manager다</strong> — SSH 포트 22와 퍼블릭 IPv4, 정적 SSH 키 없이 IAM 권한으로 접속하고 모든 세션 명령을 감사 로그로 남긴다.
- <strong>SSM 에이전트 없이 순수 SSH·SCP가 필요하면 EC2 Instance Connect Endpoint를 쓴다</strong> — Bastion EC2 서버를 따로 운영하지 않고 프라이빗 서브넷 인스턴스에 직접 SSH 터널을 연다.
- <strong>전통 Bastion Host를 둘 때는 보안 그룹 체이닝과 `SSH ProxyJump`가 필수다</strong> — Bastion에 프라이빗 키를 절대 복사하지 말고, Private EC2는 Bastion 보안 그룹 ID만 인바운드로 허용한다.
- <strong>웹 서비스 트래픽과 관리 접속 경로를 완전히 분리한다</strong> — 사용자 HTTPS 트래픽은 퍼블릭 서브넷 ALB가 받고, 관리 접속은 SSM·EICE·Bastion 경로로만 통제한다.
- <strong>Bastion 인스턴스는 `t4g.nano`·IMDSv2 강제·허용 IP 제한·CloudWatch 로그 수집을 기본선으로 삼는다</strong> — 미사용 퍼블릭 IPv4 과금(월 약 $3.6)과 브루트포스 노출을 함께 줄인다.

---

## 1. Private EC2 접속 방식 3가지 비교

프라이빗 서브넷의 EC2에 접속하는 경로는 크게 세 가지다.
신규 환경이라면 아래 우선순위로 적합성을 검토한다.

1. <strong>SSM Session Manager</strong> (기본 권장)
2. <strong>EC2 Instance Connect Endpoint (EICE)</strong>
3. <strong>전통 Bastion Host</strong>

```mermaid
flowchart LR
    Admin["운영자 로컬 PC"]
    subgraph Path1["1. SSM Session Manager (기본 권장)"]
        SSM["AWS SSM API (HTTPS 443)"]
    end
    subgraph Path2["2. EC2 Instance Connect Endpoint"]
        EICE["EICE (VPC 내부 관리형 엔드포인트)"]
    end
    subgraph Path3["3. 전통 Bastion Host"]
        Bastion["Public Subnet Bastion (Port 22)"]
    end
    PrivateEC2["Private Subnet EC2"]

    Admin -->|IAM 인증| SSM --> PrivateEC2
    Admin -->|IAM + 임시 SSH 키| EICE -->|Port 22| PrivateEC2
    Admin -->|허용 IP + SSH 키| Bastion -->|ProxyJump Port 22| PrivateEC2
```

| 비교 항목 | SSM Session Manager | EC2 Instance Connect Endpoint (EICE) | 전통 Bastion Host |
|----------|---------------------|--------------------------------------|------------------|
| **인바운드 포트 22** | 불필요 (완전 차단) | 프라이빗 EC2만 EICE 보안 그룹에서 허용 | 퍼블릭 인터넷에서 특정 IP 허용 필요 |
| **별도 서버 관리** | 없음 (SSM Agent만 필요) | 없음 (AWS 관리형, VPC당 1개 무료) | OS 패치·HA·보안 강화 직접 관리 |
| **인증 방식** | IAM 정책 + MFA | IAM 정책 + 60초 임시 SSH 키 | SSH 키 페어 (선택적 PAM MFA) |
| **세션 감사 로깅** | 명령·입출력 전체 CloudWatch/S3 자동 기록 | CloudTrail 접속 이벤트 기록 | `/var/log/secure` 수동 수집 필요 |
| **포트 포워딩 · 파일 전송** | 포트 포워딩 지원 (RDS 터널링 포함), 파일은 S3 경유 | 네이티브 SSH·SCP·SFTP·RDP 지원 | 네이티브 SSH·SCP·SFTP·포트 포워딩 지원 |
| **운영 비용** | NAT 또는 SSM VPC 엔드포인트 3종 비용 | 엔드포인트 자체 무료 (데이터 전송량만 과금) | EC2 + 퍼블릭 IPv4(월 ~$3.6) 상시 과금 |

---

## 2. 권장 대안: SSM Session Manager와 EICE

### 2.1 SSM Session Manager 구성

SSM Session Manager는 인스턴스 안의 `amazon-ssm-agent`가 AWS SSM 엔드포인트로 아웃바운드 HTTPS(443) 연결을 맺는 구조다.
인바운드 보안 그룹 규칙을 하나도 열지 않고도 셸 접속과 프라이빗 RDS 포트 포워딩을 모두 처리한다.

1. EC2 IAM 역할에 관리형 정책 `AmazonSSMManagedInstanceCore`를 연결한다.
2. 프라이빗 서브넷에 NAT 게이트웨이 또는 SSM 인터페이스 VPC 엔드포인트 3종(`ssm`, `ssmmessages`, `ec2messages`)을 배치한다.
3. 로컬 PC에 AWS CLI와 Session Manager Plugin을 설치한 뒤 아래 명령으로 접속한다.

```bash
aws ssm start-session --target <instance-id>
```

프라이빗 서브넷의 RDS나 내부 관리자 포트에 로컬에서 터널링할 때도 Bastion 없이 한 줄로 연다.

```bash
aws ssm start-session \
  --target <instance-id> \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters '{"host":["<rds-endpoint>"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```

- `--target`: 프라이빗 서브넷에서 대상 RDS에 닿는 EC2 인스턴스 ID를 넣는다.
- 연결 후 로컬 PC에서 `localhost:15432`로 접속하면 트래픽이 IAM 인증을 거쳐 프라이빗 RDS `5432` 포트로 안전하게 전달한다.

> <strong>참고 (Private Bastion 패턴)</strong>:
> Lambda나 Fargate만 운영해 VPC 안에 EC2가 0대인 환경에서 프라이빗 RDS에 접속해야 하면 퍼블릭 포트 22 Bastion을 만들지 않는다.
> 대신 퍼블릭 IP 없이 프라이빗 서브넷에 `t4g.nano` 1대만 띄우고 SSM 포트 포워딩 경유지로 쓰거나 AWS Client VPN을 도입한다.

### 2.2 EC2 Instance Connect Endpoint (EICE) 구성

SSM 에이전트를 설치할 수 없는 커스텀 이미지이거나 `scp`·`sftp`·RDP 도구를 그대로 써야 할 때는 EICE가 Bastion을 대체한다.
EICE를 프라이빗 서브넷에 하나 생성하고, Private EC2 보안 그룹이 EICE 보안 그룹에서 오는 22번 포트만 허용하게 묶는다.

```bash
aws ec2 create-instance-connect-endpoint \
  --subnet-id <private-subnet-id> \
  --security-group-ids <eice-sg-id>
```

```bash
aws ec2-instance-connect ssh \
  --instance-id <instance-id> \
  --connection-type eice
```

- `create-instance-connect-endpoint`: VPC당 1개 엔드포인트를 생성한다(생성 후 `create-complete` 상태까지 약 1~2분 걸린다).
- `ec2-instance-connect ssh`: IAM 권한을 검증한 뒤 60초짜리 임시 공개키를 인스턴스에 주입하고 EICE 터널로 즉시 SSH 접속한다.

---

## 3. 전통 Bastion Host 아키텍처와 보안 그룹 설계

고객사 방화벽에서 고정 퍼블릭 IP를 화이트리스트해야 하거나, 사내 규정상 전용 점프 서버가 필요하면 Bastion Host를 구축한다.
이때 관리 접속 경로(Bastion)와 사용자 웹 트래픽 경로(ALB)를 보안 그룹 체이닝으로 명확히 나눈다.

```mermaid
flowchart TB
    User["웹 사용자"] -->|HTTPS 443| ALB["Public Subnet ALB (sg-alb)"]
    Admin["운영자 (허용 IP)"] -->|SSH 22| Bastion["Public Subnet Bastion (sg-bastion)"]
    ALB -->|HTTP 8080 from sg-alb| App["Private Subnet EC2 (sg-private)"]
    Bastion -->|SSH 22 from sg-bastion| App
```

### 3.1 보안 그룹 체이닝 규칙

보안 그룹은 CIDR 대역 대신 **상위 보안 그룹 ID를 소스로 참조**해야 인스턴스 IP가 바뀌어도 규칙이 깨지지 않는다.

| 보안 그룹 | 인바운드 허용 | 소스 | 비고 |
|----------|-------------|------|------|
| `sg-bastion` | TCP 22 | 회사 VPN·고정 IP(`/32`) | `0.0.0.0/0` 절대 금지 |
| `sg-alb` | TCP 443, 80 | `0.0.0.0/0` | HTTP 80은 HTTPS 443으로 리다이렉트 |
| `sg-private` | TCP 22 | `sg-bastion` | Bastion을 거친 SSH만 허용 |
| `sg-private` | TCP 8080 | `sg-alb` | ALB를 거친 웹 트래픽만 허용 |

```bash
aws ec2 authorize-security-group-ingress \
  --group-id <private-sg-id> \
  --protocol tcp \
  --port 22 \
  --source-group <bastion-sg-id>
```

- `--source-group`: IP 대역 대신 Bastion 보안 그룹 ID를 지정해 프라이빗 EC2로의 SSH 진입을 단일 지점으로 묶는다.

### 3.2 Bastion 인스턴스 생성 기준

Bastion 서버는 CPU 부하가 거의 없으므로 Graviton 기반 **`t4g.nano`** 또는 **`t4g.micro`**에 Amazon Linux 2023을 올린다.
고정 IP가 필요하면 탄력적 IP를 연결하고, 가용성이 중요하면 Auto Scaling Group(`min=1, max=1`)으로 단일 인스턴스 장애 시 자동 복구하게 구성한다.

```bash
aws ec2 run-instances \
  --image-id <al2023-arm64-ami-id> \
  --instance-type t4g.nano \
  --key-name <key-pair-name> \
  --security-group-ids <bastion-sg-id> \
  --subnet-id <public-subnet-id> \
  --associate-public-ip-address \
  --metadata-options "HttpTokens=required,HttpPutResponseHopLimit=1" \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":8,"VolumeType":"gp3","Encrypted":true}}]' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=bastion-host}]'
```

- `--metadata-options "HttpTokens=required,HttpPutResponseHopLimit=1"`: Bastion 생성 시점부터 IMDSv2를 강제한다.
- 루트 볼륨은 `gp3` 8GB 암호화 볼륨이면 충분하며, Bastion 자체에는 업무용 IAM 권한을 부여하지 않는다.

---

## 4. 안전한 SSH 접속: ProxyJump와 파일 전송

Bastion에 프라이빗 키(`.pem`)를 업로드한 뒤 2단계로 SSH 접속하는 방식은 금지한다.
Bastion을 탈취당하는 순간 프라이빗 키까지 함께 유출한다.

### 4.1 SSH ProxyJump (표준 방식)

OpenSSH 7.3 이상이 기본 지원하는 <strong>`ProxyJump` (`-J`)</strong>는 로컬 PC에서 Private EC2까지 종단 간 암호화 터널을 직접 맺는다.
`ForwardAgent`(`-A`)와 달리 Bastion에 에이전트 소켓조차 노출하지 않아 가장 안전하다.

```bash
ssh -J ec2-user@<bastion-public-ip> -i ~/.ssh/<key-file>.pem ec2-user@<private-ec2-ip>
```

매번 옵션을 치지 않도록 `~/.ssh/config`에 호스트 별칭을 등록하고 권한을 `600`으로 제한한다.

```sshconfig
Host bastion
    HostName <bastion-public-ip>
    User ec2-user
    IdentityFile ~/.ssh/<key-file>.pem

Host app-1
    HostName <private-ec2-ip>
    User ec2-user
    IdentityFile ~/.ssh/<key-file>.pem
    ProxyJump bastion

Host 10.0.11.* 10.0.12.*
    User ec2-user
    IdentityFile ~/.ssh/<key-file>.pem
    ProxyJump bastion
```

- 설정 후 `chmod 600 ~/.ssh/config`를 실행하면 `ssh app-1` 또는 `ssh 10.0.11.45`만으로 자동 경유 접속한다.
- 파일 전송 역시 같은 설정을 그대로 써서 `scp ./app.conf app-1:/tmp/` 또는 `sftp app-1`으로 실행한다.

### 4.2 로컬 포트 포워딩 (프라이빗 DB·내부 대시보드 접근)

Bastion을 경유해 프라이빗 서브넷의 RDS나 내부 관리 페이지에 접속할 때는 `-L` 옵션을 조합한다.

```bash
ssh -N -L 15432:<rds-endpoint>:5432 bastion
```

- `-N`: 원격 셸을 열지 않고 포트 포워딩 터널만 유지한다.
- 로컬 DB 클라이언트에서 `localhost:15432`로 붙으면 Bastion을 통해 프라이빗 RDS로 연결한다.

---

## 5. Bastion 보안 강화와 Terraform 자동화

### 5.1 필수 보안 강화 4가지

전통 Bastion을 외부에 노출해야 한다면 아래 네 가지는 반드시 적용한다.

1. <strong>`/etc/ssh/sshd_config` 강화</strong>: `PermitRootLogin no`, `PasswordAuthentication no`, `MaxAuthTries 3`, `ClientAliveInterval 300`, `ClientAliveCountMax 2`, `AllowUsers ec2-user`를 적용한다.
   저장 후 `sudo systemctl restart sshd`로 설정을 반영한다.
2. **Fail2ban 적용**: 반복 인증 실패 IP를 자동 차단해 스캐너와 브루트포스 트래픽을 걸러낸다.
3. **CloudWatch Logs 중앙 수집**: `/var/log/secure` 접속 로그를 CloudWatch Logs로 실시간 전송해 침해 시 로컬 로그 변조에 대비한다.
4. **접근 IP 최소화 및 정기 패치**: 보안 그룹 인바운드는 사내 VPN 고정 IP로 한정하고, AWS Systems Manager Patch Manager나 주기적 인스턴스 교체로 OS 패치를 유지한다.

<details>
<summary>더 자세히: Bastion 보안 그룹·인스턴스 최소 Terraform 코드</summary>

```hcl
resource "aws_security_group" "bastion" {
  name        = "bastion-sg"
  description = "Allow SSH only from trusted corporate CIDRs"
  vpc_id      = var.vpc_id

  ingress {
    description = "SSH from trusted IPs"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = var.allowed_ssh_cidrs
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "private_ec2" {
  name        = "private-ec2-sg"
  description = "Allow SSH only from Bastion SG"
  vpc_id      = var.vpc_id

  ingress {
    description     = "SSH from Bastion"
    from_port       = 22
    to_port         = 22
    protocol        = "tcp"
    security_groups = [aws_security_group.bastion.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_instance" "bastion" {
  ami                    = data.aws_ami.al2023_arm64.id
  instance_type          = "t4g.nano"
  key_name               = var.key_name
  subnet_id              = var.public_subnet_id
  vpc_security_group_ids = [aws_security_group.bastion.id]

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
    encrypted   = true
  }

  tags = {
    Name = "bastion-host"
  }
}
```

- `allowed_ssh_cidrs`에는 기본값으로 `0.0.0.0/0`을 두지 말고 변수 입력을 필수로 강제한다.
- Terraform 기초와 상태 관리 패턴은 [Terraform 기초 가이드](/blog/terraform-basics-guide)를 참고한다.

</details>

---

## 6. 접속 장애 트러블슈팅

접속이 실패하면 오류 메시지부터 확인해 원인을 좁힌다.

| 증상 | 주요 원인 | 1차 확인 방법 |
|------|----------|--------------|
| **`Connection timed out`** | 보안 그룹에 내 현재 IP 누락, 퍼블릭 라우팅(IGW) 누락, NACL 차단 | `curl ifconfig.me`로 내 IP 확인 후 `sg-bastion`과 라우팅 테이블 점검 |
| **`Permission denied (publickey)`** | 키 파일 권한 오류, OS별 기본 사용자명 불일치, 다른 키 페어 지정 | `chmod 400 ~/.ssh/<key>.pem`, AL2023은 `ec2-user`·Ubuntu는 `ubuntu` 확인 |
| **Bastion은 되지만 Private EC2 실패** | `sg-private`에 `sg-bastion` 인바운드 누락, 잘못된 프라이빗 IP | Bastion에서 `nc -zv <private-ip> 22`로 TCP 22 도달 여부 테스트 |
| **SSM Session Manager 대상 미표시** | IAM 역할 누락, 프라이빗 서브넷 NAT/VPC 엔드포인트 부재, 에이전트 중지 | `aws ssm describe-instance-information` 및 VPC 엔드포인트 3종 상태 확인 |

```bash
ssh -vvv -J bastion app-1
```

- `-vvv`: 키 교환, 프록시 점프, 인증 실패 지점을 단계별로 출력해 어느 홉에서 막혔는지 바로 찾는다.

---

## 정리

프라이빗 EC2 접속 아키텍처는 **관리 접속을 얼마나 좁히고 감사 가능하게 통제하는가**가 핵심이다.

- **접속 방식 선택 (1~2절)**: 신규 환경은 **SSM Session Manager**를 기본값으로 두고, 순수 SSH·SCP가 필요하면 **EC2 Instance Connect Endpoint**를 우선 검토한다.
- <strong>Bastion 구축 기준 (3~4절)</strong>: 전통 Bastion이 불가피할 때만 `t4g.nano`, 보안 그룹 체이닝(`sg-bastion`에서 `sg-private` 허용), `SSH ProxyJump` 조합을 쓰고 Bastion에 프라이빗 키를 두지 않는다.
- **보안·진단 (5~6절)**: IMDSv2 강제, 허용 IP 최소화, `sshd_config` 강화, CloudWatch Logs 중앙 수집을 기본으로 깔고, 접속 오류 시 `ssh -vvv`와 `nc -zv`로 홉 단위로 격리한다.

---

## 부록

### 관련 글과 공식 참고 자료

- [AWS EC2 가이드](/blog/aws-ec2-guide) — EC2 인스턴스 타입, EBS, IMDSv2, SSM, 모니터링 전반
- [AWS Private EC2 구축 가이드 1편](/blog/aws-private-ec2-guide-1) — 프라이빗 서브넷 EC2 배치와 NAT·VPC 엔드포인트 구성
- [AWS VPC & Edge Routing 가이드 0편](/blog/aws-vpc-edge-routing-guide-0) — VPC 라우팅과 ALB·엣지 트래픽 흐름
- [Terraform 기초 가이드](/blog/terraform-basics-guide) — AWS 인프라 코드화와 상태 관리
- [AWS Systems Manager Session Manager 공식 문서](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html)
- [Amazon EC2 Instance Connect Endpoint 공식 문서](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connect-using-eice.html)
- [OpenSSH ProxyJump 매뉴얼](https://man.openbsd.org/ssh_config#ProxyJump)
