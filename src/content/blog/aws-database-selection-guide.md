---
title: "AWS 데이터베이스 선택 가이드: EC2+Docker vs RDS vs Aurora"
description: "EC2 자체 운영 DB, Amazon RDS, Amazon Aurora Provisioned·Read Replica·Serverless v2(0 ACU 자동 일시 중지 포함)를 비용·성능·가용성·운영 부담 기준으로 비교합니다."
pubDate: 2026-02-03T15:30:00+09:00
updatedDate: 2026-12-17T04:40:00+09:00
tags:
  - AWS
  - RDS
  - Aurora
  - EC2
  - Docker
  - Database
  - MySQL
  - PostgreSQL
  - Infrastructure
heroImage: "../../assets/AwsDatabaseSelectionGuide.png"
---

## 서론

AWS에서 MySQL이나 PostgreSQL 기반 관계형 데이터베이스를 운영할 때 팀이 고민하는 선택지는 크게 다섯 가지다.
EC2에 Docker로 직접 띄우는 방식부터 관리형 **Amazon RDS**, 클라우드 네이티브 **Amazon Aurora**(Provisioned · Read Replica · Serverless v2)까지 비용과 운영 난이도가 뚜렷하게 갈린다.

초기에는 월 몇만 원 아끼려다 새벽 백업·장애 조치 부담을 떠안기도 하고, 반대로 작은 서비스에 Aurora 클러스터를 과하게 붙여 매달 고정비를 태우기도 한다.

이 글은 다섯 가지 구성을 2026년 기준(Graviton4 인스턴스, `gp3` 스토리지, Aurora Serverless v2의 0 ACU 자동 일시 중지, I/O-Optimized, RDS Proxy)으로 비교해 팀 상황에 맞는 선택 기준과 마이그레이션 경로를 정리한다.
애플리케이션 레벨의 커넥션 풀·읽기 복제본 라우팅은 [스프링부트 실무 가이드 5편](/blog/springboot-practical-guide-5)과 [9편](/blog/springboot-practical-guide-9)에서 이어서 다룬다.

---

## TL;DR

- <strong>중소규모 운영 서비스의 기본값은 Amazon RDS Multi-AZ(`db.m8g`·`db.t4g` + `gp3`)다</strong> — 자동 백업, 5분 단위 시점 복구, 마이너 패치, 자동 페일오버를 합리적인 비용으로 얻는다.
- <strong>읽기 비율이 80%를 넘거나 30초 이내 페일오버가 필요하면 Amazon Aurora로 올라간다</strong> — 3개 AZ에 6중 복제한 공유 스토리지를 쓰므로 Read Replica 지연이 밀리초 단위다.
- <strong>트래픽 변동이 크거나 야간 유휴 구간이 긴 서비스는 Aurora Serverless v2가 유리하다</strong> — 0 ACU 자동 일시 중지부터 최대 256 ACU까지 초 단위로 확장한다.
- <strong>Aurora I/O 비용이 전체 클러스터 비용의 25%를 넘으면 `I/O-Optimized`로 전환한다</strong> — 스토리지·인스턴스 단가가 소폭 오르는 대신 별도 I/O 요청 과금이 사라진다.
- <strong>EC2 + Docker DB는 개발·학습·극초기 프로토타입에만 쓴다</strong> — 운영 트래픽에서 백업·복제·암호화·장애 대응 인건비까지 계산하면 RDS보다 비싸진다.

---

## 1. 한눈에 보는 아키텍처와 비용 구조

### 1.1 기본 3가지 옵션 비교

| 항목 | EC2 + Docker DB | Amazon RDS | Amazon Aurora |
|------|----------------|------------|---------------|
| **관리 주체** | 팀이 직접 관리 | AWS 관리형 | AWS 관리형 (클라우드 네이티브) |
| **고가용성** | 직접 복제·페일오버 구현 | Multi-AZ (60~120초 페일오버) | 기본 3 AZ 6중 복제 (30초 이내 페일오버) |
| **스토리지 구조** | EBS (`gp3`, 할당 크기 과금) | EBS (`gp3`·`io2`, 할당 크기 과금) | 분산 공유 스토리지 (10GB~128TB 실제 사용량 과금) |
| **읽기 확장** | 수동 복제 구성 | 비동기 Read Replica (최대 15대) | 공유 스토리지 기반 Read Replica (최대 15대, ms 지연) |
| **백업·복구** | `crontab` + S3 스크립트 구현 | 자동 스냅샷 + 시점 복구(PITR) | 자동 스냅샷 + PITR + 빠른 클론 + Backtrack |
| **권장 단계** | 개발·테스트·학습 | 중소규모 운영 기본값 | 대규모·고트래픽·변동성 큰 운영 |

### 1.2 Aurora 스토리지와 I/O-Optimized 판단 기준

EC2와 RDS는 100GB EBS를 할당하면 30GB만 써도 100GB 요금을 낸다.
반면 Aurora는 실제 저장한 데이터만큼만 과금하며 용량이 10GB 단위로 최대 128TB까지 자동 확장한다.

Aurora Standard는 스토리지 요금 외에 백만 I/O 요청당 별도 비용이 붙는다.
쓰기와 조회 I/O가 많은 워크로드는 **Aurora I/O-Optimized**를 선택해 예측 가능한 고정비로 전환한다.

| Aurora 스토리지 옵션 | 과금 구조 | 선택 기준 |
|--------------------|----------|----------|
| **Aurora Standard** | 스토리지(GB) + 컴퓨팅 + 백만 I/O 요청당 별도 과금 | I/O 비용이 전체 Aurora 청구액의 25% 미만 |
| **Aurora I/O-Optimized** | 스토리지·컴퓨팅 단가 소폭 상승, I/O 요청 비용 $0 | I/O 비용이 전체 Aurora 청구액의 25% 이상 |

> <strong>참고</strong>:
> AWS Cost Explorer에서 서비스 `RDS`의 `StorageIOUsage` 항목이 Aurora 전체 비용의 25%를 넘는지 한 번만 확인하면 전환 손익이 바로 나온다.

---

## 2. 옵션별 상세 분석

### 2.1 옵션 1: EC2 + Docker DB

EC2 인스턴스 위에 컨테이너로 MySQL이나 PostgreSQL을 직접 띄우는 방식이다.
동일 스펙 기준 인프라 비용만 보면 RDS보다 30~50% 저렴하지만, 백업 자동화, 디스크 확장, 마이너 보안 패치, 복제 장애 조치를 모두 팀이 직접 책임진다.

- **적합한 상황**: 로컬·개발·스테이징 환경, 월 $50 미만으로 유지해야 하는 실험 프로젝트, 특수 DB 확장 모듈 테스트.
- **운영 주의점**: 운영 데이터가 쌓이기 시작하면 `t4g.medium` + `gp3` 기준 월 ~$45 수준에서 절감하는 돈보다 단 한 번의 데이터 유실·야간 장애 비용이 훨씬 크다.

### 2.2 옵션 2: Amazon RDS

Amazon RDS는 MySQL, PostgreSQL, MariaDB, Oracle, SQL Server의 패치, 자동 백업, 5분 단위 시점 복구(PITR), KMS 암호화, Multi-AZ 동기 복제를 대신 관리한다.

![RDS.png](../../assets/AWS_DATABASE/RDS.png)

- **권장 인스턴스 (2026년 기준)**: 개발은 Graviton 기반 `db.t4g.medium`(Single-AZ + `gp3`), 운영은 **`db.m8g` 또는 `db.r8g` Multi-AZ + `gp3` + Storage Auto Scaling**을 기본선으로 잡는다.
- **무중단 업그레이드**: 엔진 메이저 업그레이드나 스키마 변경 시 **RDS Blue/Green Deployments**를 쓰면 프로덕션 복제 환경에서 사전 검증한 뒤 1분 이내로 트래픽을 전환한다.
- **대략적 월 비용(서울 리전, 100GB `gp3`)**: `db.t4g.medium` Single-AZ 약 $65/월, Multi-AZ 약 $130/월.

### 2.3 옵션 3: Amazon Aurora (Provisioned)

Amazon Aurora는 컴퓨팅 노드와 스토리지 계층을 완전히 분리한 AWS 자체 아키텍처다.
MySQL 8.x와 PostgreSQL 16/17 호환 엔진을 제공하며, 3개 AZ에 데이터를 6개 복제본으로 자동 분산해 스토리지 노드 장애를 무중단으로 복구한다.

![Aurora.png](../../assets/AWS_DATABASE/Aurora.png)

- **주요 강점**: 30초 이내 자동 페일오버, 수 분 안에 운영 데이터 사본을 만드는 **Fast Clone**(스테이징 테스트에 유용), 리전 간 1초 미만 복제를 제공하는 **Aurora Global Database**.
- **권장 인스턴스**: Graviton4 기반 **`db.r8g.large`**(2 vCPU, 16GB RAM) 이상에서 안정적인 고정 트래픽을 처리할 때 비용 대비 성능이 높다.

### 2.4 옵션 4: Aurora + Read Replica

읽기 비율이 80% 이상인 서비스는 Writer 하나에 Read Replica를 최대 15대까지 붙인다.
Aurora는 모든 노드가 동일한 공유 스토리지를 바라보므로 기존 바이너리 로그 복제보다 복제 지연(보통 10~20ms 수준)이 압도적으로 짧다.

```mermaid
flowchart TB
    App["Spring Boot / API 서버"]
    Writer["Writer Endpoint (쓰기)"]
    Reader["Reader Endpoint<br/>(자동 로드 밸런싱)"]
    WNode["Writer Instance"]
    R1["Reader Replica 1"]
    R2["Reader Replica 2"]
    Storage[("Aurora 공유 분산 스토리지<br/>(3 AZ · 6중 복제)")]

    App -->|INSERT / UPDATE| Writer --> WNode
    App -->|SELECT| Reader --> R1
    Reader --> R2
    WNode --> Storage
    R1 --> Storage
    R2 --> Storage
```

애플리케이션은 Writer 엔드포인트(`cluster-xxxx`)와 Reader 엔드포인트(`cluster-ro-xxxx`)를 분리해 `@Transactional(readOnly = true)` 조회를 Reader로 보낸다.

### 2.5 옵션 5: Aurora Serverless v2

Aurora Serverless v2는 **ACU(Aurora Capacity Unit, 1 ACU ≈ 메모리 2GB + 비례 vCPU)** 단위로 컴퓨팅 용량을 초 단위 자동 확장한다.
2024년 말부터 <strong>최소 0 ACU 자동 일시 중지(Auto-Pause)</strong>를 지원해, 유휴 상태가 긴 개발 환경이나 야간 트래픽이 없는 사내 시스템은 컴퓨팅 요금을 $0까지 내릴 수 있다.

```mermaid
flowchart LR
    Idle["유휴 상태<br/>(0 ACU · 자동 일시 중지)"] -->|첫 요청 시 재개| Normal["평시 트래픽<br/>(0.5 ~ 4 ACU)"]
    Normal -->|피크 자동 확장| Peak["이벤트·피크<br/>(최대 256 ACU)"]
    Peak -->|부하 감소 후 축소| Normal
```

| ACU 범위 | 대략적 메모리 | 대응 Provisioned 급 | 권장 적용 범위 |
|----------|--------------|--------------------|--------------|
| `0` ~ `4` ACU | 0 ~ 8 GB | 유휴 중지 ~ `db.t4g.large` | 개발·스테이징, 비정기 사내 도구 (재개 시 약 15초 내외 콜드 스타트 허용) |
| `0.5` ~ `16` ACU | 1 ~ 32 GB | 항상 웜 상태 ~ `db.r8g.xlarge` | 소·중규모 프로덕션, 주간·야간 편차가 큰 서비스 |
| `4` ~ `64+` ACU | 8 ~ 128+ GB | `db.r8g.large` ~ 대형 클러스터 | 이벤트성 스파이크가 큰 커머스·B2B SaaS |

<strong>혼합 구성 패턴</strong>: Writer는 일정한 쓰기 지연을 보장하는 <strong>Provisioned(`db.r8g.large`)</strong>로 두고, Reader만 <strong>Serverless v2(`0.5 ~ 32 ACU`)</strong>로 두면 평시 비용과 피크 대응력을 동시에 잡는다.

> <strong>주의</strong>:
> 트래픽이 24시간 일정하게 높다면 Serverless v2의 ACU 시간당 단가가 Provisioned(특히 1년/3년 Reserved Instance 적용 시)보다 비싸다.
> 변동 폭이 크지 않은 서비스는 Provisioned + RI가 더 경제적이다.

---

## 3. 의사결정 플로우차트와 시나리오별 추천

```mermaid
flowchart TD
    Start["DB 아키텍처 선택"] --> Prod{"프로덕션 환경인가?"}
    Prod -- 아니오 --> Dev["EC2 + Docker 또는<br/>Aurora Serverless v2 (최소 0 ACU)"]
    Prod -- 예 --> Budget{"초기 소규모·월 예산 $150 이하인가?"}
    Budget -- 예 --> RDSSingle["RDS Single-AZ / Multi-AZ<br/>(db.t4g + gp3)"]
    Budget -- 아니오 --> Spiky{"트래픽 변동·유휴 편차가 큰가?"}
    Spiky -- 예 --> ReadHeavy1{"읽기 비율 80% 이상인가?"}
    ReadHeavy1 -- 예 --> Hybrid["Aurora Provisioned Writer +<br/>Serverless v2 Reader"]
    ReadHeavy1 -- 아니오 --> Sv2["Aurora Serverless v2"]
    Spiky -- 아니오 --> Scale{"30초 페일오버·대규모<br/>읽기 확장이 필요한가?"}
    Scale -- 예 --> AuroraRR["Aurora Provisioned +<br/>Read Replica"]
    Scale -- 아니오 --> RDSMulti["RDS Multi-AZ<br/>(db.m8g / db.r8g)"]
```

| 서비스 시나리오 | 1순위 추천 | 핵심 이유 |
|----------------|-----------|----------|
| 개발·스테이징·사내 테스트 | Aurora Serverless v2(0 ACU) 또는 EC2 + Docker | 비사용 시간 과금 최소화 |
| 적은 인력의 중소규모 운영 | RDS Multi-AZ (`db.m8g`/`db.t4g` + `gp3`) | 가장 낮은 운영 복잡도로 자동 백업·페일오버 확보 |
| 조회·리포트 비중이 높은 운영 | Aurora Provisioned + Read Replica | 공유 스토리지 기반 밀리초 복제 지연 + 자동 분산 |
| 주간·야간·이벤트 편차가 큰 운영 | Aurora Serverless v2 (또는 혼합 구성) | 피크 구간만 초 단위로 확장해 과잉 프로비저닝 제거 |
| 서버리스(Lambda) · 대규모 Pod 연결 | RDS / Aurora 앞단에 **RDS Proxy** 추가 | 커넥션 풀 멀티플렉싱 + 페일오버 시간 최대 66% 단축 |
| 다중 리전 글로벌 서비스 | Aurora Global Database | 리전 간 1초 미만 복제 및 DR 승격 |

---

## 4. 마이그레이션 경로와 비용 최적화

### 4.1 단계별 업그레이드 경로

처음부터 가장 비싼 아키텍처를 고를 필요는 없다.
AWS는 트래픽 성장에 맞춰 무중단 또는 최소 중단으로 단계를 올리는 경로를 제공한다.

1. <strong>EC2 자체 DB에서 RDS로 이동</strong>: 소규모는 `mysqldump`·`pg_dump`로 이관하고, 다운타임을 분 단위로 줄여야 하면 <strong>AWS DMS(Database Migration Service)</strong>의 CDC(변경 데이터 캡처)로 실시간 동기화 후 전환한다.
2. **RDS에서 Aurora로 이동**: RDS 인스턴스 스냅샷에서 Aurora 클러스터를 직접 복원하거나, RDS용 Aurora Read Replica를 붙여 동기화한 뒤 승격하면 중단 시간을 최소화한다.
3. **Aurora 내부 확장**: Provisioned 단독 클러스터에 Serverless v2 Reader를 추가하거나, Blue/Green Deployments로 무중단 엔진 업그레이드를 진행한다.

### 4.2 실무 비용·보안 핵심 체크

- **Graviton4 + `gp3` 기본 적용**: x86(`db.m6i`, `db.r6i`)과 `gp2` 대신 `db.m8g`·`db.r8g`와 `gp3`를 고르면 동일 성능에서 약 15~25% 절감한다.
- **Reserved Instance(1년/3년)**: 24시간 돌아가는 RDS Multi-AZ나 Aurora Provisioned는 RI 약정만으로 30~55% 비용을 낮춘다.
- **프라이빗 서브넷 격리와 Secrets Manager**: DB는 반드시 프라이빗 서브넷에 두고, 애플리케이션 보안 그룹 ID만 인바운드로 허용하며, 자격 증명은 Secrets Manager 자동 로테이션으로 관리한다.
- **Performance Insights와 슬로우 쿼리 로그**: CPU가 높다고 인스턴스부터 키우기 전에 Performance Insights에서 상위 대기 이벤트와 누락 인덱스를 먼저 잡는다.

---

## 정리

AWS 데이터베이스 선택은 **팀이 감당할 수 있는 운영 부담**과 **트래픽 변동성** 두 축으로 정리한다.

- **운영 기준 (1~2절)**: 개발·학습은 EC2 + Docker나 0 ACU Serverless v2로 가볍게 시작하고, 운영 서비스는 최소 **RDS Multi-AZ** 이상을 기본으로 삼는다.
- **확장 기준 (2~3절)**: 읽기 80% 이상·30초 이내 페일오버·대규모 확장이 필요하면 **Aurora + Read Replica**로, 트래픽 편차가 크면 **Aurora Serverless v2**나 Provisioned + Serverless 혼합 구성으로 옮긴다.
- **진화·최적화 (4절)**: RDS에서 시작해 성장에 따라 Aurora로 넘어가는 점진적 경로가 가장 안전하며, Graviton4·`gp3`·I/O-Optimized(25% 기준)·RDS Proxy를 함께 조합해 비용과 안정성을 맞춘다.

---

## 부록

### 타 클라우드 관리형 DB 대응표

멀티 클라우드나 이전 검토 시 참고하는 대응 서비스다.

| 유형 | AWS | Google Cloud | Microsoft Azure |
|------|-----|--------------|-----------------|
| **관리형 RDBMS** | Amazon RDS | Cloud SQL | Azure Database for MySQL / PostgreSQL |
| **클라우드 네이티브 고성능** | Amazon Aurora | AlloyDB for PostgreSQL | Azure SQL Hyperscale |
| **글로벌 분산 SQL** | Aurora Global Database · Aurora DSQL | Cloud Spanner | Azure Cosmos DB |

### 관련 글과 공식 참고 자료

- [AWS EC2 가이드](/blog/aws-ec2-guide) — EC2 인스턴스 세대, EBS `gp3`, 보안·비용 최적화 기준
- [AWS Bastion Host 가이드](/blog/aws-bastion-host-guide) — 프라이빗 서브넷 RDS에 SSM 포트 포워딩으로 안전하게 접속하기
- [스프링부트 실무 가이드 5편: 데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5) — 인덱스, Read Replica 라우팅, Aurora·RDS Proxy 실무 적용
- [Amazon RDS 공식 문서](https://docs.aws.amazon.com/rds/)
- [Amazon Aurora 공식 문서](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/)
- [Amazon Aurora Serverless v2 문서](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.html)
- [Amazon RDS Proxy 문서](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html)
