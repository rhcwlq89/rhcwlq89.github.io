---
title: "AWS EC2 Guide"
description: "Production engineering guide to AWS EC2: architecture, 2026 instance generations, EBS storage and backups, networking, Auto Scaling, IMDSv2 and SSM security, cost optimization, and troubleshooting."
pubDate: "2026-02-02T10:00:00+09:00"
updatedDate: "2026-12-17T04:10:00+09:00"
lang: en
tags: ["AWS", "EC2", "EBS", "Auto Scaling", "Cloud", "Infrastructure", "DevOps"]
heroImage: "../../../assets/AWS_EC2_GUIDE/AwsEc2Guide.png"
---

## Introduction

AWS EC2 (Elastic Compute Cloud) is the foundation of compute on AWS.
Even when teams adopt container platforms such as EKS or ECS, worker nodes, stateful workloads, and batch runners still depend on EC2 underneath.

In production, the difference between predictable operations and recurring incidents comes down to a handful of decisions: choosing the right instance generation and processor, automating storage and backups, eliminating public IPv4 exposure and SSH port 22, and pairing Auto Scaling with right-sized purchasing options.

This guide covers EC2 fundamentals through production operations using 2026 standards.
For deep dives on private subnet design and VPC routing, continue with [AWS Private EC2 Deployment Guide Part 1](/en/blog/aws-private-ec2-guide-1) and [AWS VPC & Edge Routing Guide Part 0](/en/blog/aws-vpc-edge-routing-guide-0).

---

## TL;DR

- <strong>Default to latest-generation Graviton4 instances</strong> — for ARM64-compatible workloads, `m8g`, `c8g`, and `r8g` deliver 20–40% better price-performance than comparable x86 types.
- <strong>Standardize on `gp3` volumes with region-level default encryption</strong> — `gp3` costs roughly 20% less per GB than `gp2` while decoupling IOPS and throughput from volume size.
- <strong>Replace SSH port 22 with AWS Systems Manager (SSM) Session Manager</strong> — remove public IPv4 charges, static SSH keys, and bastion exposure in one move.
- <strong>Enforce token-based Instance Metadata Service v2 (IMDSv2)</strong> — block SSRF credential theft structurally across every Launch Template and running instance.
- <strong>Right-size first, then layer Compute Savings Plans and Spot instances</strong> — pair Launch Templates with Multi-AZ Auto Scaling Groups for automatic recovery.

---

## 1. EC2 Architecture and Global Infrastructure

### 1.1 EC2 Components and Lifecycle

Every EC2 instance combines compute capacity (vCPU and memory) with an OS image (AMI), network interface (ENI), Security Group, block storage (EBS), and IAM Instance Profile.

![EC2_Instance.png](../../../assets/AWS_EC2_GUIDE/EC2_Instance.png)

An instance moves through six states from launch to deletion. Knowing when billing stops prevents silent cost leaks.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> running
    running --> stopping
    stopping --> stopped
    stopped --> pending
    running --> shutting_down
    stopped --> shutting_down
    shutting_down --> terminated
    terminated --> [*]
```

| State | Meaning | Compute Billing | EBS & Elastic IP Billing |
|-------|---------|-----------------|--------------------------|
| `pending` | Launching instance | None | Starts |
| `running` | Active and running | Billed | Billed |
| `stopping` | Shutting down | None | Billed |
| `stopped` | Stopped (EBS preserved) | None | EBS and allocated Elastic IPs still billed |
| `shutting-down` | Terminating permanently | None | Releasing |
| `terminated` | Permanently deleted | None | Depends on `DeleteOnTermination` |

> <strong>Caution</strong>:
> Stopping an instance pauses compute charges, but attached EBS volumes and allocated Elastic IPs continue incurring charges.
> Data on Instance Store volumes and auto-assigned public IPv4 addresses are lost when an instance stops.

### 1.2 Regions and Availability Zones (AZ)

AWS organizes global infrastructure into geographically separate **Regions**, each composed of isolated **Availability Zones (AZs)** with independent power, cooling, and networking.
The Seoul Region (`ap-northeast-2`), for example, operates four AZs.

![AWS_Global_Infrastructure.png](../../../assets/AWS_EC2_GUIDE/AWS_Global_Infrastructure.png)

Select a Region using four criteria:

- **Latency**: place workloads close to primary users (for example, `ap-northeast-2` for Korea).
- **Compliance and data residency**: satisfy legal requirements for keeping personal or financial data in-country.
- **Service and hardware availability**: newest GPU accelerators and preview features often launch in `us-east-1` first.
- **Regional pricing**: identical instance types typically cost 10–20% more in Seoul than in `us-east-1`.

Run production workloads across at least two AZs so Load Balancers and Auto Scaling Groups automatically shift traffic if a single AZ degrades.

![Region.png](../../../assets/AWS_EC2_GUIDE/Region.png)

Logical AZ names (`ap-northeast-2a`) map to different physical facilities across AWS accounts.
When aligning physical AZs across accounts, always verify the **AZ ID** (`apne2-az1`).

```bash
aws ec2 describe-availability-zones \
  --region ap-northeast-2 \
  --query "AvailabilityZones[].{Name:ZoneName,Id:ZoneId,State:State}" \
  --output table
```

- `--region`: target Region code.
- The returned `ZoneId` values (`apne2-az1` through `apne2-az4`) identify the exact same physical AZ across all AWS accounts.

> <strong>Note</strong>:
> Cross-AZ traffic within the same Region incurs roughly $0.02/GB total (inbound + outbound).
> High-volume distributed caches and Kafka brokers benefit from AZ-aware routing.

### 1.3 AMI Selection and Operating System Baseline

An AMI (Amazon Machine Image) bundles a root volume snapshot, launch permissions, and block device mappings.
For new workloads, standardize on **Amazon Linux 2023 (AL2023)** or **Ubuntu 24.04 LTS**.

| Criterion | Amazon Linux 2023 | Ubuntu 24.04 LTS |
|-----------|-------------------|------------------|
| Package manager | `dnf` (versioned deterministic repos) | `apt` |
| Built-in AWS tooling | Tight SSM Agent, AWS CLI, CloudWatch integration | SSM Agent preinstalled, broad community packages |
| Lifecycle & security | Deterministic upgrades, 5-year support | 5-year standard security support (10 years with ESM) |
| Best fit | AWS-native API/batch hosts, container worker nodes | Broad open-source and ML library ecosystems |

Amazon Linux 2 reaches end of life in June 2026; avoid it for all new deployments.
When Auto Scaling requires fast scale-out, bake packages ahead of time into a **Golden AMI** with **Packer** or **EC2 Image Builder** instead of running heavy `User Data` scripts on every boot.

```bash
aws ec2 create-image \
  --instance-id <instance-id> \
  --name "app-golden-al2023-20260202" \
  --description "Production Golden AMI" \
  --no-reboot
```

- `--instance-id`: source instance ID.
- `--no-reboot`: creates the image without restarting the instance; omit it when strict filesystem consistency matters.

---

## 2. Instance Type Selection and 2026 Generations

### 2.1 Naming Convention and Attributes

Every EC2 instance type name encodes four pieces of information: family, generation, processor/feature attributes, and size.

```mermaid
flowchart LR
    F["m (Family: General Purpose)"] --> G["8 (Generation: Latest)"]
    G --> A["g (Attribute: Graviton ARM64)"]
    A --> S[".xlarge (Size: 4 vCPU, 16 GiB)"]
```

**Processor attributes**

| Suffix | Processor | Characteristics |
|--------|-----------|-----------------|
| `g` | AWS Graviton (ARM64) | Graviton4 (`m8g`, `c8g`, `r8g`) leads on price-performance and energy efficiency |
| `i` | Intel Xeon | Standard x86 baseline with AVX-512 and AMX acceleration (`m7i`, `m8i`) |
| `a` | AMD EPYC | x86 compatibility at roughly 10% lower cost than comparable Intel (`m7a`, `c7a`) |

**Feature attributes**

| Suffix | Capability | Production Use |
|--------|-----------|----------------|
| `d` | Local NVMe Instance Store | Scratch space, high-speed caches, distributed storage nodes |
| `n` | Enhanced network bandwidth | NAT gateways, proxies, high-throughput data pipelines |
| `b` | Optimized EBS bandwidth | Storage-intensive databases and analytics |
| `e` | Extra memory or storage | Large in-memory databases (`r6ie`, `i7ie`) |
| `-flex` | Flexible compute (`m7i-flex`, `c7i-flex`) | ~5% cheaper for workloads that do not sustain 100% CPU continuously |

Attributes combine: `c7gn.4xlarge` means compute-optimized (`c`), 7th generation (`7`), Graviton3E (`g`), up to 200 Gbps enhanced networking (`n`), and 16 vCPUs (`4xlarge`).

### 2.2 Workload Families and 2026 Recommended Generations

Newer generations deliver 15–30% more compute and network capacity at similar or lower hourly rates.
Skip legacy families (`m5`, `c5`, `t2`) and start from 7th–8th generation options.

| Family | vCPU:Memory Ratio | 2026 Recommended Types | Primary Workloads |
|--------|-------------------|------------------------|-------------------|
| **M (General)** | 1 : 4 | `m8g`, `m7i-flex`, `m7i`, `m7a` | Web/API servers, microservices, small-to-medium DBs |
| **C (Compute)** | 1 : 2 | `c8g`, `c7i-flex`, `c7i`, `c7a` | CPU-bound APIs, media encoding, game servers, batch |
| **R / X (Memory)** | 1 : 8+ | `r8g`, `r7i`, `r7a`, `x2gd` | Redis/Valkey caches, in-memory analytics, large RDBMS |
| **T (Burstable)** | Variable | `t4g`, `t3`, `t3a` | Dev/staging, low-traffic internal tools, light workers |
| **I (Storage)** | Local NVMe | `i4i`, `i4g`, `i7ie` | Self-managed NoSQL, OpenSearch, Kafka brokers |
| **G / P / Inf / Trn** | Accelerators | `g6`, `p5`, `inf2`, `trn2` | AI inference (`g6`, `inf2`), LLM training (`p5`, `trn2`) |

T-series instances (`t4g`, `t3`) accumulate CPU credits while idle and spend them during traffic bursts.

![EC2_T.png](../../../assets/AWS_EC2_GUIDE/EC2_T.png)

> <strong>Caution</strong>:
> `t4g` and `t3` default to **Unlimited mode**.
> If CPU usage stays above baseline (for example, 20% on `t4g.medium`), depleted credits trigger surplus charges ($0.04–$0.05 per vCPU-hour) that exceed `m8g` or `c8g` costs.
> Avoid T-series instances for production services running continuously above 30% CPU.

```mermaid
flowchart TD
    Start["Analyze Workload Profile"] --> GPU{"Needs GPU or AI accelerator?"}
    GPU -- Yes --> GPType["Inference: g6, inf2 / Training: p5, trn2"]
    GPU -- No --> Burst{"Dev/staging or spiky low traffic?"}
    Burst -- Yes --> TType["t4g (ARM64) or t3 (x86)"]
    Burst -- No --> Bottleneck{"Primary bottleneck?"}
    Bottleneck -- CPU compute --> CType["c8g, c7i-flex, c7a"]
    Bottleneck -- Memory --> RType["r8g, r7i, r7a"]
    Bottleneck -- Local NVMe IOPS --> IType["i4g, i4i, i7ie"]
    Bottleneck -- Balanced API --> MType["m8g, m7i-flex, m7a"]
```

### 2.3 Evaluating Graviton4 (ARM64) Migration

Most JVM (Java/Kotlin), Node.js, Python, and Go services run on Graviton4 (`m8g`, `c8g`, `r8g`) without application code changes.
Before switching, verify container image architectures and native binaries.

```bash
docker manifest inspect <image-name>:<tag> | grep -E "architecture|os"
```

- If the manifest lists `"architecture": "arm64"`, the image runs directly on Graviton.
- Publish multi-architecture images via `docker buildx build --platform linux/amd64,linux/arm64`.
- OpenJDK 17, 21, and 25 fully support ARM64; check only that JNI dependencies (such as `netty-tcnative` or image codecs) ship `linux-aarch_64` artifacts.

---

## 3. EBS Storage and Backup Strategy

### 3.1 EBS vs. Instance Store and Volume Selection

EC2 provides two block storage tiers: persistent network-attached **EBS** volumes and physically attached ephemeral NVMe **Instance Store** volumes.

| Dimension | EBS (Elastic Block Store) | Instance Store |
|-----------|---------------------------|----------------|
| Persistence | Survives instance stop and replacement | Lost on stop, termination, or host failure |
| Latency | Sub-millisecond to few ms over network | Direct physical NVMe, lowest latency and highest IOPS |
| Snapshots & resize | Online resize and S3 snapshots | Not supported |
| Billing | Separate GB, IOPS, and throughput charges | Included in `d`-suffix instance price |

Use **`gp3`** as the default for every root and general data volume.
Legacy `gp2` ties performance to size (3 IOPS/GB), forcing teams to over-provision gigabytes just to get IOPS.

| Volume Type | Baseline | Max IOPS | Max Throughput | Approx. Price (Seoul) | Recommended Use |
|-------------|----------|----------|----------------|-----------------------|-----------------|
| **`gp3`** | 3,000 IOPS, 125 MB/s | 16,000 | 1,000 MB/s | ~$0.0912/GB-mo | Universal default (OS, web apps, most DBs) |
| `gp2` | 3 IOPS/GB (min 100) | 16,000 | 250 MB/s | ~$0.114/GB-mo | Legacy (migrate to `gp3`) |
| **`io2` Block Express** | Provisioned | 256,000 | 4,000 MB/s | ~$0.138/GB-mo + IOPS | High-throughput OLTP DBs needing 99.999% durability |
| `st1` | Throughput HDD | 500 | 500 MB/s | ~$0.051/GB-mo | Sequential Kafka logs, big data streams |
| `sc1` | Cold HDD | 250 | 250 MB/s | ~$0.018/GB-mo | Infrequently accessed archives |

Migrating `gp2` to `gp3` happens online with zero downtime, cuts storage cost by ~20%, and raises a 100 GB volume from 300 baseline IOPS to 3,000 IOPS.

### 3.2 Online Resize, Encryption, and Mount Operations

Increase EBS capacity, IOPS, or throughput online without stopping the instance, then grow the OS partition and filesystem.

```bash
aws ec2 modify-volume \
  --volume-id <volume-id> \
  --volume-type gp3 \
  --size 200 \
  --iops 6000 \
  --throughput 250
```

- `--volume-id`: target EBS volume ID (`vol-...`).
- Once volume state reaches `optimizing` or `completed`, expand the partition and filesystem inside the host.

```bash
sudo growpart /dev/nvme0n1 1
sudo xfs_growfs -d /
```

- Use `xfs_growfs` on Amazon Linux 2023 (XFS) and `sudo resize2fs /dev/nvme0n1p1` on Ubuntu (ext4).
- AWS enforces a 6-hour cooldown between consecutive modifications on the same volume.

Enable **EBS encryption by default** once per Region. Nitro hardware offloads encryption with negligible CPU overhead.

```bash
aws ec2 enable-ebs-encryption-by-default --region ap-northeast-2
```

- Every newly created volume and snapshot in the Region is automatically KMS-encrypted.
- While `io2` supports **Multi-Attach**, standard `ext4` and `xfs` filesystems corrupt under concurrent writes; use a cluster-aware filesystem (such as GFS2) or **Amazon EFS** for shared POSIX storage.

### 3.3 Snapshots, Recycle Bin, DLM, and AWS Backup

EBS snapshots are stored incrementally in Amazon S3. Only changed blocks since the previous snapshot are stored, and deleting an older snapshot automatically preserves blocks still needed by newer ones.

Automate backup retention and deletion protection using managed services rather than ad-hoc scripts.

| Service | Strength | Recommended Scope |
|---------|----------|-------------------|
| **Amazon DLM (Data Lifecycle Manager)** | Simple setup, no extra service fee | Single-account EC2 volume and AMI schedules |
| **AWS Backup** | Unified EC2/RDS/DynamoDB/EFS policies, Vault Lock (WORM) | Multi-account, compliance, and ransomware-resilient production |
| **EBS Recycle Bin** | Recovers accidentally deleted snapshots and AMIs within retention window | Mandatory in every production account |
| **EBS Snapshots Archive** | Up to 75% cheaper long-term storage (24–72 hour restore) | Annual compliance and audit archives |

<details>
<summary>More detail: snapshot creation and cross-Region DR copy CLI examples</summary>

```bash
aws ec2 create-snapshot \
  --volume-id <volume-id> \
  --description "pre-migration-backup" \
  --tag-specifications "ResourceType=snapshot,Tags=[{Key=Env,Value=prod}]"
```

```bash
aws ec2 copy-snapshot \
  --source-region ap-northeast-2 \
  --source-snapshot-id <snapshot-id> \
  --destination-region ap-northeast-1 \
  --encrypted \
  --description "DR copy in Tokyo"
```

- `copy-snapshot` replicates an encrypted backup to a secondary Region (such as Tokyo `ap-northeast-1`) for disaster recovery.
- Volumes restored from snapshots lazy-load blocks from S3 on first read; enable **Fast Snapshot Restore (FSR)** or pre-warm with `fio` when immediate peak IOPS is critical.

</details>

---

## 4. Networking, Access, and Placement Groups

### 4.1 VPC, Subnets, and Security Groups

Place production EC2 instances in **private subnets** behind an **Application Load Balancer (ALB)** or **Network Load Balancer (NLB)** in public subnets.

| Component | Behavior | Production Practice |
|-----------|----------|---------------------|
| **Security Group** | Instance (ENI) level, stateful (allow rules only) | Reference the ALB Security Group ID as source instead of `0.0.0.0/0` |
| **Network ACL** | Subnet level, stateless (explicit inbound and outbound rules) | Keep default allow; reserve for emergency IP blocks |
| **Public IPv4 / Elastic IP** | $0.005/hour per public IPv4 since February 2024 | Avoid direct public IPs on EC2; combine ALB + SSM |

> <strong>Note</strong>:
> Every public IPv4 address costs roughly $3.6/month ($0.005/hour), whether an Elastic IP is attached or idle.
> Release unused Elastic IPs immediately with `aws ec2 release-address`.

For full network designs, NAT vs. VPC Endpoint cost trade-offs, and bastion replacement patterns, read:

- Private EC2 and outbound paths: [AWS Private EC2 Deployment Guide Part 1](/en/blog/aws-private-ec2-guide-1)
- VPC routing and edge traffic flows: [AWS VPC & Edge Routing Guide Part 0](/en/blog/aws-vpc-edge-routing-guide-0)
- Bastion Host vs. SSM Session Manager: [AWS Bastion Host Guide](/en/blog/aws-bastion-host-guide)

### 4.2 ENI, ENA, and Nitro Networking

An **ENI (Elastic Network Interface)** is a virtual NIC carrying private IPs, Security Groups, and a MAC address. Attaching a secondary ENI to a standby instance allows fast private-IP failover.

**ENA (Elastic Network Adapter)** is the Nitro-era network driver scaling up to 100–200 Gbps.
For latency-sensitive distributed databases and internal RPCs, enable **ENA Express** (backed by AWS Scalable Reliable Datagram) to cut p99 tail latency.

### 4.3 Choosing a Placement Group

Placement Groups control how EC2 places instances across physical racks and hosts.

```mermaid
flowchart LR
    subgraph Cluster["Cluster (Single AZ, Ultra-low Latency)"]
        C1["EC2-1"] <--> C2["EC2-2"]
    end
    subgraph Spread["Spread (Distinct Racks, Max 7 per AZ)"]
        S1["Rack A: EC2-1"]
        S2["Rack B: EC2-2"]
    end
    subgraph Partition["Partition (Isolated Rack Groups, Large Scale)"]
        P1["Partition 1: Node Group"]
        P2["Partition 2: Node Group"]
    end
```

| Strategy | Physical Layout | Advantage | Limit & Best Fit |
|----------|-----------------|-----------|------------------|
| **Cluster** | Packed tightly inside one AZ | 10 Gbps+ low-latency networking | Correlated rack failure — HPC, distributed ML training |
| **Spread** | Each instance on distinct hardware rack | Minimizes simultaneous failure | Max 7 instances per AZ — small critical HA nodes |
| **Partition** | Up to 7 isolated rack partitions | Bounded blast radius at large scale | Partition-aware apps — Kafka, Cassandra, HBase |

---

## 5. Auto Scaling and Launch Templates

### 5.1 Launch Templates and Auto Scaling Groups

Auto Scaling Groups (ASGs) adjust fleet size automatically for traffic shifts and instance failures.
Launch Configurations are deprecated for new creation; always standardize on versioned **Launch Templates** encoding AMI ID, instance type, Security Groups, IAM Instance Profile, IMDSv2 enforcement, and encrypted `gp3` volumes.

Four essential ASG settings for production:

- **Multi-AZ subnets**: spread instances across at least 2–3 private subnets.
- **`ELB` health checks**: default `EC2` checks detect only hypervisor failures; enable `ELB` checks so unhealthy application processes are replaced automatically.
- **Mixed Instances Policy**: cover baseline load with On-Demand and diversify excess capacity across multiple Spot families (`m8g.large`, `m7g.large`, `m7i.large`) to lower interruption risk.
- **Instance Refresh**: automate zero-downtime rolling replacements when rolling out Golden AMIs or OS patches.

### 5.2 Scaling Policies and Warm Pools

| Policy | How It Works | Recommended Use |
|--------|--------------|-----------------|
| **Target Tracking** | Holds a target metric (such as 50% CPU or ALB requests per target) | Default for most web and API tiers |
| **Step Scaling** | Scales by tiered amounts across CloudWatch alarm thresholds | Fine-grained response to sharp spikes |
| **Scheduled Scaling** | Adjusts min/desired capacity on fixed schedules | Predictable business-hour or campaign peaks |
| **Predictive Scaling** | Forecasts traffic from 14 days of history using ML | Clear daily or weekly recurring cycles |

For slow-starting runtimes such as JVM/Spring Boot services that need 1–2 minutes to warm up, configure a **Warm Pool** of pre-initialized instances waiting in `Stopped` or `Hibernated` state.

```bash
aws autoscaling put-warm-pool \
  --auto-scaling-group-name <asg-name> \
  --pool-state Stopped \
  --min-size 2 \
  --max-group-prepared-capacity 10
```

- `--pool-state Stopped`: incurs only EBS storage costs while waiting, cutting scale-out latency to tens of seconds.
- `--min-size 2`: keeps two initialized instances ready at all times.

---

## 6. Security and Cost Optimization

### 6.1 Five Non-Negotiable EC2 Security Controls

1. **Least-privilege IAM Instance Profiles**: never store long-lived `AWS_ACCESS_KEY_ID` secrets on disk or in environment variables. Attach an Instance Profile scoped to specific S3 bucket or Secrets Manager ARNs. For federation and temporary credential architecture, see [AWS Credential & Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive).
2. **Enforce IMDSv2**: unauthenticated IMDSv1 `GET` requests expose credentials to SSRF bugs. Set `HttpTokens=required` in every Launch Template and keep `HttpPutResponseHopLimit=1` unless containers require host IMDS access.
3. **Close SSH port 22 and use SSM Session Manager**: grant interactive access through IAM policies with full CloudTrail and CloudWatch session logging, eliminating SSH keys and public IPs.
4. **Encrypt EBS by default and externalize secrets**: enable Region-wide default EBS encryption and fetch runtime credentials from Secrets Manager or SSM Parameter Store (`SecureString`) rather than plaintext User Data.
5. **Restrict Security Groups and enable VPC Flow Logs**: accept inbound traffic only from the Load Balancer Security Group and log VPC flows to detect anomalous egress.

```bash
aws ec2 modify-instance-metadata-options \
  --instance-id <instance-id> \
  --http-tokens required \
  --http-put-response-hop-limit 1 \
  --http-endpoint enabled
```

- `--http-tokens required`: rejects IMDSv1 requests lacking a session token from `PUT`.
- For EKS or ECS workloads, prefer EKS Pod Identity or IAM Roles for Tasks instead of raising the hop limit to `2`.

Start an audited shell session without SSH keys or open inbound ports:

```bash
aws ssm start-session --target <instance-id>
```

- The instance needs an IAM role with `AmazonSSMManagedInstanceCore` plus outbound reachability via NAT Gateway or the three SSM VPC Endpoints (`ssm`, `ssmmessages`, `ec2messages`).

### 6.2 Purchase Options and Right Sizing

Follow three steps in order so you never lock commitments onto oversized x86 fleets:

1. **Right-size first**: trim over-provisioned vCPU and memory before committing.
2. **Migrate to Graviton**: move ARM64-compatible services to latest-generation Graviton4 instances.
3. **Layer Savings Plans and Spot**: cover steady baseline spend with Compute Savings Plans and burst with Spot.

| Purchase Option | Max Discount | Commitment & Constraint | Best Fit |
|-----------------|--------------|-------------------------|----------|
| **On-Demand** | 0% | No commitment, per-second billing | Short-lived tests, unpredictable new launches |
| **Compute Savings Plans** | Up to 66% | 1- or 3-year $/hr commitment (flexible across families, Regions, Fargate, Lambda) | Default commitment for production fleets |
| **EC2 Instance Savings Plans** | Up to 72% | Fixed Region and instance family (flexible across size, OS, tenancy) | Stable long-term single-family fleets |
| **Spot Instances** | Up to 90% | Reclaimable with 2-minute notice | Stateless batch jobs, CI runners, ASG burst capacity |

Handle Spot interruptions gracefully by polling the IMDSv2 interruption endpoint or subscribing to the EventBridge `EC2 Spot Instance Interruption Warning` event.

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

- Returns HTTP 404 during normal operation and a JSON payload with `action` (`terminate` or `stop`) and timestamp two minutes before reclamation.
- Enable **AWS Compute Optimizer** (free) to surface 14-day right-sizing and Graviton migration recommendations automatically.

---

## 7. Monitoring and Troubleshooting

### 7.1 CloudWatch Basic Metrics vs. CloudWatch Agent

Free basic CloudWatch metrics (5-minute resolution) capture only hypervisor-visible signals.
Because the hypervisor cannot inspect guest OS memory or filesystem usage, install the **CloudWatch Agent** on every production host.

| Source | Key Metrics | Baseline Alarm Thresholds |
|--------|-------------|---------------------------|
| **CloudWatch Basic** | `CPUUtilization`, `NetworkIn/Out`, `StatusCheckFailed`, `CPUCreditBalance` (T-series) | CPU ≥ 80% for 10 min, `StatusCheckFailed_System >= 1` |
| **CloudWatch Agent** | `mem_used_percent`, `disk_used_percent`, `swap_used_percent` | Memory ≥ 85%, root/data disk ≥ 80% |

Attach a CloudWatch EC2 Auto-Recovery action to `StatusCheckFailed_System` for standalone instances so AWS migrates them automatically off degraded hardware.
Skip Auto-Recovery on ASG-managed instances—let the ASG replace unhealthy nodes cleanly.

```bash
sudo dnf install -y amazon-cloudwatch-agent
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s -c ssm:<ssm-parameter-name>
```

- `-c ssm:<ssm-parameter-name>`: pulls a shared agent configuration JSON from SSM Parameter Store across your entire fleet.

### 7.2 Production Troubleshooting Cheat Sheet

| Symptom | First Check | Common Root Causes |
|---------|-------------|--------------------|
| **Cannot connect (SSM / SSH)** | Instance status checks, IAM role & VPC Endpoints, Security Group | SSM Agent stopped, missing NAT/endpoint route, blocked SG rule |
| **Disk full** | `df -h`, `df -i` (inodes), log directory size | Unrotated logs, deleted files still held open (`lsof +L1`) |
| **CPU pegged at 100%** | `top -H`, `CPUCreditBalance` (T-series) | Tight loops, JVM Full GC thrashing, exhausted T-series credits |
| **Process killed / OOM** | `free -h`, `dmesg -T \| grep -i oom` | Oversized JVM heap or container memory exceeding host RAM |
| **Network timeouts** | `ss -tulpn`, VPC Flow Logs, Security Group egress | Blocked SG rule, missing NACL ephemeral ports (1024–65535), DNS latency |

<details>
<summary>More detail: copy-pasteable diagnostic commands</summary>

<strong>Instance status and console output (local AWS CLI)</strong>

```bash
aws ec2 describe-instance-status --instance-ids <instance-id>
aws ec2 get-console-output --instance-id <instance-id> --latest
```

<strong>Disk, deleted open files, and journal logs (inside host)</strong>

```bash
df -h
df -i
sudo lsof +L1
sudo journalctl --vacuum-time=7d
```

<strong>CPU, memory, OOM Killer, and listening sockets (inside host)</strong>

```bash
ps aux --sort=-%cpu | head -n 10
ps aux --sort=-%mem | head -n 10
sudo dmesg -T | grep -i -E "oom|killed process"
ss -tulpn
```

- `lsof +L1` identifies files unlinked from disk that still consume space because a running process holds an open file descriptor.
- `aws ec2 get-console-output` is the fastest way to diagnose kernel panics or broken `/etc/fstab` mounts when both SSH and SSM fail.

</details>

---

## Recap

Reliable, cost-efficient EC2 operations rest on six consistent defaults:

- **Architecture (§1)**: spread production across at least two AZs and standardize on Golden AMIs built from Amazon Linux 2023 or Ubuntu 24.04 LTS.
- **Instance selection (§2)**: evaluate Graviton4 (`m8g`, `c8g`, `r8g`) first for ARM64-compatible services, and avoid T-series instances for sustained production CPU load.
- **Storage & backup (§3)**: default to `gp3` with Region-wide EBS encryption, plus Recycle Bin and AWS Backup or DLM for automated recovery.
- **Networking & scaling (§4–§5)**: keep instances in private subnets behind an ALB, managed by versioned Launch Templates and Multi-AZ Auto Scaling Groups with `ELB` health checks.
- **Security & cost (§6)**: enforce IMDSv2, SSM Session Manager, and least-privilege IAM roles; right-size first, then apply Compute Savings Plans and diversified Spot capacity.
- **Observability (§7)**: collect memory and disk metrics via CloudWatch Agent and keep console-log, `dmesg`, and `lsof` checks in your incident runbook.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **AMI (Amazon Machine Image)** | Template containing OS root volume snapshot, launch permissions, and block device mappings |
| **AZ ID** | Physical Availability Zone identifier (`apne2-az1`) consistent across all AWS accounts, unlike logical AZ names |
| **EBS (Elastic Block Store)** | Persistent network-attached block storage that survives instance stops |
| **ENA (Elastic Network Adapter)** | Nitro-era network interface supporting up to 100–200 Gbps bandwidth |
| **IMDSv2** | Session-token-authenticated Instance Metadata Service protecting against SSRF credential theft |
| **Nitro System** | AWS hardware-offloaded virtualization platform delivering near-bare-metal compute, storage, and network performance |
| **SSM Session Manager** | Managed shell access over IAM and HTTPS without open SSH ports, public IPs, or static keys |

### Related Guides and Official References

- [AWS Private EC2 Deployment Guide Part 1](/en/blog/aws-private-ec2-guide-1) — private subnet placement and outbound networking
- [AWS VPC & Edge Routing Guide Part 0](/en/blog/aws-vpc-edge-routing-guide-0) — VPC routing and edge traffic architecture
- [AWS Bastion Host Guide](/en/blog/aws-bastion-host-guide) — comparing traditional bastions with SSM Session Manager
- [AWS CLI Resource Management Guide](/en/blog/aws-cli-resource-guide) — querying and automating EC2, EBS, and VPC resources
- [AWS Database Selection Guide](/en/blog/aws-database-selection-guide) — choosing between self-hosted EC2 databases and RDS, Aurora, or DynamoDB
- [AWS EC2 Documentation](https://docs.aws.amazon.com/ec2/)
- [AWS EC2 Instance Types](https://aws.amazon.com/ec2/instance-types/)
- [Amazon EBS Volume Types](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volume-types.html)
- [AWS Compute Optimizer Documentation](https://docs.aws.amazon.com/compute-optimizer/)
