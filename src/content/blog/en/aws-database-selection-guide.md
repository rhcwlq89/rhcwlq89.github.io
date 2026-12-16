---
title: "AWS Database Selection Guide: EC2+Docker vs. RDS vs. Aurora"
description: "Compare self-hosted EC2 Docker databases, Amazon RDS, and Amazon Aurora (Provisioned, Read Replicas, and Serverless v2 with 0 ACU auto-pause) across cost, performance, availability, and operational overhead."
pubDate: "2026-02-03T15:30:00+09:00"
updatedDate: "2026-12-17T04:40:00+09:00"
lang: en
tags: ["AWS", "RDS", "Aurora", "EC2", "Docker", "Database", "MySQL", "PostgreSQL", "Infrastructure"]
heroImage: "../../../assets/AwsDatabaseSelectionGuide.png"
---

## Introduction

Running MySQL or PostgreSQL on AWS usually narrows down to five architectures: self-hosting in Docker on EC2, managed **Amazon RDS**, or cloud-native **Amazon Aurora** in Provisioned, Read Replica, or Serverless v2 configurations.

Picking poorly cuts both ways: trying to save $50/month on EC2 often trades away sleep to manual backups and failovers, while overbuilding with a multi-node Aurora cluster on day one burns steady baseline budget.

This guide compares all five options using 2026 standards—Graviton4 instances, `gp3` storage, Aurora Serverless v2 scaling down to 0 ACU, I/O-Optimized billing, and RDS Proxy—so you can match database architecture to team size and workload shape.
For application-level connection pooling and read/write splitting, see [Spring Boot Practical Guide Part 5](/en/blog/springboot-practical-guide-5) and [Part 9](/en/blog/springboot-practical-guide-9).

---

## TL;DR

- <strong>Default to Amazon RDS Multi-AZ (`db.m8g`/`db.t4g` + `gp3`) for small-to-medium production</strong> — automated backups, point-in-time recovery, minor patching, and automatic failover at predictable cost.
- <strong>Move to Amazon Aurora when reads exceed 80% or you need sub-30-second failover</strong> — shared 6-way storage across 3 AZs keeps Read Replica lag in milliseconds.
- <strong>Choose Aurora Serverless v2 for spiky or idle-heavy workloads</strong> — scales per second from 0 ACU (auto-pause) up to 256 ACU.
- <strong>Switch Aurora to `I/O-Optimized` once I/O exceeds 25% of total cluster spend</strong> — slightly higher storage and compute rates eliminate per-request I/O charges entirely.
- <strong>Keep EC2 + Docker databases for dev, testing, and learning</strong> — once production data matters, operational labor and outage risk outweigh raw EC2 savings.

---

## 1. Architecture and Cost Overview

### 1.1 Comparing the Three Foundations

| Criterion | EC2 + Docker DB | Amazon RDS | Amazon Aurora |
|-----------|-----------------|------------|---------------|
| **Operations** | Self-managed | AWS-managed | AWS-managed (cloud-native) |
| **High Availability** | DIY replication & failover | Multi-AZ (60–120s failover) | Built-in 6-way across 3 AZs (<30s failover) |
| **Storage Billing** | EBS (`gp3`, provisioned GB) | EBS (`gp3`/`io2`, provisioned GB) | Distributed shared storage (10 GB–128 TB, pay-for-used) |
| **Read Scaling** | Manual replicas | Async Read Replicas (up to 15) | Shared-storage Read Replicas (up to 15, ms lag) |
| **Backup & Recovery** | Custom cron + S3 scripts | Automated snapshots + PITR | Automated snapshots + PITR + Fast Clone + Backtrack |
| **Best Fit** | Dev, test, learning | Default for small-to-medium prod | Large-scale, high-throughput, or variable prod |

### 1.2 Aurora Storage and the 25% I/O-Optimized Rule

With EC2 or RDS, provisioning 100 GB of EBS bills for 100 GB even when you store 30 GB. Aurora bills strictly for actual bytes stored and auto-grows in 10 GB increments up to 128 TB.

Aurora Standard charges separately per million I/O requests. For I/O-heavy workloads, **Aurora I/O-Optimized** removes per-request I/O billing completely:

| Aurora Storage Tier | Pricing Model | When to Choose |
|---------------------|---------------|----------------|
| **Aurora Standard** | Storage (GB) + compute + per-million I/O charges | I/O spend is under 25% of total Aurora bill |
| **Aurora I/O-Optimized** | Slightly higher storage & compute rates, $0 I/O charges | I/O spend is 25% or more of total Aurora bill |

> <strong>Note</strong>:
> Check `StorageIOUsage` under `RDS` in AWS Cost Explorer—if it crosses 25% of your Aurora cluster cost, switching to I/O-Optimized pays off immediately.

---

## 2. Deep Dive into Each Option

### 2.1 Option 1: EC2 + Docker DB

Running MySQL or PostgreSQL in Docker on EC2 saves 30–50% on raw infrastructure compared with RDS, but your team owns automated backups, disk expansion, security patching, encryption, and midnight failovers.

- **Good fit**: local/dev/staging sandboxes, sub-$50 prototypes, or custom database extensions unsupported on RDS.
- **Production caveat**: saving ~$20–$40/month on a `t4g.medium` disappears instantly during a single data-loss incident or unscheduled downtime.

### 2.2 Option 2: Amazon RDS

Amazon RDS manages patching, daily snapshots, 5-minute Point-in-Time Recovery (PITR), KMS encryption, and synchronous Multi-AZ failover for MySQL, PostgreSQL, MariaDB, Oracle, and SQL Server.

![RDS.png](../../../assets/AWS_DATABASE/RDS.png)

- **2026 baseline**: `db.t4g.medium` Single-AZ + `gp3` for dev; **`db.m8g` or `db.r8g` Multi-AZ + `gp3` + Storage Auto Scaling** for production.
- **Near-zero-downtime upgrades**: use **RDS Blue/Green Deployments** to test major version upgrades or schema changes on a synced staging twin and switch over in under a minute.
- **Approximate cost (Seoul, 100 GB `gp3`)**: ~$65/month for `db.t4g.medium` Single-AZ; ~$130/month for Multi-AZ.

### 2.3 Option 3: Amazon Aurora (Provisioned)

Aurora decouples compute from a purpose-built distributed storage layer replicated six ways across three AZs, compatible with MySQL 8.x and PostgreSQL 16/17.

![Aurora.png](../../../assets/AWS_DATABASE/Aurora.png)

- **Standout features**: sub-30-second failover, **Fast Clone** for instant copy-on-write staging databases, and **Aurora Global Database** with sub-second cross-Region replication.
- **Recommended instances**: Graviton4 **`db.r8g.large`** (2 vCPU, 16 GB RAM) and up for steady production throughput.

### 2.4 Option 4: Aurora + Read Replicas

For read-heavy workloads (80%+ reads), attach up to 15 Read Replicas sharing the same underlying storage volume with typical replication lag of 10–20 ms.

```mermaid
flowchart TB
    App["Spring Boot / API Tier"]
    Writer["Writer Endpoint (Writes)"]
    Reader["Reader Endpoint (Auto Load-Balanced)"]
    WNode["Writer Instance"]
    R1["Reader Replica 1"]
    R2["Reader Replica 2"]
    Storage[("Aurora Shared Distributed Storage (3 AZ, 6 Copies)")]

    App -->|INSERT / UPDATE| Writer --> WNode
    App -->|SELECT| Reader --> R1
    Reader --> R2
    WNode --> Storage
    R1 --> Storage
    R2 --> Storage
```

Route writes to the cluster endpoint (`cluster-xxxx`) and `@Transactional(readOnly = true)` queries to the reader endpoint (`cluster-ro-xxxx`).

### 2.5 Option 5: Aurora Serverless v2

Aurora Serverless v2 scales compute per second in **ACUs (1 ACU ≈ 2 GB RAM + proportional vCPU)**.
With **0 ACU auto-pause** supported since late 2024, idle dev environments and off-hours internal apps drop compute spend all the way to $0.

```mermaid
flowchart LR
    Idle["Idle (0 ACU, Auto-Paused)"] -->|Auto-resume on first query| Normal["Baseline Traffic (0.5–4 ACU)"]
    Normal -->|Instant scale-out| Peak["Peak / Campaign (Up to 256 ACU)"]
    Peak -->|Scale-in after peak| Normal
```

| ACU Range | Approx. Memory | Rough Provisioned Equivalent | Best Fit |
|-----------|----------------|------------------------------|----------|
| `0`–`4` ACU | 0–8 GB | Auto-paused to `db.t4g.large` | Dev/staging and infrequent internal apps (~15s resume acceptable) |
| `0.5`–`16` ACU | 1–32 GB | Always warm to `db.r8g.xlarge` | Small-to-medium prod with strong day/night swings |
| `4`–`64+` ACU | 8–128+ GB | `db.r8g.large` to large clusters | Event-driven commerce and multi-tenant B2B SaaS |

**Hybrid pattern**: run a **Provisioned Writer** (`db.r8g.large`) for steady write latency alongside a **Serverless v2 Reader** (`0.5–32 ACU`) to absorb read spikes cost-effectively.

> <strong>Caution</strong>:
> If load stays flat 24/7, Serverless v2 costs more per hour than Provisioned instances—especially once 1- or 3-year Reserved Instances are applied.

---

## 3. Decision Flowchart and Scenario Recommendations

```mermaid
flowchart TD
    Start["Choose Database Architecture"] --> Prod{"Production workload?"}
    Prod -- No --> Dev["EC2 + Docker or<br/>Aurora Serverless v2 (min 0 ACU)"]
    Prod -- Yes --> Budget{"Small scale / budget under $150/mo?"}
    Budget -- Yes --> RDSSingle["RDS Single-AZ / Multi-AZ<br/>(db.t4g + gp3)"]
    Budget -- No --> Spiky{"High traffic variance or idle periods?"}
    Spiky -- Yes --> ReadHeavy1{"80%+ read traffic?"}
    ReadHeavy1 -- Yes --> Hybrid["Aurora Provisioned Writer +<br/>Serverless v2 Reader"]
    ReadHeavy1 -- No --> Sv2["Aurora Serverless v2"]
    Spiky -- No --> Scale{"Need <30s failover or massive read scale?"}
    Scale -- Yes --> AuroraRR["Aurora Provisioned + Read Replicas"]
    Scale -- No --> RDSMulti["RDS Multi-AZ (db.m8g / db.r8g)"]
```

| Scenario | Top Recommendation | Key Reason |
|----------|--------------------|------------|
| Dev, staging, sandboxes | Aurora Serverless v2 (0 ACU) or EC2 + Docker | Eliminates idle compute charges |
| Small-to-medium prod, lean team | RDS Multi-AZ (`db.m8g`/`db.t4g` + `gp3`) | Automated backups and failover with minimal complexity |
| Read-heavy APIs & reporting | Aurora Provisioned + Read Replicas | Shared-storage ms lag + built-in Reader Endpoint |
| Strong day/night or event spikes | Aurora Serverless v2 (or Hybrid) | Per-second scaling removes peak over-provisioning |
| Lambda or high-concurrency pods | Add **RDS Proxy** in front of RDS/Aurora | Connection multiplexing + up to 66% faster failover |
| Multi-Region global apps | Aurora Global Database | Sub-second cross-Region replication and DR promotion |

---

## 4. Migration Paths and Cost Optimization

### 4.1 Progressive Upgrade Paths

You do not need to over-architect on day one—AWS supports smooth incremental upgrades:

1. **EC2 self-hosted to RDS**: use `mysqldump` or `pg_dump` for small databases, or **AWS DMS (Database Migration Service)** with CDC for minimal-downtime cutover.
2. **RDS to Aurora**: restore an Aurora cluster from an RDS snapshot, or attach an Aurora Read Replica to RDS and promote it with minimal downtime.
3. **Scaling inside Aurora**: add Serverless v2 Readers to a Provisioned cluster or run zero-downtime upgrades with Blue/Green Deployments.

### 4.2 Production Cost and Security Essentials

- **Standardize on Graviton4 + `gp3`**: choosing `db.m8g`/`db.r8g` and `gp3` over legacy x86 and `gp2` cuts database bills by 15–25%.
- **Apply Reserved Instances (1- or 3-year)**: steady 24/7 RDS Multi-AZ and Aurora Provisioned workloads save 30–55% with RIs.
- **Private subnets + Secrets Manager**: keep databases in private subnets, allow inbound traffic solely from application Security Groups, and rotate credentials via Secrets Manager.
- **Inspect Performance Insights before scaling up**: fix top wait events and missing indexes before paying for a larger instance class.

---

## Recap

Database selection on AWS comes down to **operational capacity** and **traffic variability**:

- **Baseline (§1–§2)**: use EC2 + Docker or 0-ACU Serverless v2 for non-production, and treat **RDS Multi-AZ** as the production floor.
- **Scaling (§2–§3)**: step up to **Aurora + Read Replicas** for 80%+ read workloads or sub-30-second failover, and choose **Aurora Serverless v2** (or Hybrid) when traffic swings sharply.
- **Optimization (§4)**: grow progressively from RDS to Aurora while combining Graviton4, `gp3`, I/O-Optimized (at the 25% I/O threshold), and RDS Proxy.

---

## Appendix

### Cross-Cloud Managed Database Equivalents

| Category | AWS | Google Cloud | Microsoft Azure |
|----------|-----|--------------|-----------------|
| **Managed RDBMS** | Amazon RDS | Cloud SQL | Azure Database for MySQL / PostgreSQL |
| **Cloud-Native High Performance** | Amazon Aurora | AlloyDB for PostgreSQL | Azure SQL Hyperscale |
| **Globally Distributed SQL** | Aurora Global Database, Aurora DSQL | Cloud Spanner | Azure Cosmos DB |

### Related Guides and Official References

- [AWS EC2 Guide](/en/blog/aws-ec2-guide) — EC2 generations, EBS `gp3`, security, and cost baselines
- [AWS Bastion Host Guide](/en/blog/aws-bastion-host-guide) — secure private RDS port forwarding via SSM Session Manager
- [Spring Boot Practical Guide Part 5: Database Optimization](/en/blog/springboot-practical-guide-5) — indexing, Read Replica routing, Aurora, and RDS Proxy in practice
- [Amazon RDS Documentation](https://docs.aws.amazon.com/rds/)
- [Amazon Aurora Documentation](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/)
- [Amazon Aurora Serverless v2 Documentation](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.html)
- [Amazon RDS Proxy Documentation](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html)
