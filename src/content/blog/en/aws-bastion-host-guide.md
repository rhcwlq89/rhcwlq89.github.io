---
title: "AWS Private EC2 Access Guide: SSM, EICE vs. Bastion Host"
description: "Compare SSM Session Manager, EC2 Instance Connect Endpoint, and traditional Bastion Hosts for Private EC2 administration, including Security Group chaining, SSH ProxyJump, hardening, and Terraform."
pubDate: "2026-02-03T10:00:00+09:00"
updatedDate: "2026-12-17T03:50:00+09:00"
lang: en
tags: ["AWS", "EC2", "Bastion", "SSM", "SSH", "Security", "VPC"]
heroImage: "../../../assets/bastion_setting_guide.png"
---

## Introduction

Production application servers and databases belong in private subnets with zero direct internet reachability.
Yet engineers still need secure administrative access for incident diagnostics, patching, and private database tunneling.

For years, deploying a jump server (Bastion Host) in a public subnet was the default solution. In 2026, **AWS Systems Manager (SSM) Session Manager** and **EC2 Instance Connect Endpoint (EICE)** eliminate public IPv4 charges, open port 22 rules, and static SSH keys for most teams. Still, strict compliance rules, fixed egress IP allowlists, or legacy SFTP workflows occasionally require a hardened Bastion Host.

This guide compares all three access patterns first, then walks through SSM Session Manager, EICE, and hardened Bastion Host setup with SSH ProxyJump, Terraform, and troubleshooting.
For VPC subnet and NAT fundamentals, see [AWS Private EC2 Deployment Guide Part 1](/en/blog/aws-private-ec2-guide-1) and [AWS VPC & Edge Routing Guide Part 0](/en/blog/aws-vpc-edge-routing-guide-0).

---

## TL;DR

- <strong>Default to SSM Session Manager for new environments</strong> — access private instances via IAM without opening SSH port 22, public IPv4 addresses, or managing SSH keys, with full session audit logs.
- <strong>Use EC2 Instance Connect Endpoint (EICE) when you need native SSH/SCP without SSM Agent</strong> — tunnel directly into private instances with no Bastion EC2 server to patch or pay for.
- <strong>When operating a traditional Bastion Host, enforce Security Group chaining and `SSH ProxyJump`</strong> — never copy private keys onto the Bastion, and restrict private EC2 port 22 to the Bastion Security Group ID.
- <strong>Separate user web traffic from administrative access</strong> — serve HTTPS through a public-subnet ALB while isolating admin shells to SSM, EICE, or Bastion paths.
- <strong>Harden every Bastion with `t4g.nano`, IMDSv2, restricted CIDR allowlists, and CloudWatch log shipping</strong> — minimize both public IPv4 cost (~$3.6/month) and brute-force exposure.

---

## 1. Comparing Three Private EC2 Access Patterns

Evaluate administrative access in this priority order:

1. **SSM Session Manager** (default)
2. **EC2 Instance Connect Endpoint (EICE)**
3. **Traditional Bastion Host**

```mermaid
flowchart LR
    Admin["Operator Workstation"]
    subgraph Path1["1. SSM Session Manager (Default)"]
        SSM["AWS SSM API (HTTPS 443)"]
    end
    subgraph Path2["2. EC2 Instance Connect Endpoint"]
        EICE["EICE (Managed VPC Endpoint)"]
    end
    subgraph Path3["3. Traditional Bastion Host"]
        Bastion["Public Subnet Bastion (Port 22)"]
    end
    PrivateEC2["Private Subnet EC2"]

    Admin -->|IAM Auth| SSM --> PrivateEC2
    Admin -->|IAM + Ephemeral Key| EICE -->|Port 22| PrivateEC2
    Admin -->|Allowlisted IP + SSH Key| Bastion -->|ProxyJump Port 22| PrivateEC2
```

| Dimension | SSM Session Manager | EC2 Instance Connect Endpoint (EICE) | Traditional Bastion Host |
|-----------|---------------------|--------------------------------------|--------------------------|
| **Inbound Port 22** | None (completely closed) | Private EC2 allows only EICE SG | Public inbound from allowlisted IPs |
| **Server Maintenance** | None (SSM Agent only) | None (AWS-managed, 1 free per VPC) | OS patching, HA, hardening owned by team |
| **Authentication** | IAM policies + MFA | IAM policies + 60-second ephemeral SSH key | SSH key pair (optional PAM MFA) |
| **Session Auditing** | Full I/O logged to CloudWatch/S3 | Connection events in CloudTrail | Manual `/var/log/secure` shipping |
| **Tunneling & File Transfer** | Port forwarding (including RDS), files via S3 | Native SSH, SCP, SFTP, RDP | Native SSH, SCP, SFTP, port forwarding |
| **Ongoing Cost** | NAT Gateway or 3 SSM VPC Endpoints | Free endpoint (standard data transfer) | EC2 + Public IPv4 (~$3.6/month) |

---

## 2. Recommended Alternatives: SSM Session Manager and EICE

### 2.1 Configuring SSM Session Manager

With SSM Session Manager, `amazon-ssm-agent` initiates an outbound HTTPS (443) connection to AWS SSM endpoints, allowing interactive shells and private RDS port forwarding with zero inbound Security Group rules.

1. Attach the managed policy `AmazonSSMManagedInstanceCore` to the EC2 Instance Profile.
2. Provide outbound connectivity from the private subnet via a NAT Gateway or the three SSM Interface VPC Endpoints (`ssm`, `ssmmessages`, `ec2messages`).
3. Install the AWS CLI and Session Manager Plugin locally, then connect:

```bash
aws ssm start-session --target <instance-id>
```

Forward a private RDS port directly to your workstation without a Bastion:

```bash
aws ssm start-session \
  --target <instance-id> \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters '{"host":["<rds-endpoint>"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```

- `--target`: any SSM-managed private EC2 instance that can reach the RDS endpoint.
- Connect your local SQL client to `localhost:15432` to reach PostgreSQL port `5432` over IAM-authenticated tunneling.

> <strong>Note (Private Bastion pattern)</strong>:
> If your VPC runs only serverless workloads (Lambda or Fargate) with zero EC2 instances and you need private RDS access, still avoid opening port 22 on a public Bastion.
> Instead, run a tiny private-subnet `t4g.nano` with no public IP purely as an SSM port-forwarding hop, or adopt AWS Client VPN.

### 2.2 Configuring EC2 Instance Connect Endpoint (EICE)

When custom images cannot run SSM Agent or workflows depend on native `scp`, `sftp`, or RDP, deploy an EICE inside a private subnet and allow inbound port 22 on private EC2 Security Groups exclusively from the EICE Security Group.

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

- `create-instance-connect-endpoint`: creates a managed VPC endpoint (reaches `create-complete` in 1–2 minutes).
- `ec2-instance-connect ssh`: verifies IAM permissions, pushes a 60-second ephemeral public key, and opens an SSH session through the endpoint.

---

## 3. Traditional Bastion Host Architecture and Security Groups

When a fixed jump host is required by compliance or partner firewall allowlists, keep administrative paths strictly isolated from user web traffic via Security Group chaining.

```mermaid
flowchart TB
    User["Web Client"] -->|HTTPS 443| ALB["Public Subnet ALB (sg-alb)"]
    Admin["Operator (Allowlisted IP)"] -->|SSH 22| Bastion["Public Subnet Bastion (sg-bastion)"]
    ALB -->|HTTP 8080 from sg-alb| App["Private Subnet EC2 (sg-private)"]
    Bastion -->|SSH 22 from sg-bastion| App
```

### 3.1 Security Group Chaining Rules

Reference **upstream Security Group IDs** instead of IP ranges so rules remain valid when instances scale or rotate IPs.

| Security Group | Inbound Port | Source | Notes |
|----------------|--------------|--------|-------|
| `sg-bastion` | TCP 22 | Corporate VPN / static IP (`/32`) | Never allow `0.0.0.0/0` |
| `sg-alb` | TCP 443, 80 | `0.0.0.0/0` | Redirect HTTP 80 to HTTPS 443 |
| `sg-private` | TCP 22 | `sg-bastion` | Accepts SSH only from Bastion |
| `sg-private` | TCP 8080 | `sg-alb` | Accepts app traffic only from ALB |

```bash
aws ec2 authorize-security-group-ingress \
  --group-id <private-sg-id> \
  --protocol tcp \
  --port 22 \
  --source-group <bastion-sg-id>
```

- `--source-group`: locks SSH access on private instances to traffic originating from the Bastion Security Group.

### 3.2 Launching a Hardened Bastion Instance

Because jump hosts consume minimal CPU, use Graviton-based **`t4g.nano`** or **`t4g.micro`** running Amazon Linux 2023. For automated recovery, wrap it in a 1-node Auto Scaling Group (`min=1, max=1`).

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

- `--metadata-options`: enforces IMDSv2 from launch.
- An encrypted 8 GB `gp3` root volume is sufficient, and the Bastion itself should carry no application IAM permissions.

---

## 4. Secure SSH Access with ProxyJump

Never copy your private `.pem` key onto the Bastion Host—if the Bastion is compromised, attackers gain immediate access to every private instance.

### 4.1 SSH ProxyJump (Standard Pattern)

Built into OpenSSH 7.3+, **`ProxyJump` (`-J`)** establishes an end-to-end encrypted SSH connection directly from your workstation through the Bastion without exposing an agent socket on the jump host (making it safer than `ForwardAgent` / `-A`).

```bash
ssh -J ec2-user@<bastion-public-ip> -i ~/.ssh/<key-file>.pem ec2-user@<private-ec2-ip>
```

Define clean aliases in `~/.ssh/config` and lock permissions to `600`:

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

- After `chmod 600 ~/.ssh/config`, connect via `ssh app-1` or `ssh 10.0.11.45`.
- File transfer reuses the same config automatically: `scp ./app.conf app-1:/tmp/` or `sftp app-1`.

### 4.2 Local Port Forwarding for Private Databases

Reach private RDS instances or internal admin consoles via `-L`:

```bash
ssh -N -L 15432:<rds-endpoint>:5432 bastion
```

- `-N`: opens only the forwarding tunnel without spawning a remote shell.
- Point your local client to `localhost:15432` to reach the private RDS port `5432`.

---

## 5. Bastion Hardening and Terraform Automation

### 5.1 Four Baseline Hardening Steps

1. **Harden `/etc/ssh/sshd_config`**: set `PermitRootLogin no`, `PasswordAuthentication no`, `MaxAuthTries 3`, `ClientAliveInterval 300`, `ClientAliveCountMax 2`, and `AllowUsers ec2-user`, then run `sudo systemctl restart sshd`.
2. **Install Fail2ban**: automatically ban IPs after repeated failed authentication attempts.
3. **Ship `/var/log/secure` to CloudWatch Logs**: centralize SSH authentication logs so local tampering cannot erase forensic trails.
4. **Restrict CIDRs and patch regularly**: limit inbound SSH to corporate VPN IPs and automate OS updates via Systems Manager Patch Manager or periodic instance replacement.

<details>
<summary>More detail: minimal Terraform configuration for Bastion Security Groups and instance</summary>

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

- Leave `allowed_ssh_cidrs` without a `0.0.0.0/0` default so callers must supply explicit corporate CIDRs.
- For Terraform state and module fundamentals, see [Terraform Basics Guide](/en/blog/terraform-basics-guide).

</details>

---

## 6. Troubleshooting Access Failures

| Symptom | Common Root Causes | First Diagnostic Step |
|---------|--------------------|-----------------------|
| **`Connection timed out`** | Current IP missing from `sg-bastion`, missing IGW route, NACL block | Compare `curl ifconfig.me` against `sg-bastion` and public route table |
| **`Permission denied (publickey)`** | Wrong key permissions, wrong OS username, mismatched key pair | Run `chmod 400 ~/.ssh/<key>.pem`; verify `ec2-user` (AL2023) vs. `ubuntu` |
| **Bastion works, Private EC2 fails** | `sg-private` missing inbound rule from `sg-bastion`, wrong private IP | Run `nc -zv <private-ip> 22` from the Bastion |
| **Instance missing in SSM** | Missing IAM role, no NAT or SSM VPC Endpoints, stopped SSM Agent | Check `aws ssm describe-instance-information` and the three SSM endpoints |

```bash
ssh -vvv -J bastion app-1
```

- `-vvv` prints step-by-step key negotiation and jump-hop details so you can immediately pinpoint which hop rejected the connection.

---

## Recap

Secure Private EC2 administration is about shrinking exposed surface area while keeping every session auditable:

- **Choose the access pattern (§1–§2)**: default to **SSM Session Manager**, or adopt **EC2 Instance Connect Endpoint** when native SSH/SCP is required without running a jump server.
- **Bastion baseline (§3–§4)**: when a Bastion is mandatory, pair `t4g.nano`, Security Group chaining (`sg-bastion` to `sg-private`), and `SSH ProxyJump`—never copy private keys onto the Bastion.
- **Hardening & diagnostics (§5–§6)**: enforce IMDSv2, tighten `sshd_config`, ship logs to CloudWatch, and isolate hop failures quickly with `ssh -vvv` and `nc -zv`.

---

## Appendix

### Related Guides and Official References

- [AWS EC2 Guide](/en/blog/aws-ec2-guide) — EC2 generations, EBS, IMDSv2, SSM, and monitoring
- [AWS Private EC2 Deployment Guide Part 1](/en/blog/aws-private-ec2-guide-1) — private subnet layout, NAT Gateway, and VPC Endpoints
- [AWS VPC & Edge Routing Guide Part 0](/en/blog/aws-vpc-edge-routing-guide-0) — VPC routing and ALB edge traffic
- [Terraform Basics Guide](/en/blog/terraform-basics-guide) — IaC patterns and state management
- [AWS Systems Manager Session Manager Documentation](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html)
- [Amazon EC2 Instance Connect Endpoint Documentation](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connect-using-eice.html)
- [OpenSSH ProxyJump Manual](https://man.openbsd.org/ssh_config#ProxyJump)
