---
title: "AWS EC2 가이드"
description: "EC2 기본 아키텍처와 2026년 인스턴스 세대 선택부터 EBS 스토리지, 네트워킹, Auto Scaling, IMDSv2·SSM 보안, 비용 최적화, 장애 진단까지 실무 운영 기준을 정리합니다."
pubDate: 2026-02-02T10:00:00+09:00
updatedDate: 2026-12-17T04:10:00+09:00
tags:
  - AWS
  - EC2
  - EBS
  - Auto Scaling
  - Cloud
  - Infrastructure
  - DevOps
heroImage: "../../assets/AWS_EC2_GUIDE/AwsEc2Guide.png"
---

## 서론

AWS EC2(Elastic Compute Cloud)는 AWS의 핵심 가상 서버 서비스다.
컨테이너 플랫폼인 EKS나 ECS를 쓰더라도 워커 노드와 레거시 애플리케이션, 배치 서버는 여전히 EC2 위에서 돌아간다.

실무에서 EC2를 운영할 때 비용과 장애를 가르는 결정은 생각보다 단순하다.
어떤 인스턴스 세대와 프로세서를 고르는지, 스토리지와 백업을 어떻게 자동화하는지, 퍼블릭 IP와 SSH 포트를 얼마나 줄이는지가 운영 안정성을 좌우한다.

이 글은 EC2 아키텍처와 2026년 기준 인스턴스 선택, EBS 스토리지, 네트워킹, Auto Scaling, 보안, 비용 최적화, 트러블슈팅을 실무 판단 기준 중심으로 정리한다.
프라이빗 서브넷 배치와 VPC 라우팅 심화 내용은 [AWS Private EC2 구축 가이드 1편](/blog/aws-private-ec2-guide-1)과 [AWS VPC & Edge Routing 가이드 0편](/blog/aws-vpc-edge-routing-guide-0)에서 이어서 다룬다.

---

## TL;DR

- <strong>인스턴스 기본 선택은 Graviton4 기반 최신 세대다</strong> — ARM64 호환 워크로드는 `m8g`·`c8g`·`r8g`가 x86 대비 20~40% 높은 가성비를 낸다.
- <strong>스토리지 기본값은 `gp3`와 리전 단위 기본 암호화다</strong> — `gp3`는 `gp2`보다 기가바이트당 약 20% 저렴하고 IOPS와 처리량을 용량과 분리해 조정한다.
- <strong>인스턴스 접속은 SSH 포트 22 대신 AWS Systems Manager(SSM) Session Manager를 쓴다</strong> — 퍼블릭 IPv4 과금과 SSH 키 관리 부담을 동시에 없앤다.
- <strong>메타데이터 서비스는 토큰 검증 방식인 IMDSv2를 강제한다</strong> — SSRF(서버 측 요청 위조)를 통한 IAM 자격 증명 탈취를 구조적으로 막는다.
- <strong>안정 트래픽은 Compute Savings Plans로, 상태가 없는 탄력 트래픽은 Spot 혼합 구성으로 비용을 줄인다</strong> — Launch Template과 Auto Scaling Group을 결합해 가용 영역 장애에도 자동 복구한다.

---

## 1. EC2 기본 아키텍처와 글로벌 인프라

### 1.1 EC2 구성 요소와 생명주기

EC2 인스턴스 하나는 컴퓨팅 자원(vCPU·메모리)에 OS 이미지(AMI), 네트워크 인터페이스(ENI), 보안 그룹, 블록 스토리지(EBS), IAM 인스턴스 프로파일을 조합해 구성한다.

![EC2_Instance.png](../../assets/AWS_EC2_GUIDE/EC2_Instance.png)

인스턴스는 생성부터 종료까지 여섯 상태를 오간다.
과금 기준을 정확히 알아야 미사용 자원 비용 누수를 막는다.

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

| 상태 | 의미 | 컴퓨팅 과금 | EBS·탄력적 IP 과금 |
|------|------|------------|------------------|
| `pending` | 인스턴스 기동 준비 | 없음 | 시작 |
| `running` | 정상 실행 중 | 과금 | 과금 |
| `stopping` | 중지 진행 중 | 없음 | 과금 |
| `stopped` | 중지 상태 (EBS 데이터 보존) | 없음 | EBS·미연결 탄력적 IP 과금 |
| `shutting-down` | 영구 종료 진행 중 | 없음 | 종료 처리 중 |
| `terminated` | 완전 삭제 | 없음 | `DeleteOnTermination` 설정에 따름 |

> <strong>주의</strong>:
> 인스턴스를 `stopped` 상태로 두면 컴퓨팅 요금은 멈추지만 연결한 EBS 볼륨과 할당한 탄력적 IP 요금은 계속 나간다.
> Instance Store 볼륨에 저장한 데이터와 자동 할당 퍼블릭 IPv4 주소는 중지 시점에 사라진다.

### 1.2 리전과 가용 영역(AZ)

AWS 글로벌 인프라는 지리적으로 떨어진 <strong>리전(Region)</strong>과 리전 내부에 물리적으로 격리한 <strong>가용 영역(Availability Zone, AZ)</strong>으로 이루어진다.
서울 리전(`ap-northeast-2`)은 4개 AZ를 운영하며, 각 AZ는 독립 전력·냉각·네트워크 설비를 갖춘 데이터센터 묶음이다.

![AWS_Global_Infrastructure.png](../../assets/AWS_EC2_GUIDE/AWS_Global_Infrastructure.png)

리전을 고를 때는 네 가지를 먼저 확인한다.

- **지연 시간**: 주요 사용자와 가장 가까운 리전을 고른다(국내 서비스는 `ap-northeast-2`).
- **규제와 데이터 주권**: 개인정보·금융 데이터의 국외 이전 제한을 충족해야 한다.
- **서비스·인스턴스 가용성**: 최신 GPU 인스턴스나 신규 리전 기능은 `us-east-1`에 먼저 열린다.
- **리전별 단가**: 동일 인스턴스라도 서울 리전이 버지니아(`us-east-1`)보다 약 10~20% 비싸다.

운영 워크로드는 최소 2개 이상 AZ에 인스턴스를 분산 배치한다.
단일 AZ 장애가 나도 로드 밸런서와 Auto Scaling Group이 남은 AZ로 트래픽을 넘긴다.

![Region.png](../../assets/AWS_EC2_GUIDE/Region.png)

계정마다 논리적인 AZ 이름(`ap-northeast-2a`)이 가리키는 물리 데이터센터가 다르다.
멀티 계정 환경에서 물리 AZ를 일치시키려면 반드시 <strong>AZ ID(`apne2-az1`)</strong>를 확인한다.

```bash
aws ec2 describe-availability-zones \
  --region ap-northeast-2 \
  --query "AvailabilityZones[].{Name:ZoneName,Id:ZoneId,State:State}" \
  --output table
```

- `--region`: 조회할 리전 코드를 넣는다.
- 출력 결과의 `ZoneId`(`apne2-az1`, `apne2-az2`, `apne2-az3`, `apne2-az4`)가 모든 AWS 계정에서 동일한 물리 위치를 가리킨다.

> <strong>참고</strong>:
> 동일 리전 안에서도 다른 AZ로 트래픽을 보내면 양방향 합산 GB당 약 $0.02의 교차 AZ 데이터 전송 비용이 붙는다.
> 대용량 분산 캐시나 Kafka 브로커 통신은 AZ 인식 라우팅을 함께 검토한다.

### 1.3 AMI 선택과 운영체제 기준

AMI(Amazon Machine Image)는 루트 볼륨 스냅샷, 실행 권한, 블록 디바이스 매핑을 묶은 템플릿이다.
신규 EC2 환경에서는 **Amazon Linux 2023(AL2023)** 또는 **Ubuntu 24.04 LTS** 둘 중 하나를 표준으로 잡는 편이 유지보수에 유리하다.

| 비교 항목 | Amazon Linux 2023 | Ubuntu 24.04 LTS |
|----------|-------------------|------------------|
| 패키지 관리자 | `dnf` (버전 고정 리포지토리) | `apt` |
| 기본 AWS 도구 | SSM Agent·AWS CLI·CloudWatch 통합 우수 | SSM Agent 기본 포함, 추가 패키지 풍부 |
| 보안·업데이트 | 결정적 업데이트(Deterministic Upgrades), 5년 지원 | 5년 표준 보안 지원 (ESM 추가 시 10년) |
| 적합 용도 | AWS 네이티브 웹·배치 서버, 컨테이너 호스트 | 폭넓은 오픈소스·ML 라이브러리 생태계 |

Amazon Linux 2는 2026년 6월 지원 종료(EOL)가 다가왔으므로 신규 구축에서는 반드시 AL2023 이상을 쓴다.
Auto Scaling으로 인스턴스를 빠르게 늘려야 한다면 User Data로 매번 패키지를 설치하기보다 **Packer**나 **EC2 Image Builder**로 사전 패키징한 Golden AMI를 만든다.

```bash
aws ec2 create-image \
  --instance-id <instance-id> \
  --name "app-golden-al2023-20260202" \
  --description "Production Golden AMI" \
  --no-reboot
```

- `--instance-id`: 기준이 될 인스턴스 ID를 지정한다.
- `--no-reboot`: 인스턴스를 재부팅하지 않고 이미지를 만들지만, 파일시스템 정합성이 중요하면 이 옵션을 빼고 중지 상태에서 생성한다.

---

## 2. 인스턴스 타입 선택과 2026년 세대 기준

### 2.1 네이밍 규칙과 프로세서·기능 속성

EC2 인스턴스 이름은 패밀리, 세대, 프로세서·추가 기능, 크기의 네 부분으로 구성한다.

```mermaid
flowchart LR
    F["m (패밀리: 범용)"] --> G["8 (세대: 최신)"]
    G --> A["g (속성: Graviton ARM64)"]
    A --> S[".xlarge (크기: 4 vCPU, 16 GiB)"]
```

**프로세서 속성**

| 접미사 | 프로세서 | 특징 |
|--------|----------|------|
| `g` | AWS Graviton (ARM64) | 2026년 기준 Graviton4(`m8g`, `c8g`, `r8g`)가 최고 가성비와 전력 효율 제공 |
| `i` | Intel Xeon | x86 범용 표준, AVX-512·AMX 가속 지원 (`m7i`, `m8i`) |
| `a` | AMD EPYC | x86 호환이 필요하면서 Intel 대비 약 10% 비용 절감 (`m7a`, `c7a`) |

**기능 속성**

| 접미사 | 기능 | 실무 활용 |
|--------|------|----------|
| `d` | 로컬 NVMe Instance Store | 임시 스크래치, 고속 캐시, 분산 스토리지 노드 |
| `n` | 네트워크 대역폭 강화 | NAT 게이트웨이, 프록시, 대용량 데이터 파이프라인 |
| `b` | EBS 대역폭 최적화 | 고처리량 데이터베이스, 스토리지 집약 앱 |
| `e` | 메모리·스토리지 확장 | 대용량 인메모리 DB (`r6ie`, `i7ie`) |
| `-flex` | 유연한 컴퓨팅 (`m7i-flex`, `c7i-flex`) | CPU를 상시 100% 쓰지 않는 일반 워크로드에서 약 5% 저렴 |

속성은 조합해서 붙는다. 예를 들어 `c7gn.4xlarge`는 컴퓨팅 최적화(c), 7세대(7), Graviton3E(g), 최대 200Gbps 강화 네트워크(n), 16 vCPU 크기(`4xlarge`)를 뜻한다.

### 2.2 워크로드별 패밀리와 2026년 권장 세대

세대가 올라갈수록 동일 요금으로 CPU 성능과 네트워크 대역폭이 15~30% 높아진다.
2026년 신규 구축에서는 구세대(`m5`, `c5`, `t2`)를 쓰지 말고 아래 7~8세대 계열을 기본 후보로 잡는다.

| 패밀리 | vCPU:메모리 비율 | 2026년 권장 세대 | 주 용도 |
|--------|-----------------|-----------------|---------|
| **M (범용)** | 1 : 4 | `m8g`, `m7i-flex`, `m7i`, `m7a` | 웹·API 서버, 마이크로서비스, 중소형 DB |
| **C (컴퓨팅)** | 1 : 2 | `c8g`, `c7i-flex`, `c7i`, `c7a` | CPU 연산 API, 미디어 인코딩, 게임 서버, 배치 |
| **R / X (메모리)** | 1 : 8 이상 | `r8g`, `r7i`, `r7a`, `x2gd` | Redis·Valkey 캐시, 인메모리 분석, 대형 RDB |
| **T (버스트)** | 가변 | `t4g`, `t3`, `t3a` | 개발·스테이징, 저트래픽 사내 도구, 소규모 워커 |
| **I (스토리지)** | 로컬 NVMe | `i4i`, `i4g`, `i7ie` | 자체 관리 NoSQL, OpenSearch, Kafka 브로커 |
| **G / P / Inf / Trn** | 가속기 특화 | `g6`, `p5`, `inf2`, `trn2` | AI 추론(`g6`·`inf2`), LLM 학습(`p5`·`trn2`) |

T 시리즈(`t4g`, `t3`)는 평소 낮은 CPU 사용량으로 크레딧을 모았다가 스파이크 구간에 버스트하는 구조다.

![EC2_T.png](../../assets/AWS_EC2_GUIDE/EC2_T.png)

> <strong>주의</strong>:
> `t4g`와 `t3`는 기본값이 **Unlimited 모드**다.
> CPU 사용률이 기준선(예: `t4g.medium`은 20%)을 계속 넘기면 크레딧이 바닥난 뒤 vCPU 시간당 추가 요금($0.04~$0.05)이 붙어 `m8g`나 `c8g`보다 비싸진다.
> 상시 CPU 사용률이 30%를 넘는 운영 서버는 T 시리즈를 쓰지 않는다.

워크로드 특성에 따른 인스턴스 패밀리 선택 흐름은 아래와 같다.

```mermaid
flowchart TD
    Start["신규 워크로드 요구사항 분석"] --> GPU{"GPU·AI 가속기가 필요한가?"}
    GPU -- 예 --> GPType["추론: g6 · inf2 / 학습: p5 · trn2"]
    GPU -- 아니오 --> Burst{"개발 환경이거나 저트래픽인가?"}
    Burst -- 예 --> TType["t4g (ARM64) 또는 t3 (x86)"]
    Burst -- 아니오 --> Bottleneck{"주요 병목 자원은 무엇인가?"}
    Bottleneck -- CPU 연산 --> CType["c8g · c7i-flex · c7a"]
    Bottleneck -- 메모리 --> RType["r8g · r7i · r7a"]
    Bottleneck -- 로컬 디스크 IOPS --> IType["i4g · i4i · i7ie"]
    Bottleneck -- 균형 잡힌 API --> MType["m8g · m7i-flex · m7a"]
```

### 2.3 Graviton4(ARM64) 전환 검토와 호환성 확인

JVM(Java/Kotlin), Node.js, Python, Go 기반 백엔드 서비스는 대부분 코드 수정 없이 Graviton4(`m8g`, `c8g`, `r8g`)로 옮긴다.
전환 전에 컨테이너 이미지와 네이티브 라이브러리만 점검하면 충분하다.

```bash
docker manifest inspect <image-name>:<tag> | grep -E "architecture|os"
```

- 출력에 `"architecture": "arm64"`가 있으면 멀티 아키텍처 이미지를 바로 실행한다.
- 자체 Dockerfile을 빌드할 때는 `docker buildx build --platform linux/amd64,linux/arm64`로 두 아키텍처를 함께 푸시한다.
- Java는 OpenJDK 17·21·25 모두 ARM64를 공식 지원하며, 네이티브 JNI 라이브러리(`netty-tcnative`, 이미지 처리 라이브러리)의 `linux-aarch_64` 포함 여부만 점검한다.

---

## 3. EBS 스토리지와 백업·복구 전략

### 3.1 EBS vs Instance Store와 볼륨 타입 선택

EC2 스토리지는 네트워크 연결 영구 블록 스토리지인 **EBS**와 호스트 물리 서버에 직결한 임시 NVMe 스토리지인 **Instance Store**로 나뉜다.

| 항목 | EBS (Elastic Block Store) | Instance Store |
|------|---------------------------|----------------|
| 데이터 영속성 | 인스턴스 중지·교체 후에도 유지 | 중지·종료·하드웨어 장애 시 소멸 |
| 지연 시간·성능 | 1ms 미만~수 ms, 네트워크 대역폭 공유 | 물리 NVMe 직결, 초저지연·초고 IOPS |
| 스냅샷·확장 | 온라인 용량 확장과 S3 스냅샷 지원 | 미지원 |
| 추가 비용 | 볼륨 용량·프로비저닝 IOPS·처리량 별도 과금 | 인스턴스 요금에 포함 (`d` 접미사 타입) |

운영 서버 루트 볼륨과 일반 데이터 볼륨은 예외 없이 **`gp3`**를 기본값으로 쓴다.
과거 기본값이던 `gp2`는 용량 1GB당 3 IOPS로 묶여 있어 성능을 높이려고 불필요하게 디스크 용량을 키워야 했다.

| 볼륨 타입 | 기본 성능 | 최대 IOPS | 최대 처리량 | 월 단가(서울 기준 대략) | 권장 용도 |
|----------|----------|----------|------------|------------------------|----------|
| **`gp3`** | 3,000 IOPS, 125 MB/s | 16,000 | 1,000 MB/s | ~$0.0912/GB | 범용 기본값 (OS, 웹 앱, 대부분 DB) |
| `gp2` | 3 IOPS/GB (최소 100) | 16,000 | 250 MB/s | ~$0.114/GB | 레거시 (신규 생성 지양, `gp3`로 전환) |
| **`io2` Block Express** | 프로비저닝 지정 | 256,000 | 4,000 MB/s | ~$0.138/GB + IOPS | 초고성능 OLTP DB, 99.999% 내구성 요구 |
| `st1` | 처리량 기반 HDD | 500 | 500 MB/s | ~$0.051/GB | Kafka 순차 로그, 빅데이터 순차 읽기 |
| `sc1` | 저비용 HDD | 250 | 250 MB/s | ~$0.018/GB | 접근 빈도가 낮은 아카이브 스토리지 |

`gp2`에서 `gp3`로 바꾸는 작업은 인스턴스 무중단으로 몇 분 안에 끝나며, 100GB 기준 월 비용이 약 20% 줄고 기본 IOPS는 300에서 3,000으로 10배 뛴다.

### 3.2 볼륨 확장·암호화·마운트 실무

EBS 볼륨 용량이나 IOPS가 부족해지면 인스턴스를 끄지 않고 온라인으로 확장한다.
CLI로 볼륨 크기를 키운 뒤 OS 내부에서 파티션과 파일시스템 크기를 늘려야 실제 사용 공간이 늘어난다.

```bash
aws ec2 modify-volume \
  --volume-id <volume-id> \
  --volume-type gp3 \
  --size 200 \
  --iops 6000 \
  --throughput 250
```

- `--volume-id`: 확장할 EBS 볼륨 ID(`vol-...`)를 넣는다.
- 볼륨 상태가 `optimizing`이나 `completed`로 바뀌면 인스턴스 내부에서 아래 순서대로 파일시스템을 확장한다.

```bash
sudo growpart /dev/nvme0n1 1
sudo xfs_growfs -d /
```

- Amazon Linux 2023 기본 파일시스템인 XFS는 `xfs_growfs`를, Ubuntu의 ext4는 `sudo resize2fs /dev/nvme0n1p1`을 실행한다.
- 동일 볼륨에 대한 연속 수정은 AWS 쿨다운 정책 때문에 최소 6시간 간격을 둔다.

**EBS 기본 암호화**는 계정의 모든 리전에서 최초 1회 켜 둔다.
암호화를 켜도 Nitro 기반 인스턴스에서는 CPU 오버헤드가 사실상 없다.

```bash
aws ec2 enable-ebs-encryption-by-default --region ap-northeast-2
```

- 이 설정을 켜면 이후 해당 리전에서 만드는 모든 새 EBS 볼륨과 스냅샷을 자동으로 KMS 키로 암호화한다.
- `io2` 볼륨의 **Multi-Attach** 기능은 여러 인스턴스에 동일 볼륨을 동시에 연결하지만, 일반 `ext4`·`xfs` 파일시스템은 동시 쓰기 시 데이터 손상이 나므로 GFS2 같은 클러스터 인식 파일시스템이나 공유 스토리지인 **EFS**를 쓴다.

### 3.3 스냅샷·Recycle Bin·DLM과 AWS Backup

EBS 스냅샷은 Amazon S3에 **증분(Incremental)** 방식으로 저장한다.
첫 스냅샷은 사용 중인 블록 전체를 올리고, 이후 스냅샷은 직전 시점 대비 바뀐 블록만 저장해 비용을 줄인다.
중간 스냅샷을 지워도 이후 스냅샷 복원에 필요한 블록은 AWS가 내부적으로 자동 보존한다.

운영 데이터 보호는 수동 CLI 대신 자동화 서비스로 관리한다.

| 서비스 | 강점 | 권장 범위 |
|--------|------|----------|
| **Amazon DLM (Data Lifecycle Manager)** | 설정이 단순하고 추가 서비스 요금 없음 | EC2 볼륨·AMI 중심의 소규모·단일 계정 백업 |
| **AWS Backup** | EC2·RDS·DynamoDB·EFS 통합 정책, Vault Lock(WORM) 지원 | 멀티 계정·규제 준수·랜섬웨어 방어가 필요한 운영 환경 |
| **EBS Recycle Bin** | 실수로 지운 스냅샷·AMI를 지정 보존 기간 동안 복구 | 모든 운영 계정에 필수 활성화 |
| **EBS Snapshots Archive** | 장기 보관 스냅샷 비용 최대 75% 절감 (복원 24~72시간 소요) | 연 단위 감사·규제 보관용 전체 스냅샷 |

<details>
<summary>더 자세히: 스냅샷 생성·타 리전 DR 복사 CLI 예시</summary>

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

- `copy-snapshot`은 도쿄 리전(`ap-northeast-1`) 같은 보조 리전으로 암호화 복사해 리전 장애에 대비한다.
- 스냅샷에서 복원한 대용량 볼륨은 첫 읽기 시 S3에서 지연 로딩이 생기므로, 즉시 최대 성능이 필요한 DB 볼륨은 <strong>FSR(Fast Snapshot Restore)</strong>이나 `fio` 사전 읽기를 적용한다.

</details>

---

## 4. 네트워킹·접속·배치 그룹

### 4.1 VPC·서브넷·보안 그룹 핵심과 심화 글 안내

운영 EC2 인스턴스는 <strong>프라이빗 서브넷</strong>에 배치하고, 외부 트래픽은 퍼블릭 서브넷의 <strong>ALB(Application Load Balancer)</strong>나 <strong>NLB(Network Load Balancer)</strong>를 통해 전달하는 구성이 정석이다.

| 구성 요소 | 핵심 규칙 | 실무 주의점 |
|----------|----------|------------|
| **Security Group** | 인스턴스(ENI) 단위, Stateful (허용 규칙만 작성) | CIDR `0.0.0.0/0` 대신 ALB 보안 그룹 ID를 소스로 지정 |
| **Network ACL** | 서브넷 단위, Stateless (인바운드·아웃바운드 모두 작성) | 기본 허용을 유지하고 특정 악성 IP 긴급 차단에 활용 |
| **퍼블릭 IPv4 / 탄력적 IP** | 2024년 2월부터 모든 퍼블릭 IPv4에 시간당 $0.005 과금 | 인스턴스 직접 할당을 피하고 ALB + SSM 조합으로 최소화 |

> <strong>참고</strong>:
> 퍼블릭 IPv4 주소 하나당 월 약 $3.6(시간당 $0.005)이 붙는다.
> 탄력적 IP를 인스턴스에 연결하든 미연결로 두든 동일하게 과금하므로, 불필요한 탄력적 IP는 즉시 해제(`release-address`)한다.

프라이빗 서브넷 설계, NAT 게이트웨이와 VPC 엔드포인트 비용 비교, Bastion 대체 패턴은 아래 심화 글에서 단계별로 다룬다.

- 프라이빗 EC2 구축과 NAT·VPC 엔드포인트: [AWS Private EC2 구축 가이드 1편](/blog/aws-private-ec2-guide-1)
- VPC 라우팅과 엣지 트래픽 흐름: [AWS VPC & Edge Routing 가이드 0편](/blog/aws-vpc-edge-routing-guide-0)
- Bastion Host와 SSM Session Manager 비교: [AWS Bastion Host 가이드](/blog/aws-bastion-host-guide)

### 4.2 ENI·ENA와 Nitro 기반 네트워크 성능

<strong>ENI(Elastic Network Interface)</strong>는 VPC 안에서 인스턴스에 붙는 가상 네트워크 카드다.
프라이빗 IP, 보안 그룹, MAC 주소를 보유하며, 장애 시 보조 ENI를 다른 인스턴스로 옮겨 고정 프라이빗 IP를 그대로 이어받는다.

<strong>ENA(Elastic Network Adapter)</strong>는 Nitro 기반 최신 EC2 인스턴스의 표준 네트워크 드라이버로 최대 100~200Gbps 대역폭을 낸다.
분산 DB나 지연 시간에 민감한 내부 RPC 통신에서는 AWS SRD(Scalable Reliable Datagram) 프로토콜을 쓰는 **ENA Express**를 켜 p99 테일 지연을 낮춘다.

### 4.3 Placement Group 선택 기준

Placement Group은 물리 호스트 위에서 EC2 인스턴스를 어떻게 배치할지 제어한다.

```mermaid
flowchart LR
    subgraph Cluster["Cluster (단일 AZ · 초저지연)"]
        C1["EC2-1"] <--> C2["EC2-2"]
    end
    subgraph Spread["Spread (서로 다른 물리 랙 · AZ당 최대 7대)"]
        S1["Rack A: EC2-1"]
        S2["Rack B: EC2-2"]
    end
    subgraph Partition["Partition (논리 파티션별 랙 분리 · 대규모 분산)"]
        P1["Partition 1: 노드 그룹"]
        P2["Partition 2: 노드 그룹"]
    end
```

| 유형 | 물리 배치 방식 | 장점 | 제약 및 적합 워크로드 |
|------|--------------|------|----------------------|
| **Cluster** | 단일 AZ 안 인접 호스트에 밀집 | 10Gbps+ 초저지연·고처리량 | 단일 랙 장애 위험 — HPC, 분산 ML 학습 |
| **Spread** | 인스턴스마다 독립 물리 랙 분산 | 동시 하드웨어 장애 최소화 | AZ당 최대 7대 — 소규모 핵심 HA 노드 |
| **Partition** | 최대 7개 파티션별 독립 랙 격리 | 수백 대 규모에서 장애 반경 격리 | 파티션 인식 앱 — Kafka, Cassandra, HBase |

---

## 5. Auto Scaling과 Launch Template

### 5.1 Launch Template과 Auto Scaling Group 구성

Auto Scaling Group(ASG)은 트래픽 변화와 인스턴스 장애에 맞춰 EC2 대수를 자동 조절한다.
예전 Launch Configuration은 신규 생성이 중단했으므로 반드시 **Launch Template**을 쓴다.

Launch Template에는 AMI ID, 인스턴스 타입, 보안 그룹, IAM 인스턴스 프로파일, IMDSv2 강제 옵션, EBS `gp3` 암호화 설정을 버전별로 관리한다.
ASG를 운영할 때 챙겨야 할 핵심 설정은 네 가지다.

- **다중 AZ 분산**: 최소 2~3개 프라이빗 서브넷을 지정해 AZ 간 균형을 맞춘다.
- **헬스 체크 유형 `ELB` 활성화**: 기본 `EC2` 헬스 체크는 OS 부팅만 보므로, 애플리케이션 응답 실패까지 감지하려면 `ELB` 헬스 체크를 켠다.
- **Mixed Instances Policy**: 기본 용량은 On-Demand로 확보하고, 초과 트래픽은 여러 Spot 인스턴스 패밀리(`m8g.large`, `m7g.large`, `m7i.large`)로 분산해 Spot 중단 위험을 줄인다.
- **Instance Refresh**: Golden AMI나 보안 패치를 적용할 때 무중단 롤링 교체를 자동 수행한다.

### 5.2 스케일링 정책과 Warm Pool

| 정책 유형 | 동작 방식 | 권장 용도 |
|----------|----------|----------|
| **Target Tracking** | 지정 목표치(예: 평균 CPU 50% 또는 ALB 타깃당 요청 수) 유지 | 대부분 웹·API 서비스의 기본 선택 |
| **Step Scaling** | CloudWatch 알람 임계치 구간별로 추가 대수를 다르게 지정 | 급격한 스파이크에 단계별 세밀 대응 |
| **Scheduled Scaling** | 정해진 시각에 미리 최소·희망 용량 조정 | 출근 시간·정기 프로모션 같은 예측 가능한 트래픽 |
| **Predictive Scaling** | 최근 14일 메트릭을 머신러닝으로 분석해 선제 확장 | 주기적 일간·주간 패턴이 뚜렷한 서비스 |

JVM 기반 Spring Boot 애플리케이션처럼 부팅과 워밍업에 1~2분이 걸리는 서비스는 **Warm Pool**을 활용한다.
사전에 부팅·초기화를 마친 인스턴스를 `Stopped` 또는 `Hibernated` 상태로 대기시켜 두면 스케일 아웃 시 수십 초 안에 트래픽을 받는다.

```bash
aws autoscaling put-warm-pool \
  --auto-scaling-group-name <asg-name> \
  --pool-state Stopped \
  --min-size 2 \
  --max-group-prepared-capacity 10
```

- `--pool-state Stopped`: 대기 중 컴퓨팅 비용 없이 EBS 비용만 내면서 빠르게 기동한다.
- `--min-size 2`: 항상 2대의 초기화 완료 인스턴스를 풀에 유지한다.

---

## 6. 보안과 비용 최적화

### 6.1 EC2 보안 필수 5가지

운영 EC2에서 보안 사고를 막는 기준선은 다섯 가지로 요약한다.

1. <strong>IAM Instance Profile 최소 권한 적용</strong>: 액세스 키(`AWS_ACCESS_KEY_ID`)를 서버 파일이나 환경 변수에 저장하지 않는다.
   인스턴스 프로파일로 임시 자격 증명을 자동 로테이션하고 필요한 리소스 ARN만 허용하며, 심화 설계는 [AWS Credential & Federation 심화 가이드](/blog/aws-credential-federation-deep-dive)를 참고한다.
2. **IMDSv2 강제**: 토큰 없는 HTTP GET으로 메타데이터를 읽던 IMDSv1은 SSRF 취약점에 노출한다. 신규 인스턴스와 Launch Template 모두 `HttpTokens=required`를 강제하고, 컨테이너 환경이 아니라면 `HttpPutResponseHopLimit=1`로 제한한다.
3. **SSH 포트 22 차단과 SSM Session Manager 사용**: 퍼블릭 IP와 키 페어 관리 없이 IAM 권한으로 셸에 접속하고, 모든 세션 명령을 CloudTrail과 CloudWatch Logs에 감사 기록으로 남긴다.
4. **EBS 기본 암호화와 Secrets Manager 분리**: 리전 단위 EBS 기본 암호화를 켜고, DB 비밀번호나 외부 API 키는 User Data 평문 대신 Secrets Manager나 Parameter Store(`SecureString`)에서 런타임에 조회한다.
5. **VPC Flow Logs와 보안 그룹 최소화**: 인바운드 포트는 ALB 보안 그룹 ID만 허용하고, VPC Flow Logs를 활성화해 비정상 아웃바운드 통신을 탐지한다.

```bash
aws ec2 modify-instance-metadata-options \
  --instance-id <instance-id> \
  --http-tokens required \
  --http-put-response-hop-limit 1 \
  --http-endpoint enabled
```

- `--http-tokens required`: IMDSv2 토큰 요청(`PUT`) 없이는 메타데이터 조회를 거부한다.
- 컨테이너 내부 프로세스(ECS/EKS)가 호스트 IMDS에 접근해야 하면 홉 제한을 `2`로 두되, 가능하면 EKS Pod Identity나 IRSA로 대체한다.

SSM Session Manager로 인스턴스에 접속하는 명령은 한 줄이다.

```bash
aws ssm start-session --target <instance-id>
```

- 인스턴스에 `AmazonSSMManagedInstanceCore` 정책을 붙인 IAM 역할이 있어야 하며, 프라이빗 서브넷이라면 NAT 게이트웨이 또는 SSM VPC 엔드포인트 3종(`ssm`, `ssmmessages`, `ec2messages`) 경로가 열려 있어야 한다.

### 6.2 구매 옵션과 Right Sizing

EC2 비용 최적화는 아래 세 단계를 순서대로 밟아야 약정 낭비를 피한다.

1. <strong>인스턴스 적정화(Right Sizing)</strong>: 과잉 할당한 vCPU·메모리를 먼저 줄인다.
2. <strong>Graviton 전환</strong>: ARM64 호환 서비스부터 최신 세대로 옮겨 단가를 낮춘다.
3. <strong>약정·Spot 적용</strong>: 줄어든 기준 용량에 Compute Savings Plans와 Spot을 얹는다.

| 구매 옵션 | 최대 할인율 | 약정·제약 | 권장 대상 |
|----------|------------|----------|----------|
| **On-Demand** | 0% | 약정 없음, 초 단위 과금 | 단기 테스트, 변동 폭이 큰 신규 서비스 |
| **Compute Savings Plans** | 최대 66% | 1년 또는 3년 시간당 금액 약정 (패밀리·리전·Fargate·Lambda 자유 이동) | 대부분 운영 서버의 기본 약정 수단 |
| **EC2 Instance Savings Plans** | 최대 72% | 특정 리전·인스턴스 패밀리 고정 (크기·OS·아키텍처 변경 가능) | 장기 고정 워크로드 |
| **Spot Instances** | 최대 90% | 2분 사전 알림 후 AWS가 회수 가능 | 상태가 없는 배치, CI 러너, ASG 초과 트래픽 |

Spot 인스턴스를 운영에 섞을 때는 인스턴스 내부에서 2분 중단 알림을 감지하거나 EventBridge `EC2 Spot Instance Interruption Warning` 이벤트로 graceful shutdown을 실행한다.

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

- 정상 실행 중에는 HTTP 404를 반환하고, 회수 2분 전이 되면 중단 시각과 액션(`terminate` 또는 `stop`) JSON을 반환한다.
- AWS **Compute Optimizer**를 무료로 켜 두면 최근 14일 CloudWatch 지표를 바탕으로 과잉 프로비저닝 인스턴스와 Graviton 전환 절감액을 자동 제안한다.

---

## 7. 모니터링과 장애 트러블슈팅

### 7.1 CloudWatch 기본 메트릭과 CloudWatch Agent

CloudWatch 기본 메트릭(5분 간격, 무료)은 하이퍼바이저가 바깥에서 관측하는 지표만 수집한다.
운영 장애의 단골 원인인 **메모리 사용률**과 **디스크 잔여 용량**은 하이퍼바이저가 알 수 없으므로 **CloudWatch Agent**를 반드시 설치한다.

| 수집 주체 | 주요 메트릭 | 핵심 알람 기준 |
|----------|-----------|--------------|
| **CloudWatch 기본** | `CPUUtilization`, `NetworkIn/Out`, `StatusCheckFailed`, `CPUCreditBalance`(T 시리즈) | CPU 80% 이상 10분 지속, `StatusCheckFailed_System >= 1` |
| **CloudWatch Agent** | `mem_used_percent`, `disk_used_percent`, `swap_used_percent` | 메모리 85% 이상, 루트·데이터 디스크 80% 이상 |

하드웨어 장애로 시스템 상태 체크(`StatusCheckFailed_System`)가 실패할 때 인스턴스를 자동 복구하도록 CloudWatch 알람 액션을 걸어 두면 심야 장애 대응 부담을 크게 줄인다.
단, Auto Scaling Group 소속 인스턴스는 ASG가 새 인스턴스로 자동 교체하므로 별도 EC2 Auto-Recovery 액션을 중복 설정하지 않는다.

```bash
sudo dnf install -y amazon-cloudwatch-agent
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s -c ssm:<ssm-parameter-name>
```

- `-c ssm:<ssm-parameter-name>`: Parameter Store에 저장한 공통 에이전트 설정 JSON을 모든 EC2에 일괄 배포한다.

### 7.2 운영 장애 진단 치트시트

운영 중 자주 마주치는 EC2 장애 다섯 가지를 증상별 확인 순서로 정리했다.

| 장애 유형 | 1차 확인 지점 | 대표 원인 |
|----------|-------------|----------|
| **접속 불가 (SSM / SSH)** | 인스턴스 상태 체크, IAM 역할·VPC 엔드포인트, 보안 그룹 | SSM 에이전트 미기동, 퍼블릭 라우팅 누락, 인바운드 차단 |
| **디스크 용량 부족** | `df -h`, `df -i`(inode), 로그 디렉터리 크기 | 로그 로테이션 누락, 삭제했지만 프로세스가 잡은 열린 파일(`lsof +L1`) |
| **CPU 100% 급증** | `top -H`, `CPUCreditBalance` (T 시리즈) | 무한 루프, JVM Full GC 폭주, T 시리즈 크레딧 소진 |
| **메모리 부족 / 프로세스 종료** | `free -h`, `dmesg -T \| grep -i oom` | 컨테이너·JVM 힙 과다 할당으로 Linux OOM Killer 발동 |
| **네트워크 타임아웃** | `ss -tulpn`, VPC Flow Logs, 보안 그룹 아웃바운드 | 보안 그룹 차단, NACL 임시 포트(1024~65535) 누락, DNS 해석 지연 |

<details>
<summary>더 자세히: 장애 상황별 즉시 실행 진단 명령</summary>

<strong>인스턴스 상태와 콘솔 로그 확인 (로컬 AWS CLI)</strong>

```bash
aws ec2 describe-instance-status --instance-ids <instance-id>
aws ec2 get-console-output --instance-id <instance-id> --latest
```

<strong>디스크·열린 삭제 파일·로그 점검 (인스턴스 내부)</strong>

```bash
df -h
df -i
sudo lsof +L1
sudo journalctl --vacuum-time=7d
```

<strong>CPU·메모리·OOM Killer·포트 점검 (인스턴스 내부)</strong>

```bash
ps aux --sort=-%cpu | head -n 10
ps aux --sort=-%mem | head -n 10
sudo dmesg -T | grep -i -E "oom|killed process"
ss -tulpn
```

- `lsof +L1`은 이미 삭제했지만 실행 중인 프로세스가 파일 디스크립터를 붙잡고 있어 용량이 돌아오지 않는 파일을 찾는다.
- `aws ec2 get-console-output`은 SSH와 SSM 접속이 모두 막혔을 때 커널 패닉이나 `/etc/fstab` 마운트 오류를 확인하는 가장 빠른 수단이다.

</details>

---

## 정리

EC2 운영 성숙도는 새 기능을 많이 붙이는 데서 나오지 않는다.
아래 여섯 가지 기본 기준을 일관되게 지키는 팀이 장애와 비용을 모두 통제한다.

- **아키텍처 (1절)**: 운영 서버는 최소 2개 AZ에 분산하고, OS는 Amazon Linux 2023 또는 Ubuntu 24.04 LTS 기반 Golden AMI를 표준으로 삼는다.
- **인스턴스 선택 (2절)**: ARM64 호환 서비스는 Graviton4(`m8g`, `c8g`, `r8g`)를 우선 검토하고, 상시 부하가 있는 운영 워크로드에는 T 시리즈를 쓰지 않는다.
- **스토리지·백업 (3절)**: EBS 기본값은 `gp3`와 리전 단위 기본 암호화로 맞추고, Recycle Bin과 AWS Backup 또는 DLM으로 복구 체계를 자동화한다.
- **네트워크·확장 (4~5절)**: 인스턴스를 프라이빗 서브넷에 두고 ALB + Launch Template + Auto Scaling Group(ELB 헬스 체크)으로 확장성과 자가 치유를 확보한다.
- **보안·비용 (6절)**: IMDSv2 강제, SSM Session Manager, IAM 최소 권한을 기본으로 깔고, Right Sizing 이후 Compute Savings Plans와 Spot 혼합 구성을 적용한다.
- **관측·진단 (7절)**: CloudWatch Agent로 메모리·디스크 메트릭을 수집하고, 콘솔 로그와 `dmesg`·`lsof` 진단 절차를 런북에 문서화한다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **AMI (Amazon Machine Image)** | EC2 인스턴스 실행에 필요한 OS, 애플리케이션, 블록 디바이스 매핑을 묶은 템플릿 |
| **AZ ID** | 계정마다 달라지는 AZ 이름(`ap-northeast-2a`)과 달리 물리 데이터센터를 일관되게 가리키는 고유 식별자(`apne2-az1`) |
| **EBS (Elastic Block Store)** | 인스턴스 중지 후에도 데이터를 보존하는 네트워크 연결 블록 스토리지 |
| **ENA (Elastic Network Adapter)** | Nitro 기반 EC2에서 최대 100~200Gbps 대역폭을 지원하는 고성능 네트워크 인터페이스 |
| **IMDSv2** | 세션 토큰(`PUT` 요청)을 요구해 SSRF 공격으로부터 메타데이터를 보호하는 인스턴스 메타데이터 서비스 v2 |
| **Nitro System** | 가상화·스토리지·네트워크·보안 처리를 전용 하드웨어로 분리해 베어메탈에 가까운 성능을 내는 AWS 기반 플랫폼 |
| **SSM Session Manager** | SSH 포트와 퍼블릭 IP 없이 IAM 인증과 감사 로그 기반으로 EC2 셸에 접속하는 관리형 서비스 |

### 관련 글과 공식 참고 자료

- [AWS Private EC2 구축 가이드 1편](/blog/aws-private-ec2-guide-1) — 프라이빗 서브넷 EC2 배치와 아웃바운드 통신 설계
- [AWS VPC & Edge Routing 가이드 0편](/blog/aws-vpc-edge-routing-guide-0) — VPC 라우팅과 엣지 트래픽 구조
- [AWS Bastion Host 가이드](/blog/aws-bastion-host-guide) — 전통 Bastion과 SSM Session Manager 운영 비교
- [AWS CLI 리소스 관리 가이드](/blog/aws-cli-resource-guide) — EC2·EBS·VPC 리소스 일괄 조회와 운영 자동화
- [AWS 데이터베이스 선택 가이드](/blog/aws-database-selection-guide) — EC2 자체 설치 DB와 RDS·Aurora·DynamoDB 선택 기준
- [AWS EC2 공식 문서](https://docs.aws.amazon.com/ec2/)
- [AWS EC2 인스턴스 타입](https://aws.amazon.com/ec2/instance-types/)
- [Amazon EBS 볼륨 타입](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volume-types.html)
- [AWS Compute Optimizer 문서](https://docs.aws.amazon.com/compute-optimizer/)
