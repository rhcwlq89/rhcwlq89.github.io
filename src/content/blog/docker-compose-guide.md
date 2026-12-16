---
title: "Docker Compose 작성 가이드 — services/networks/volumes 멘탈 모델, depends_on의 진짜 의미, 그리고 실전 함정"
description: "Compose를 처음 쓰면서 'docker run을 줄세우는 .sh와 뭐가 다른지', 'depends_on을 걸었는데 왜 앱이 DB보다 먼저 죽는지' 헷갈리는 주니어를 위한 가이드. services/networks/volumes의 멘탈 모델부터 healthcheck와 condition: service_healthy의 실제 동작, dev/prod 분리 전략, macOS bind mount 성능까지 한 번에 정리한다."
pubDate: 2026-01-07T10:00:00+09:00
updatedDate: 2026-12-17T02:30:00+09:00
tags:
  - Docker
  - Docker Compose
  - DevOps
  - Container
  - Infrastructure
heroImage: "../../assets/DockerComposeGuide.png"
---

## 서론

"로컬에서 Spring Boot 띄우려면 MySQL부터 켜고, Redis도 켜고, 앱 빌드하고, 환경 변수 export하고…" — 이 과정은 결국 `start-local.sh`로 끝난다. 다음 사람한테 넘겨주면 또 디버깅을 시작한다.

Docker Compose는 그 `.sh`를 <strong>선언형 YAML</strong>로 바꾸는 도구다. 어떤 컨테이너가 어떤 네트워크에 속하고, 어떤 볼륨을 쓰고, 어떤 순서로 떠야 하는지를 한 파일에 적어두면 `docker compose up -d` 한 줄로 끝난다.

이 글은 Compose를 처음 쓰는 주니어, 또는 `services`·`networks`·`volumes`가 정확히 뭔지 모른 채 예제만 따라 쳐온 개발자를 대상으로 한다. 다 읽고 나면 <strong>왜 그렇게 써야 하는지</strong>와 함께, `depends_on`만 걸고 안심하다가 앱이 DB보다 먼저 죽는 실전 함정까지 잡을 수 있다.

한 가지 전제를 먼저 짚고 간다. Compose의 주력 용도는 <strong>로컬 개발, 자동화 통합 테스트, 셀프호스팅 배포 패키징</strong>이다. 실제 트래픽을 받는 SaaS 운영 배포는 <strong>Kubernetes(EKS/GKE) 또는 ECS</strong>의 영역이다.

Compose는 단일 호스트 오케스트레이터라 롤링 배포·오토스케일링·시크릿 관리 기능이 없다. 이 글의 "prod" 예시는 CI 환경, 오픈소스 셀프호스팅 패키지, 온프레미스 단일 호스트, 개인 VPS 범위 안에서만 유효하다.

---

## TL;DR

- <strong>Compose는 SaaS 운영용 도구가 아니다.</strong> 주력은 로컬 개발·자동화 테스트·셀프호스팅 배포 패키징이고, 실제 트래픽을 받는 운영은 Kubernetes나 ECS의 영역이다.
- <strong>Compose의 본질</strong>은 `docker run` 명령 줄세우기를 YAML 선언으로 바꾸고, 같은 프로젝트의 컨테이너를 <strong>같은 네트워크와 같은 라이프사이클</strong>로 묶는 데 있다.
- <strong>`services` / `networks` / `volumes`</strong>가 최상위 키 3대장이다. 한 파일 안의 서비스는 자동으로 같은 네트워크에 합류해 <strong>서비스명만으로 서로를 찾는다</strong>.
- <strong>`depends_on`만 걸면 시작 순서만 보장한다.</strong> "DB가 쿼리를 받을 준비를 마쳤다"는 보장이 아니다. `condition: service_healthy`와 `healthcheck`를 함께 걸어야 진짜 의존성을 표현한다.
- <strong>dev와 prod를 한 파일에 욱여넣지 않는다.</strong> 베이스와 오버라이드(`-f` 합치기) 또는 `profiles`로 분리한다. 핫 리로드용 바인드 마운트는 dev에만, 리소스 제한은 prod에만 둔다.
- <strong>실전 함정 4개</strong>는 `.env` Git 커밋, macOS 바인드 마운트 I/O 비용, 무한히 커지는 컨테이너 로그, 리소스 제한 누락이다. Compose v2는 `version:` 필드를 무시한다.

---

## 1. Compose가 풀어주는 문제

### 1.1 `docker run` 줄세우기의 한계

같은 환경을 `docker run`만으로 띄우면 명령이 이렇게 길어진다.

```bash
docker network create app-net
docker volume create mysql-data

docker run -d --name mysql --network app-net \
  -e MYSQL_ROOT_PASSWORD=rootpw -e MYSQL_DATABASE=mydb \
  -v mysql-data:/var/lib/mysql mysql:8.4

docker run -d --name redis --network app-net redis:7-alpine

docker run -d --name app --network app-net -p 8080:8080 \
  -e SPRING_DATASOURCE_URL=jdbc:mysql://mysql:3306/mydb \
  -e SPRING_DATA_REDIS_HOST=redis myapp:latest
```

문제는 명령이 길어서가 아니다. <strong>이 상태가 어디에 남아 있느냐</strong>가 문제다. 누가 어떤 순서로 무엇을 띄웠고 어떤 환경 변수를 넘겼는지가 셸 히스토리에만 남는다. 다음 사람은 처음부터 디버깅한다.

### 1.2 같은 구성을 Compose로

위 구성을 `compose.yaml`로 옮기면 한 파일에 들어온다.

```yaml
services:
  mysql:
    image: mysql:8.4
    environment:
      MYSQL_ROOT_PASSWORD: rootpw
      MYSQL_DATABASE: mydb
    volumes:
      - mysql-data:/var/lib/mysql

  redis:
    image: redis:7-alpine

  app:
    image: myapp:latest
    ports: ["8080:8080"]
    environment:
      SPRING_DATASOURCE_URL: jdbc:mysql://mysql:3306/mydb
      SPRING_DATA_REDIS_HOST: redis
    depends_on: [mysql, redis]

volumes:
  mysql-data:
```

이 파일 하나로 다섯 가지가 동시에 해결한다.

- <strong>네트워크 자동 생성</strong> — Compose가 같은 파일의 서비스를 자동으로 한 네트워크에 묶는다. `docker network create`를 따로 치지 않는다.
- <strong>서비스명 = DNS</strong> — `app` 컨테이너에서 `mysql:3306`으로 바로 접속한다. `--link`나 IP 하드코딩이 필요 없다.
- <strong>프로젝트 단위 라이프사이클</strong> — `docker compose down` 한 번으로 컨테이너와 네트워크를 함께 정리한다.
- <strong>선언이 곧 문서</strong> — `compose.yaml`만 보면 누구든 같은 환경을 재현한다.
- <strong>diff 친화적</strong> — Git에 올려두고 PR로 변경 이력을 검토한다.

### 1.3 참고: Compose v1(`docker-compose`) vs v2(`docker compose`)

명령어 표기가 두 가지로 갈리는 이유가 있다.

| 구분 | v1 | v2 |
| --- | --- | --- |
| 호출 | `docker-compose` (하이픈) | `docker compose` (공백) |
| 구현 | Python 별도 바이너리 | Docker CLI 플러그인 (Go) |
| 상태 | 2023년 지원 종료(EOL) | 현재 표준 |
| `version:` 필드 | 스키마 구분용 | <strong>무시함</strong> |
| 권장 파일명 | `docker-compose.yml` | <strong>`compose.yaml`</strong> (`docker-compose.yml` 하위 호환) |

새로 작성하는 파일은 <strong>v2 기준</strong>으로 쓴다. `version: "3.8"`은 v1 시절의 스키마 호환성 표식이라 v2는 무시한다.

Compose Spec 공식 권장 파일명은 `compose.yaml`이며, 기존 `docker-compose.yml`도 하위 호환으로 읽는다. 오래된 글을 따라 치다가 `docker-compose: command not found` 에러를 만나면 공백 버전(`docker compose`)을 쓰면 해결한다.

---

## 2. services — 컨테이너 정의의 핵심

`services` 아래의 항목 하나가 컨테이너 하나(또는 `replicas`만큼의 컨테이너 집합)를 정의한다.

### 2.1 image vs build — 두 가지 출발점

| 방식 | 언제 쓰나 | 예 |
| --- | --- | --- |
| `image:` | 외부 이미지를 그대로 쓸 때 (DB, 캐시, 메시지 브로커) | `image: mysql:8.4` |
| `build:` | 현재 프로젝트 코드로 이미지를 만들 때 | `build: .` |
| 둘 다 | 빌드한 이미지에 특정 태그를 붙여 캐시·재사용할 때 | `image: myapp:dev` + `build: .` |

```yaml
services:
  app:
    image: myapp:dev
    build:
      context: .
      dockerfile: Dockerfile
      args:
        JAR_FILE: build/libs/*.jar
      target: runtime
```

- <strong>`image`</strong> — 빌드 결과물에 붙일 태그를 지정한다.
- <strong>`context` / `dockerfile`</strong> — `Dockerfile`이 위치한 경로와 파일명이다. 기본값이 `Dockerfile`이라 보통 생략한다.
- <strong>`target`</strong> — 멀티스테이지 빌드에서 최종 산출물로 쓸 스테이지를 고른다.

### 2.2 자주 쓰는 옵션 한눈에

| 옵션 | 역할 | 메모 |
| --- | --- | --- |
| `container_name` | 컨테이너 이름 고정 | 보통 빼는 편이 낫다. 이름 충돌로 scale 불가 |
| `restart` | 종료 시 정책 | `no` / `always` / `on-failure` / `unless-stopped` |
| `ports` | 호스트:컨테이너 포트 매핑 | 외부 접근이 필요할 때만 지정 |
| `expose` | 같은 네트워크에만 포트 공개 | 호스트에는 매핑하지 않음 |
| `environment` | 컨테이너 환경 변수 | 리스트·맵 둘 다 가능 (2.4절) |
| `env_file` | `.env` 파일에서 변수 로드 | 비밀값 분리에 유용 |
| `volumes` | 볼륨·마운트 연결 | 3절 참고 |
| `depends_on` | 시작 순서·헬스 게이트 | 5절 참고 |
| `command` | `CMD` 덮어쓰기 | Dockerfile의 `CMD`를 교체 |
| `entrypoint` | `ENTRYPOINT` 덮어쓰기 | 디버깅용으로 자주 사용 |
| `healthcheck` | 헬스 판정 규칙 | 5절 참고 |

> <strong>참고</strong>:
> `container_name`을 고정하면 한 호스트에 같은 이름의 컨테이너를 두 개 띄울 수 없다.
> `docker compose up --scale app=3`을 실행하거나 같은 머신에서 두 환경을 동시에 돌리면 곧바로 충돌한다.
> 디버깅 편의 목적이 아니라면 빼두는 편이 안전하다.

### 2.3 환경 변수 4가지 방식

같은 환경 변수를 넘기는 방법이 네 가지라 자주 헷갈린다. 기준은 단순하다. <strong>비밀값은 `.env`나 시크릿 매니저에 두고, 일반 설정은 `environment`에 둔다.</strong>

```yaml
services:
  app:
    image: myapp:${APP_VERSION:-latest}
    ports:
      - "${APP_PORT:-8080}:8080"
    environment:
      SPRING_PROFILES_ACTIVE: local
      DB_HOST: mysql
    env_file:
      - .env
      - .env.local
```

네 가지 방식의 차이는 "어디서 언제 읽느냐"로 갈린다.

1. <strong>인라인 맵(`environment:`)</strong> — 키와 값을 바로 적는다. 가장 명확하다.
2. <strong>인라인 리스트(`environment:`)</strong> — `- KEY=VALUE` 꼴로 적는다(2.4절).
3. <strong>파일 분리(`env_file:`)</strong> — `.env`, `.env.local` 같은 파일의 값을 컨테이너 안에 주입한다.
4. <strong>변수 치환(`${VAR:-default}`)</strong> — Compose가 파일을 파싱할 때 호스트 셸과 같은 디렉터리의 `.env`에서 값을 채운다.

1~3번은 <strong>컨테이너 내부 환경 변수</strong>를 설정하고, 4번은 <strong>YAML 파일 자체의 문자열</strong>을 치환한다. 이 둘을 구분하면 환경 변수 디버깅이 훨씬 빨라진다.

### 2.4 참고: `environment`의 리스트 vs 맵

같은 결과를 만드는 두 표기에는 실무상 차이가 있다.

```yaml
environment:
  - DB_HOST=mysql
  - JAVA_TOOL_OPTIONS=-Xms256m -Xmx512m
```

```yaml
environment:
  DB_HOST: mysql
  JAVA_TOOL_OPTIONS: "-Xms256m -Xmx512m"
```

- <strong>맵 표기</strong> — 키와 값을 분리해 IDE 자동완성·정렬·diff가 깔끔하다.
- <strong>리스트 표기</strong> — 값 안에 `=`가 들어가도 문제없고, `- HOME`처럼 키만 적어 호스트 셸 변수를 그대로 전달한다.

기본은 맵으로 쓰고, 호스트 변수 패스스루가 필요할 때만 리스트를 고른다.

---

## 3. volumes — 영속성과 마운트 모드

컨테이너를 삭제하면 내부 디스크도 함께 사라진다. DB 데이터, 로그, 핫 리로드 대상 소스코드처럼 컨테이너 수명과 무관하게 남겨야 하는 파일은 볼륨으로 분리한다.

### 3.1 Named Volume vs Bind Mount

| 종류 | 저장 위치 | 장점 | 단점 | 용도 |
| --- | --- | --- | --- | --- |
| Named Volume | Docker 관리 영역 (`/var/lib/docker/volumes/...`) | 이식성, 권한 자동 처리 | 호스트에서 직접 편집 불편 | DB 데이터 디렉터리 |
| Bind Mount | 호스트 임의 경로 | 호스트 파일을 그대로 공유 | OS별 권한·성능 이슈 | 소스코드 핫 리로드, 설정 파일 |

```yaml
services:
  mysql:
    image: mysql:8.4
    volumes:
      - mysql-data:/var/lib/mysql

  app:
    build: .
    volumes:
      - ./src:/app/src
      - ./config:/app/config:ro

volumes:
  mysql-data:
```

- <strong>`mysql-data:/var/lib/mysql`</strong> — Named Volume을 연결한다. 최상위 `volumes:`에 이름을 선언해야 한다.
- <strong>`./src:/app/src`</strong> — 호스트 경로를 컨테이너에 Bind Mount한다.
- <strong>`./config:/app/config:ro`</strong> — `:ro`를 붙여 읽기 전용으로 마운트한다.

### 3.2 Long Syntax — 세부 옵션이 필요할 때

짧은 표기로 표현할 수 없는 옵션이 필요하면 long syntax를 쓴다.

```yaml
services:
  app:
    volumes:
      - type: volume
        source: mysql-data
        target: /var/lib/mysql
      - type: bind
        source: ./logs
        target: /app/logs
        read_only: false
        bind:
          create_host_path: true
```

`create_host_path: true`를 켜면 호스트에 `./logs` 디렉터리가 없을 때 Docker가 자동으로 만든다.

### 3.3 참고: macOS/Windows에서 Bind Mount가 느린 이유

macOS와 Windows의 Docker Desktop은 컨테이너를 <strong>경량 VM 안</strong>에서 실행한다. 호스트의 `./src`는 그 VM 경계를 넘어가는 공유 파일시스템이라 매 읽기·쓰기마다 호환 레이어를 거친다. `node_modules`처럼 작은 파일이 수만 개인 디렉터리는 이 비용이 빌드와 기동 시간에 그대로 쌓인다.

대응 방법은 세 가지다.

- <strong>마운트 범위를 줄인다</strong> — 빌드 산출물과 의존성 디렉터리는 Named Volume으로 빼고, 소스코드만 Bind Mount한다.
- <strong>VirtioFS 백엔드를 유지한다</strong> — 최신 Docker Desktop과 OrbStack은 VirtioFS가 기본이며 이전보다 성능이 크게 개선됐다. 옛 글에 나오는 `:cached`·`:delegated` 옵션은 VirtioFS 전환 이후 지원이 끊겨 실제로 무시한다.
- <strong>`develop.watch`를 활용한다</strong> — Bind Mount 대신 파일 변경만 선택적으로 동기화·재빌드하는 Compose v2 내장 기능이다(`docker compose up --watch`).

```yaml
services:
  app:
    build: .
    develop:
      watch:
        - action: sync
          path: ./src
          target: /app/src
        - action: rebuild
          path: ./build.gradle
```

---

## 4. networks — 서비스 간 통신

### 4.1 기본 네트워크 — 따로 적지 않아도 Compose가 만든다

`networks:` 키를 생략해도 Compose는 프로젝트 단위로 <strong>기본 bridge 네트워크</strong>를 하나 만들고 모든 서비스를 연결한다. 그래서 `app`에서 `mysql:3306`으로 바로 접속한다.

```yaml
services:
  app:
    image: myapp
  mysql:
    image: mysql:8.4
```

### 4.2 커스텀 네트워크로 격리

DMZ와 내부망처럼 서비스 간 통신 범위를 분리할 때 커스텀 네트워크를 선언한다.

```mermaid
flowchart LR
    Internet([Internet])
    subgraph frontend["frontend network"]
        NGINX[nginx]
        APP[app]
    end
    subgraph backend["backend network"]
        APP2[app]
        DB[(mysql)]
    end
    Internet --> NGINX
    NGINX --> APP
    APP2 --> DB
```

`app`은 양쪽 네트워크에 다리를 걸치고, `nginx`는 `frontend`만, `mysql`은 `backend`만 본다.

```yaml
services:
  nginx:
    image: nginx
    networks: [frontend]

  app:
    image: myapp
    networks: [frontend, backend]

  mysql:
    image: mysql:8.4
    networks: [backend]

networks:
  frontend:
    driver: bridge
  backend:
    driver: bridge
```

### 4.3 외부 네트워크에 합류하기

다른 Compose 프로젝트가 이미 만들어둔 네트워크에 붙을 때는 `external: true`를 선언한다.

```yaml
networks:
  shared-net:
    external: true
```

`external: true`를 선언하면 Compose는 그 네트워크를 새로 만들지도, `down`할 때 지우지도 않는다. 공용 Redis 한 대를 여러 앱 프로젝트가 함께 쓰는 구성에 적합하다.

---

## 5. depends_on + healthcheck — 안정적인 시작 순서

Compose에서 실수가 가장 많이 나는 구간이다.

### 5.1 단순 `depends_on`은 "시작 순서"만 보장한다

```yaml
services:
  app:
    depends_on:
      - mysql
```

이 설정은 <strong>"`mysql` 컨테이너를 시작한 다음에 `app`을 시작한다"</strong>까지만 보장한다. MySQL이 초기화를 마치고 쿼리를 받을 준비를 끝냈다는 보장은 없다. 그래서 앱이 먼저 떠서 `Connection refused`로 죽고 재시작 루프에 빠진다.

### 5.2 `condition: service_healthy` — 헬스 게이트

DB가 실제로 쿼리를 받을 수 있을 때까지 기다리려면 `healthcheck`와 `condition: service_healthy`를 묶는다.

```yaml
services:
  app:
    depends_on:
      mysql:
        condition: service_healthy
      redis:
        condition: service_started

  mysql:
    image: mysql:8.4
    healthcheck:
      test: ["CMD-SHELL", "mysqladmin ping -h 127.0.0.1 -u root -p$$MYSQL_ROOT_PASSWORD --silent"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s
```

> <strong>주의 — MySQL `healthcheck`의 `-h 127.0.0.1`과 `$$`</strong>:
> `-h localhost`는 Unix 소켓을 타서 초기화 중 임시 서버에도 응답하므로 TCP 3306이 열리기 전에 `healthy`를 반환할 수 있다.
> `127.0.0.1`로 실제 TCP 접속을 확인한다.
> Compose 변수 치환을 피하기 위해 컨테이너 내부 환경 변수는 `$$`로 이스케이프한다.

```mermaid
sequenceDiagram
    participant C as Compose
    participant M as mysql
    participant H as healthcheck
    participant A as app
    C->>M: 1. start
    M->>M: 2. 부팅 (느림)
    loop interval=10s
      C->>H: 3. mysqladmin ping
      H-->>C: 4. unhealthy
    end
    H-->>C: 5. healthy
    C->>A: 6. start (이때서야)
    A->>M: 7. 첫 쿼리 — 성공
```

`condition`에 넣는 값은 세 가지다.

| 값 | 의미 |
| --- | --- |
| `service_started` | 컨테이너가 시작 상태에 들어가면 통과 (기본값과 동일) |
| `service_healthy` | `healthcheck`가 `healthy`를 반환할 때까지 대기 |
| `service_completed_successfully` | 일회성 컨테이너가 정상 종료할 때까지 대기 (예: DB 마이그레이션 러너) |

### 5.3 healthcheck 작성 요령

`healthcheck`의 타이밍 파라미터 네 개는 역할이 모두 다르다.

| 파라미터 | 의미 | 일반적인 값 |
| --- | --- | --- |
| `interval` | 검사 주기 | `10s` |
| `timeout` | 검사 1회당 허용 시간 | `5s` |
| `retries` | `unhealthy` 판정까지 연속 실패 횟수 | `5` |
| `start_period` | 기동 직후 실패를 세지 않는 유예 시간 | `30s` (DB는 더 길게) |

`start_period`를 빠뜨리는 경우가 많다. MySQL·PostgreSQL 첫 부팅은 초기화 스크립트까지 포함해 30~60초 걸리는 일이 흔하다. 유예 시간이 짧으면 멀쩡히 부팅 중인 컨테이너를 `unhealthy`로 판정한다.

### 5.4 참고: depends_on이 풀어주지 못하는 것 — 앱 레벨 재시도

`depends_on`과 `healthcheck`를 묶어도 두 가지 상황은 막지 못한다.

- <strong>운영 중 DB 재시작</strong> — 앱이 이미 뜬 상태에서 DB가 잠시 끊기면 `depends_on`은 다시 동작하지 않는다.
- <strong>Compose 바깥의 분산 환경</strong> — 컨테이너가 다른 호스트에 있으면 Compose는 그 의존성을 알지 못한다.

따라서 애플리케이션 코드에 <strong>커넥션 풀 재시도와 백오프</strong>(HikariCP `connectionTimeout`, Lettuce reconnect, Spring `@Retryable`)를 함께 둔다. Compose의 헬스 게이트는 <strong>기동 시점 한정</strong> 안전장치다.

---

## 6. 실전 예시 — Spring Boot + MySQL + Redis

1~5절 내용을 모두 합친 실행 가능한 구성이다.

<details>
<summary><strong>compose.yaml — 전체</strong></summary>

```yaml
services:
  app:
    image: myapp:dev
    build:
      context: .
      dockerfile: Dockerfile
    restart: unless-stopped
    ports:
      - "127.0.0.1:${APP_PORT:-8080}:8080"
    environment:
      SPRING_PROFILES_ACTIVE: local
      SPRING_DATASOURCE_URL: jdbc:mysql://mysql:3306/mydb?useSSL=false&allowPublicKeyRetrieval=true
      SPRING_DATASOURCE_USERNAME: ${DB_USER:-user}
      SPRING_DATASOURCE_PASSWORD: ${DB_PASSWORD:-password}
      SPRING_DATA_REDIS_HOST: redis
      SPRING_DATA_REDIS_PORT: 6379
    depends_on:
      mysql:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks: [app-network]

  mysql:
    image: mysql:8.4
    restart: unless-stopped
    environment:
      MYSQL_ROOT_PASSWORD: ${DB_ROOT_PASSWORD:-rootpassword}
      MYSQL_DATABASE: mydb
      MYSQL_USER: ${DB_USER:-user}
      MYSQL_PASSWORD: ${DB_PASSWORD:-password}
      TZ: Asia/Seoul
    volumes:
      - mysql-data:/var/lib/mysql
      - ./init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "mysqladmin ping -h 127.0.0.1 -u root -p$$MYSQL_ROOT_PASSWORD --silent"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s
    networks: [app-network]

  redis:
    image: redis:7-alpine
    restart: unless-stopped
    command: redis-server --appendonly yes
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks: [app-network]

networks:
  app-network:
    driver: bridge

volumes:
  mysql-data:
  redis-data:
```

</details>

<details>
<summary><strong>Dockerfile — 멀티스테이지 빌드</strong></summary>

```dockerfile
FROM eclipse-temurin:21-jdk AS builder
WORKDIR /app
COPY gradlew .
COPY gradle gradle
COPY build.gradle settings.gradle ./
RUN chmod +x ./gradlew && ./gradlew dependencies --no-daemon
COPY src src
RUN ./gradlew bootJar --no-daemon

FROM eclipse-temurin:21-jre AS runtime
WORKDIR /app
RUN addgroup --system app && adduser --system --ingroup app app
COPY --from=builder --chown=app:app /app/build/libs/*.jar app.jar
USER app
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "app.jar"]
```

</details>

> <strong>참고 — `init.sql` 최초 1회 함정 · 포트 바인딩 · Dockerfile 보안</strong>:
> - <strong>`init.sql`은 빈 볼륨 최초 기동 시 1회만 실행한다</strong> — 나중에 `init.sql`을 고쳐도 `down` 후 `up`만으로는 다시 실행하지 않는다. 초기화하려면 `docker compose down -v`로 볼륨을 비워야 한다.
> - <strong>로컬 포트는 `127.0.0.1:`에 바인딩한다</strong> — 호스트 IP를 생략하면 `0.0.0.0`에 열려 같은 네트워크에서 접근할 수 있다(Linux에서는 UFW 방화벽도 우회한다).
> - <strong>의존성 캐시 분리와 non-root `USER`를 지킨다</strong> — `src` 복사 전에 `dependencies`를 먼저 받아두면 소스 수정 시 재빌드가 빠르고, 런타임은 `root` 대신 전용 유저로 실행한다.

> <strong>핵심 — Spring Boot Graceful Shutdown과 `ENTRYPOINT`</strong>:
> 위 Dockerfile은 `ENTRYPOINT java -jar app.jar`(shell form) 대신 <strong>`ENTRYPOINT ["java", "-jar", "app.jar"]`(exec form)</strong>을 쓴다.
> - <strong>exec form (`["java", ...]`)</strong> — `java`가 직접 <strong>PID 1</strong>을 맡아 `docker compose stop`/`down`이 보내는 `SIGTERM`을 Spring Boot가 바로 받는다. 진행 중인 HTTP 요청을 정리하고 안전하게 종료한다.
> - <strong>shell form (`java ...` 또는 `sh -c "java ..."`)</strong> — `/bin/sh`가 PID 1을 맡아 `SIGTERM`을 자식 `java`에 넘기지 않는다. Docker가 10초 뒤 `SIGKILL`로 강제 종료해 처리 중인 요청이 끊긴다.
> - <strong>셸이 꼭 필요하다면 `exec`를 붙인다</strong> — 환경 변수 치환이 필요하면 `ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar app.jar"]`처럼 `exec`로 PID 1을 넘긴다. 가능하면 exec form과 `JAVA_TOOL_OPTIONS` 조합을 쓴다.
> - <strong>종료 대기 시간을 맞춘다</strong> — Spring Boot 3.4 이상은 graceful shutdown 30초 유예가 기본이다. Compose 기본값(10초)보다 길게 <strong>`stop_grace_period: 35s`</strong>로 맞춰 `SIGKILL`을 막는다.

> <strong>참고 — MySQL 8.4 LTS</strong>:
> MySQL 8.0은 2026년 4월 공식 지원이 끝났다.
> 현재 LTS인 `mysql:8.4`는 구형 `mysql_native_password`를 기본 비활성화하므로, `caching_sha2_password`를 지원하는 최신 JDBC 드라이버를 쓴다.

<details>
<summary><strong>.env — 비밀값 분리</strong></summary>

```properties
DB_ROOT_PASSWORD=rootpassword
DB_USER=user
DB_PASSWORD=password
APP_PORT=8080
```

</details>

> <strong>주의</strong>:
> `.env`는 반드시 `.gitignore`에 넣는다.
> 이 글의 예시값을 운영에 그대로 올리지 말고, 비밀값은 AWS Secrets Manager나 HashiCorp Vault 같은 시크릿 매니저로 분리한다.

---

## 7. 환경 분리 — dev와 prod를 한 파일에 욱여넣지 않기

> <strong>주의</strong>:
> 여기서 "prod"를 회사 SaaS 운영 환경으로 읽으면 안 된다.
> Compose v2는 단일 호스트 오케스트레이터라 멀티 노드 스케줄링, 롤링 배포, 오토스케일링, 시크릿 관리 기능이 모두 없다.
> 실제 트래픽을 받는 운영 배포는 <strong>Kubernetes(EKS/GKE) 또는 ECS</strong>의 영역이다.

Compose의 prod 패턴을 실무에서 정당하게 쓰는 자리는 다음 셋이다.

| 시나리오 | 예 |
| --- | --- |
| <strong>CI 통합 테스트 임시 환경</strong> | PR마다 실제 DB와 Redis를 띄워 풀 스택 테스트 |
| <strong>오픈소스 셀프호스팅 배포 패키징</strong> | Sentry·Mattermost·Plausible·GitLab Omnibus처럼 단일 서버 설치용 `compose.yaml` 제공 |
| <strong>온프레미스 단일 테넌트 · 홈랩 · 개인 VPS</strong> | 전체 스택이 실제로 한 서버에 들어가는 환경 |

아래 dev/prod 분리 패턴은 이 경계 안에서만 유효하다. 같은 YAML 안에 조건을 억지로 우겨 넣으면 금방 읽기 어려워진다. 표준 패턴은 두 가지다.

### 7.1 베이스 + 오버라이드 (`-f` 합치기)

개발 환경 실행:

```bash
docker compose -f compose.yaml -f compose.dev.yaml up -d
```

운영 환경 실행:

```bash
docker compose -f compose.yaml -f compose.prod.yaml up -d
```

같은 키가 겹치면 <strong>뒤에 오는 파일이 앞선 설정을 덮어쓴다</strong>(deep merge). 베이스(`compose.yaml`)에는 공통 설정만 두고, 오버라이드 파일에는 환경별 차이만 적는다.

<details>
<summary><strong>compose.dev.yaml — 개발 실행 + 디버그</strong></summary>

```yaml
services:
  app:
    build:
      target: builder
    command: ["./gradlew", "bootRun", "--no-daemon"]
    volumes:
      - ./src:/app/src
    environment:
      SPRING_PROFILES_ACTIVE: dev
      JAVA_TOOL_OPTIONS: "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005"
    ports:
      - "127.0.0.1:5005:5005"
```

- `target: builder`로 멀티스테이지의 빌더 스테이지를 사용한다.
- `127.0.0.1:5005:5005`로 원격 디버거 포트를 로컬 전용으로 연다.
- Java/Kotlin은 JS처럼 소스 마운트만으로 자동 재시작하지 않는다. `bootRun`과 `spring-boot-devtools`(IDE 자동 컴파일)를 묶거나, 3.3절의 `develop.watch`(`action: rebuild`)로 변경 시 재빌드한다.

</details>

<details>
<summary><strong>compose.prod.yaml — 리소스 제한, 고정 태그</strong></summary>

```yaml
services:
  app:
    image: myregistry/myapp:${TAG:-latest}
    build: !reset null
    restart: always
    stop_grace_period: 35s
    deploy:
      resources:
        limits:
          cpus: "2"
          memory: 2G
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

- `build: !reset null`로 베이스의 `build` 항목을 지우고 레지스트리에서 이미지를 pull한다.
- `stop_grace_period: 35s`로 Spring graceful shutdown 기본값(30초)보다 여유를 둔다.

</details>

### 7.2 Profiles — 같은 파일 안에서 토글

서비스에 `profiles:`를 붙이면 <strong>해당 프로파일을 켰을 때만</strong> 그 서비스를 실행한다. `profiles`가 없는 서비스(`mysql`)는 항상 뜬다.

```yaml
services:
  app-dev:
    build: .
    volumes: ["./src:/app/src"]
    profiles: [dev]

  app-prod:
    image: myapp:${TAG:-latest}
    profiles: [prod]

  mysql:
    image: mysql:8.4
```

```bash
docker compose --profile dev up -d
```

```bash
docker compose --profile prod up -d
```

| 패턴 | 적합한 상황 |
| --- | --- |
| `-f` 베이스 + 오버라이드 | 포트, 마운트, 빌드 타겟까지 차이가 많을 때 |
| `profiles` | 옵션 도구를 켤지 끌지 수준으로 차이가 작을 때 |
| `include` | 서비스가 커져 DB·모니터링·앱을 독립 파일로 모듈화할 때 |

> <strong>참고 — `include`로 파일 모듈화</strong>:
> Compose v2.20 이상에서는 최상위 `include:`로 다른 Compose 파일을 불러온다.
> 매번 `-f`를 붙이지 않고 `compose.db.yaml`처럼 도메인별로 쪼개 관리한다.

---

## 8. 운영에서 자주 마주치는 함정 4가지

기능 부족보다 운영 설정 누락이 장애를 훨씬 자주 만든다.

### 8.1 `.env` Git 커밋

`.env`는 처음에는 더미값이라 무심코 커밋하기 쉽다. 한 번 푸시하면 Git 히스토리에 영원히 남는다.

- <strong>`.gitignore` 등록</strong> — `.env`는 반드시 `.gitignore`에 추가한다.
- <strong>`.env.example` 공유</strong> — 팀원 공유용으로는 자리표시자만 채운 `.env.example`을 커밋한다.
- <strong>이미 커밋한 경우</strong> — 노출한 키를 먼저 폐기·재발급(회전)한 뒤 `git filter-repo`나 BFG로 히스토리를 정리한다.

> <strong>참고 — `git filter-repo`와 BFG</strong>:
> 둘 다 Git 과거 커밋에서 실수로 올린 파일(`.env`)이나 비밀 문자열을 일괄 삭제하는 도구다.
> 현재 Git 공식 권장 1순위는 `git filter-repo`이며, `BFG`(BFG Repo-Cleaner)는 짧은 명령(`bfg --delete-files .env`)으로 빠르게 지울 때 쓴다.
> 이미 푸시한 키는 히스토리를 지워도 외부에 노출한 상태이므로 <strong>키 폐기·재발급이 항상 먼저</strong>다.

### 8.2 macOS Bind Mount의 I/O 비용

3.3절에서 봤듯이 macOS는 Bind Mount 비용이 크다. 증상은 <strong>로컬에서만 비정상적으로 느린 빌드와 기동</strong>으로 나타난다. `node_modules`, `target/`, `.gradle/`처럼 호스트에서 직접 볼 필요 없는 디렉터리는 Named Volume으로 뺀다.

### 8.3 무한히 커지는 컨테이너 로그

기본 로그 드라이버(`json-file`)는 회전 옵션이 없으면 로그를 <strong>계속 쌓는다</strong>. 며칠 뒤 `/var/lib/docker`가 꽉 차서 호스트 디스크가 멈춘다.

```yaml
services:
  app:
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

단일 호스트 운영에서는 데몬 설정 파일(`/etc/docker/daemon.json`)에 같은 기본값을 박아두는 편이 안전하다.

### 8.4 리소스 제한 없는 컨테이너

`deploy.resources.limits`를 걸지 않으면 컨테이너 하나의 메모리 누수가 호스트 전체를 잠식한다. 특히 JVM은 컨테이너 안에서도 호스트 전체 메모리를 기준으로 힙을 잡으려 하는 경우가 있어 명시적 제한이 안전망 역할을 한다.

```yaml
services:
  app:
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1G
        reservations:
          cpus: "0.5"
          memory: 512M
```

> <strong>참고</strong>:
> `deploy:` 블록은 원래 Swarm용이지만, Compose v2 standalone(`docker compose up`)에서도 <strong>`resources.limits`와 `resources.reservations`는 적용한다</strong>.
> 반면 `replicas`·`update_config`·`placement`·`restart_policy`처럼 멀티 노드를 전제로 한 필드는 Swarm에서만 유효하고 standalone에서는 조용히 무시한다.
> standalone에서 재시작 정책이 필요하면 `restart_policy` 대신 서비스 레벨 `restart:`를 쓴다.

---

## 9. 자주 쓰는 명령어 치트시트

### 9.1 라이프사이클 · 빌드

| 명령어 | 역할 |
| --- | --- |
| `docker compose up -d` | 백그라운드 기동 |
| `docker compose up --watch` | 파일 변경 감지 후 자동 동기화·재빌드 |
| `docker compose up` | 포어그라운드 기동(로그 동시 출력) |
| `docker compose down` | 컨테이너와 네트워크 정리 |
| `docker compose down -v` | 컨테이너·네트워크·볼륨까지 삭제(데이터 주의) |
| `docker compose restart <service>` | 특정 서비스만 재시작 |
| `docker compose build` | 이미지 빌드 |
| `docker compose build --no-cache` | 캐시를 무시하고 새로 빌드 |
| `docker compose up -d --build` | 빌드 후 백그라운드 기동 |

### 9.2 관찰 · 접속

| 명령어 | 역할 |
| --- | --- |
| `docker compose ps` | 서비스 상태 조회 |
| `docker compose logs -f <service>` | 실시간 로그 추적 |
| `docker compose top` | 컨테이너 안 실행 프로세스 조회 |
| `docker compose config` | 최종 병합한 YAML 출력(디버깅 1순위) |
| `docker compose exec <service> /bin/sh` | 실행 중인 컨테이너 셸 접속 |
| `docker compose run --rm <service> <cmd>` | 일회성 명령 실행 후 컨테이너 삭제 |

> <strong>핵심</strong>:
> 설정이 의도대로 먹지 않을 때 가장 먼저 실행할 명령은 <strong>`docker compose config`</strong>다.
> 변수 치환, 파일 병합, 기본값까지 모두 반영한 "Compose가 실제로 읽는 YAML"을 출력한다.
> 환경 변수가 비었는지, 마운트 경로가 의도대로 풀렸는지 한눈에 확인한다.

---

## 정리

- <strong>Compose의 본질</strong> — `docker run` 줄세우기를 선언형 YAML로 바꾸고 컨테이너를 프로젝트 단위로 묶는다. 같은 파일의 서비스는 자동으로 한 네트워크에 합류해 서비스명으로 서로를 찾는다.
- <strong>최상위 키 3대장</strong> — `services`·`networks`·`volumes`의 멘탈 모델만 잡아도 대부분의 디버깅이 풀린다.
- <strong>`depends_on`과 `healthcheck`</strong> — `depends_on`만 걸면 시작 순서만 보장한다. DB 준비 완료를 기다리려면 `condition: service_healthy`, `healthcheck`, 30초 이상의 `start_period`를 함께 쓰고, 운영 중 끊김은 앱 레벨 재시도로 막는다.
- <strong>환경 분리</strong> — dev와 prod를 한 파일에 욱여넣지 않고 베이스 + 오버라이드나 `profiles`로 나눈다. 여기서 "prod"는 CI·셀프호스팅·단일 호스트 한정이며, SaaS 트래픽 운영은 Kubernetes나 ECS의 영역이다.
- <strong>실전 함정 4개</strong> — `.env` Git 커밋, macOS Bind Mount I/O 비용, 무한히 커지는 로그, 리소스 제한 누락을 먼저 챙긴다.

처음 쓰는 사람이라면 2~4절(`services`·`volumes`·`networks`)과 5절(`depends_on`)을 먼저 익히고, 7~8절(환경 분리와 실전 함정)은 필요할 때 다시 펴보면 충분하다. 문제가 생기면 `docker compose config`로 Compose가 실제 적용한 YAML부터 확인하는 습관을 들인다.

---

## 부록. 자주 나오는 옵션·약어 치트시트

| 항목 | 풀이 |
| --- | --- |
| Compose v2 | Docker CLI에 통합한 Go 구현. 명령은 `docker compose ...`이며 v1(`docker-compose`)은 지원 종료 |
| `services` | 실행할 컨테이너를 정의하는 최상위 키 |
| `networks` | 컨테이너 간 통신 네트워크 정의 |
| `volumes` | 영속 데이터 정의(Named Volume, Bind Mount, 외부 볼륨) |
| `depends_on` | 시작 순서와 헬스 게이트 선언 |
| `healthcheck` | 컨테이너 헬스 판정 규칙(`test` / `interval` / `timeout` / `retries` / `start_period`) |
| `restart` | 종료 시 재시작 정책(`no` / `always` / `on-failure` / `unless-stopped`) |
| `expose` vs `ports` | `expose`는 같은 네트워크에만 공개, `ports`는 호스트 포트에 매핑 |
| Named Volume | Docker가 관리하는 볼륨. 이식성과 권한 처리가 편하다 |
| Bind Mount | 호스트 임의 경로를 마운트하는 방식. 핫 리로드·설정 파일에 사용 |
| `.env` | Compose가 자동으로 읽는 변수 파일. Git 커밋 금지 |
| `${VAR:-default}` | Compose 파일 안 변수 치환 문법. 값이 없으면 기본값 적용 |
| `-f` 합치기 | 여러 Compose 파일을 deep merge하는 베이스 + 오버라이드 패턴 |
| `profiles` | 한 파일 안에서 서비스를 토글하는 기능(`--profile <name>`) |
| `deploy.resources` | CPU·메모리 제한과 예약. Compose v2 `up`에서도 적용 |
| `compose.yaml` | Compose Spec 공식 권장 파일명(`docker-compose.yml`은 하위 호환) |
| `develop.watch` | 파일 변경을 감지해 `sync`·`rebuild`를 자동 수행(`docker compose up --watch`) |
| `include` | 다른 Compose 파일을 모듈처럼 포함해 큰 구성을 분리하는 최상위 키 |
| `stop_grace_period` | `SIGTERM` 후 `SIGKILL`까지 대기 시간(기본 10초). Spring graceful shutdown 시간보다 길게 설정 |
