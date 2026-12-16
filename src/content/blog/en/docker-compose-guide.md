---
title: "Docker Compose Guide — services/networks/volumes Mental Model, What depends_on Actually Means, and Real-World Pitfalls"
description: "A guide for engineers who are new to Compose and unsure how it differs from a stack of docker run lines, or why their app crashes before the DB is ready even with depends_on. Covers the mental model behind services/networks/volumes, the real behavior of healthcheck and condition: service_healthy, dev/prod separation strategies, and macOS bind mount performance — all in one place."
pubDate: "2026-01-07T10:00:00+09:00"
updatedDate: "2026-12-17T02:30:00+09:00"
lang: en
tags: ["Docker", "Docker Compose", "DevOps", "Container", "Infrastructure"]
heroImage: "../../../assets/DockerComposeGuide.png"
---

## Introduction

"To run Spring Boot locally I need to start MySQL, then Redis, then build the app, then export the env vars…" — this dance ends in `start-local.sh`, which the next person on the team will inevitably break.

Docker Compose replaces that `.sh` with <strong>declarative YAML</strong>. You declare which containers belong to which networks, what volumes they use, and the order they should start in — then `docker compose up -d` does the rest.

This guide is for engineers who are new to Compose, or who have copy-pasted Compose files without knowing what `services`, `networks`, and `volumes` actually do. After reading it, you will know <strong>why</strong> things are written the way they are, and how to avoid classic traps — like trusting `depends_on` and watching your app crash before the DB is ready.

One disclaimer up front. Compose's primary uses are <strong>local development, automated integration testing, and self-hosted packaging</strong>. SaaS production deployments serving real traffic run on <strong>Kubernetes (EKS/GKE) or ECS</strong>. Compose is a single-host orchestrator with no rolling deploys, no autoscaling, and no first-class secrets. The "prod" examples in this post only apply inside that boundary — CI environments, open-source self-hosted distributions, on-prem single-host appliances, and personal VPSes.

---

## TL;DR

- <strong>Compose is not a SaaS production tool.</strong> Its domain is local development, automated tests, and self-hosted packaging; serving production traffic at scale belongs to Kubernetes or ECS.
- <strong>The point of Compose</strong> is replacing a sequence of `docker run` commands with a YAML declaration and binding containers in one project to a <strong>shared network and lifecycle</strong>.
- <strong>`services` / `networks` / `volumes`</strong> are the three top-level keys. Services in one file automatically join the same network and <strong>reach each other by service name</strong>.
- <strong>`depends_on` alone only guarantees start order.</strong> It does not guarantee the DB is ready to accept queries. Pair it with `condition: service_healthy` and a real `healthcheck` to express readiness.
- <strong>Do not cram dev and prod into one file.</strong> Split them with a base plus override files (`-f` merging) or `profiles`. Keep hot-reload bind mounts in dev only, and resource limits in prod only.
- <strong>Four real-world traps</strong>: committing `.env`, macOS bind mount I/O overhead, unbounded container logs, and missing resource limits. Compose v2 also ignores the legacy `version:` field.

---

## 1. What Compose Solves

### 1.1 The limits of stacked `docker run`

Spinning up the same setup with raw `docker run` looks like this:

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

The problem is not command length. The problem is that <strong>this state lives only in shell history</strong>. Who ran what, in what order, and with which env vars is never captured anywhere durable. The next teammate debugs from scratch.

### 1.2 The same picture in Compose

Move that setup into `compose.yaml` and it fits in one file:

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

Five things happen at once:

- <strong>Automatic network creation</strong> — Compose puts every service in the file onto one shared network without `docker network create`.
- <strong>Service name = DNS</strong> — From the `app` container, `mysql:3306` resolves directly with no `--link` or hardcoded IPs.
- <strong>Project-scoped lifecycle</strong> — `docker compose down` cleans up containers and networks together.
- <strong>Declaration as documentation</strong> — Anyone with `compose.yaml` reproduces the exact same environment.
- <strong>Diff-friendly</strong> — Check it into Git and review infrastructure changes in pull requests.

### 1.3 Aside: Compose v1 (`docker-compose`) vs v2 (`docker compose`)

There is a concrete reason you see the command written two different ways.

| Aspect | v1 | v2 |
| --- | --- | --- |
| Invocation | `docker-compose` (hyphen) | `docker compose` (space) |
| Implementation | Standalone Python binary | Docker CLI plugin (Go) |
| Status | EOL since 2023 | Current standard |
| `version:` field | Schema marker | <strong>Ignored</strong> |
| Recommended filename | `docker-compose.yml` | <strong>`compose.yaml`</strong> (`docker-compose.yml` kept for compatibility) |

Write all new files for <strong>v2</strong>. `version: "3.8"` is a v1-era schema marker that v2 ignores.

The Compose Spec recommends naming the file `compose.yaml`, while still reading `docker-compose.yml` for backwards compatibility. If you follow an older guide and hit `docker-compose: command not found`, switch to `docker compose`.

---

## 2. services — The Core of Container Definition

Each entry under `services` defines one container (or a group of replicas).

### 2.1 image vs build — Two Starting Points

| Approach | When to use it | Example |
| --- | --- | --- |
| `image:` | Reusing an external image as-is (DB, cache, message broker) | `image: mysql:8.4` |
| `build:` | Building an image from this project's source code | `build: .` |
| Both | Tagging and caching the built image for reuse | `image: myapp:dev` + `build: .` |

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

- <strong>`image`</strong> — Assigns a tag to the built image.
- <strong>`context` / `dockerfile`</strong> — Sets the directory and filename of the Dockerfile (`Dockerfile` is the default and usually omitted).
- <strong>`target`</strong> — Selects the final stage in a multi-stage Dockerfile.

### 2.2 Common Service Options at a Glance

| Option | Role | Notes |
| --- | --- | --- |
| `container_name` | Pin a container name | Usually omit. Name collisions block scaling |
| `restart` | Exit policy | `no` / `always` / `on-failure` / `unless-stopped` |
| `ports` | Host:container port mapping | Use only when external access is needed |
| `expose` | Publish ports to other services only | Not mapped to the host |
| `environment` | Container env vars | List or map (§2.4) |
| `env_file` | Load env vars from files | Useful for separating secrets |
| `volumes` | Volumes and mounts | See §3 |
| `depends_on` | Start order and health gating | See §5 |
| `command` | Override `CMD` | Replaces the Dockerfile `CMD` |
| `entrypoint` | Override `ENTRYPOINT` | Frequently used for debugging |
| `healthcheck` | Health probe rule | See §5 |

> <strong>Note</strong>:
> `container_name` limits a host to one container with that name.
> Running `docker compose up --scale app=3` or running two environments side by side on one machine immediately collides.
> Leave it out unless you specifically need it for debugging.

### 2.3 Four Ways to Set Environment Variables

There are four routes, which makes them easy to confuse. One rule keeps things straight: <strong>put secrets in `.env` or a secrets manager, and regular configuration in `environment`.</strong>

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

The four routes differ by where and when Compose reads them:

1. <strong>Inline map (`environment:`)</strong> — Writes key-value pairs directly. Clearest default.
2. <strong>Inline list (`environment:`)</strong> — Uses `- KEY=VALUE` syntax (§2.4).
3. <strong>File separation (`env_file:`)</strong> — Loads variables from files like `.env` and `.env.local` into the container.
4. <strong>Variable substitution (`${VAR:-default}`)</strong> — Resolves strings when Compose parses the YAML against the host shell and the sibling `.env`.

Routes 1–3 set <strong>variables inside the container</strong>, while route 4 substitutes <strong>values inside the Compose file itself</strong>. Keeping those two separate saves hours of debugging.

### 2.4 Aside: List vs Map for `environment`

Both forms produce the same container environment, with one practical difference.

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

- <strong>Map form</strong> — Separates keys from values cleanly for better autocompletion, sorting, and diffs.
- <strong>List form</strong> — Handles values containing `=` cleanly and forwards a host shell variable by name alone (`- HOME`).

Default to the map form and reach for the list form only when you need host pass-through.

---

## 3. volumes — Persistence and Mount Modes

When you remove a container, its filesystem disappears. Anything that must outlive the container — database files, logs, or source code for hot reload — belongs on a volume.

### 3.1 Named Volume vs Bind Mount

| Type | Lives where | Pros | Cons | Typical use |
| --- | --- | --- | --- | --- |
| Named Volume | Docker-managed (`/var/lib/docker/volumes/...`) | Portable, handles permissions | Awkward to edit from host | DB data directory |
| Bind Mount | Arbitrary host path | Direct host file visibility | OS-specific perf and permissions | Hot-reload source, config files |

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

- <strong>`mysql-data:/var/lib/mysql`</strong> — Attaches a Named Volume declared under top-level `volumes:`.
- <strong>`./src:/app/src`</strong> — Bind-mounts a host directory into the container.
- <strong>`./config:/app/config:ro`</strong> — Mounts the directory read-only with `:ro`.

### 3.2 Long Syntax — When You Need Options

Switch to long syntax when you need options that short syntax cannot express.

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

Setting `create_host_path: true` tells Docker to create `./logs` on the host if it does not exist yet.

### 3.3 Aside: Why Bind Mounts Are Slow on macOS/Windows

Docker Desktop on macOS and Windows runs containers inside a <strong>lightweight VM</strong>. Your host's `./src` crosses that VM boundary through a shared filesystem layer on every read and write. Directories like `node_modules` — tens of thousands of tiny files — pay that penalty on every build and startup.

Three remedies:

- <strong>Mount less</strong> — Move build output and dependency directories into Named Volumes and bind-mount only source code.
- <strong>Keep VirtioFS enabled</strong> — Modern Docker Desktop and OrbStack default to VirtioFS, which sharply reduces I/O overhead. Legacy `:cached` and `:delegated` flags from older guides are deprecated and ignored under VirtioFS.
- <strong>Use `develop.watch`</strong> — Compose v2's built-in file watcher syncs or rebuilds selectively without heavy bind mounts (`docker compose up --watch`).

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

## 4. networks — Talking Between Services

### 4.1 The Default Network — Created Even When Omitted

Even if you omit `networks:`, Compose creates a <strong>default bridge network</strong> per project and attaches every service to it. That is why `app` reaches `mysql:3306` with zero network configuration.

```yaml
services:
  app:
    image: myapp
  mysql:
    image: mysql:8.4
```

### 4.2 Custom Networks for Isolation

Declare custom networks when you want DMZ-style separation between front-end and back-end services.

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

`app` straddles both networks, while `nginx` only sees `frontend` and `mysql` only sees `backend`.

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

### 4.3 Joining an External Network

Use `external: true` to attach to a network that another Compose project already created.

```yaml
networks:
  shared-net:
    external: true
```

With `external: true`, Compose neither creates nor removes the network on `down`. This fits setups where several app projects share one common Redis instance without owning it.

---

## 5. depends_on + healthcheck — A Reliable Start Order

This is the most frequently misunderstood corner of Compose.

### 5.1 Bare `depends_on` Only Guarantees Start Order

```yaml
services:
  app:
    depends_on:
      - mysql
```

This only guarantees: <strong>"start `mysql` before starting `app`."</strong> It does not guarantee MySQL has finished initializing and can accept queries. The app boots early, hits `Connection refused`, and enters a restart loop.

### 5.2 `condition: service_healthy` — Health Gating

Combine a `healthcheck` with `condition: service_healthy` to wait until the DB is actually ready.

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

> <strong>Caution — Why `-h 127.0.0.1` and `$$` matter in MySQL `healthcheck`</strong>:
> `-h localhost` connects over the Unix socket and can answer during MySQL's temporary initialization server phase before TCP 3306 opens.
> Use `127.0.0.1` to verify real TCP readiness.
> Escape container environment variables with `$$` so Compose does not expand them from the host shell.

```mermaid
sequenceDiagram
    participant C as Compose
    participant M as mysql
    participant H as healthcheck
    participant A as app
    C->>M: 1. start
    M->>M: 2. boot (slow)
    loop interval=10s
      C->>H: 3. mysqladmin ping
      H-->>C: 4. unhealthy
    end
    H-->>C: 5. healthy
    C->>A: 6. start (only now)
    A->>M: 7. first query — succeeds
```

Valid `condition` values:

| Value | Meaning |
| --- | --- |
| `service_started` | Passes once the container starts (default behavior) |
| `service_healthy` | Waits until `healthcheck` reports `healthy` |
| `service_completed_successfully` | Waits until a one-shot container exits with status 0 (e.g., a DB migration runner) |

### 5.3 Writing a Useful healthcheck

Each of the four timing parameters plays a distinct role.

| Parameter | Meaning | Typical value |
| --- | --- | --- |
| `interval` | Probe frequency | `10s` |
| `timeout` | Per-probe deadline | `5s` |
| `retries` | Consecutive failures before `unhealthy` | `5` |
| `start_period` | Grace window where startup failures do not count | `30s` (longer for DBs) |

Skipping `start_period` is a common mistake. MySQL and PostgreSQL first-boot initialization easily takes 30–60 seconds, so a short grace window marks a healthy database as `unhealthy`.

### 5.4 Aside: What `depends_on` Does Not Fix — Application-Level Retries

Even `depends_on` plus `healthcheck` leaves two gaps:

- <strong>Mid-flight DB restarts</strong> — If the DB restarts while the app is already running, `depends_on` does not trigger again.
- <strong>Cross-host setups</strong> — When containers run on separate hosts, Compose has no visibility into those dependencies.

Production code still needs <strong>connection-pool retries and backoff</strong> (HikariCP `connectionTimeout`, Lettuce reconnect, Spring `@Retryable`). Treat Compose's health gate as a <strong>startup-only</strong> safety net.

---

## 6. End-to-End Example — Spring Boot + MySQL + Redis

A working setup combining everything from §1–5.

<details>
<summary><strong>compose.yaml — full</strong></summary>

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
<summary><strong>Dockerfile — multi-stage build</strong></summary>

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

> <strong>Note — `init.sql` one-time trap, loopback port binding, and Dockerfile hygiene</strong>:
> - <strong>`init.sql` runs only once on an empty volume</strong> — Editing `init.sql` later and running `down` then `up` will not re-run it; wipe the volume with `docker compose down -v`.
> - <strong>Bind local ports to `127.0.0.1:`</strong> — Omitting the host IP binds `0.0.0.0`, exposing the port on your LAN and bypassing UFW on Linux.
> - <strong>Cache dependencies and run as non-root `USER`</strong> — Resolving Gradle dependencies before `COPY src src` keeps rebuilds fast, and running as a dedicated non-root user limits blast radius.

> <strong>Key — Spring Boot Graceful Shutdown and `ENTRYPOINT`</strong>:
> The Dockerfile uses <strong>exec form (`ENTRYPOINT ["java", "-jar", "app.jar"]`)</strong> rather than shell form (`ENTRYPOINT java -jar app.jar`).
> - <strong>Exec form (`["java", ...]`)</strong> — `java` runs directly as <strong>PID 1</strong> and receives `SIGTERM` immediately from `docker compose stop`/`down`, allowing Spring Boot to drain active HTTP requests.
> - <strong>Shell form (`java ...` or `sh -c "java ..."`)</strong> — `/bin/sh` becomes PID 1 and does not forward `SIGTERM` to the child `java` process. Docker kills the container with `SIGKILL` after 10 seconds, dropping active requests.
> - <strong>Add `exec` when a shell is unavoidable</strong> — Write `ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar app.jar"]` so `java` replaces the shell as PID 1 (prefer exec form plus `JAVA_TOOL_OPTIONS` when possible).
> - <strong>Match `stop_grace_period` to Spring's timeout</strong> — Spring Boot 3.4+ defaults to `server.shutdown=graceful` with a 30s timeout. Set <strong>`stop_grace_period: 35s`</strong> above Compose's 10s default so Docker does not send `SIGKILL` early.

> <strong>Note — MySQL 8.4 LTS</strong>:
> MySQL 8.0 reached official EOL in April 2026.
> The current LTS `mysql:8.4` disables legacy `mysql_native_password` by default, so use a modern JDBC driver that supports `caching_sha2_password`.

<details>
<summary><strong>.env — secrets out of the YAML</strong></summary>

```properties
DB_ROOT_PASSWORD=rootpassword
DB_USER=user
DB_PASSWORD=password
APP_PORT=8080
```

</details>

> <strong>Warning</strong>:
> Always add `.env` to `.gitignore`.
> Never ship these example credentials to production — store secrets in AWS Secrets Manager or HashiCorp Vault.

---

## 7. Separating Environments — Don't Cram dev and prod Together

> <strong>Caution</strong>:
> Do not read "prod" in this section as company SaaS production.
> Compose v2 is a single-host orchestrator without multi-node scheduling, rolling deploys, autoscaling, or native secret management.
> Production deployments serving real traffic run on <strong>Kubernetes (EKS/GKE) or ECS</strong>.

Three places where the Compose prod pattern legitimately belongs:

| Scenario | Example |
| --- | --- |
| <strong>CI ephemeral integration environments</strong> | Spin up a full stack with real DB and Redis per pull request |
| <strong>Open-source self-hosted packaging</strong> | Sentry, Mattermost, Plausible, GitLab Omnibus — single-server `compose.yaml` install |
| <strong>On-prem single-tenant appliances · homelabs · personal VPSes</strong> | Workloads that genuinely live on one host |

The dev/prod separation patterns below apply inside that boundary. Packing conditionals into one YAML quickly makes it unreadable; use one of these two patterns instead.

### 7.1 Base + override (`-f` merging)

Development:

```bash
docker compose -f compose.yaml -f compose.dev.yaml up -d
```

Production:

```bash
docker compose -f compose.yaml -f compose.prod.yaml up -d
```

When the same key appears in both files, <strong>the later file wins</strong> (deep merge). Keep shared config in `compose.yaml` and per-environment overrides in separate files.

<details>
<summary><strong>compose.dev.yaml — dev run + debug</strong></summary>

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

- `target: builder` runs the builder stage of the multi-stage Dockerfile.
- `127.0.0.1:5005:5005` binds the remote debugger port to localhost only.
- Unlike JS, Java/Kotlin does not auto-reload from a plain source bind mount. Pair `bootRun` with `spring-boot-devtools` (IDE auto-compile) or use `develop.watch` (`action: rebuild`) from §3.3.

</details>

<details>
<summary><strong>compose.prod.yaml — resource limits, pinned tags</strong></summary>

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

- `build: !reset null` clears the base `build` block so production pulls from the registry.
- `stop_grace_period: 35s` gives Spring's 30s graceful shutdown enough room to finish.

</details>

### 7.2 Profiles — Toggling Within a Single File

Assign `profiles:` to a service so it starts only when that profile is active. Services without `profiles` (`mysql`) always run.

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

| Pattern | Best for |
| --- | --- |
| `-f` base + override | Many differences across ports, mounts, and build targets |
| `profiles` | Simple on/off toggling of optional services |
| `include` | Modularizing large stacks into separate domain Compose files |

> <strong>Note — Modularizing with `include`</strong>:
> Compose v2.20+ supports a top-level `include:` key to load separate files such as `compose.db.yaml` without chaining `-f` flags on every command.

---

## 8. Four Real-World Pitfalls

Operational omissions cause more incidents than missing features.

### 8.1 `.env` Committed to Git

`.env` files start with dummy values, get committed casually, and stay in Git history forever once pushed.

- <strong>Add to `.gitignore`</strong> — Ignore `.env` before the first commit.
- <strong>Share `.env.example`</strong> — Commit a placeholder template for teammates.
- <strong>If already pushed</strong> — Rotate (revoke and reissue) the secrets first, then rewrite history with `git filter-repo` or BFG.

> <strong>Note — `git filter-repo` and BFG</strong>:
> Both rewrite Git history to purge accidentally committed files (`.env`) or secret strings across past commits.
> `git filter-repo` is the current Git-recommended default, while `BFG` (BFG Repo-Cleaner) handles quick file removals (`bfg --delete-files .env`).
> Because pushed secrets are immediately compromised, <strong>always rotate the keys first</strong>.

### 8.2 macOS Bind Mount I/O Overhead

As explained in §3.3, bind mounts carry heavy overhead on macOS. The symptom is <strong>builds and startups that crawl only on local machines</strong>. Move directories the host does not need to inspect (`node_modules`, `target/`, `.gradle/`) into Named Volumes.

### 8.3 Container Logs That Grow Forever

The default `json-file` log driver does not rotate logs. Days later, `/var/lib/docker` fills the disk and brings the host down.

```yaml
services:
  app:
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

On single-host deployments, configure the same defaults in `/etc/docker/daemon.json` so no service slips through without rotation.

### 8.4 Missing Resource Limits

Without `deploy.resources.limits`, one container's memory leak takes down the host. JVMs in particular may size their heap against host memory unless you cap the container explicitly.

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

> <strong>Note</strong>:
> The `deploy:` block originated in Swarm, and Compose v2 standalone (`docker compose up`) honors <strong>only `resources.limits` and `resources.reservations`</strong>.
> Multi-node fields (`replicas`, `update_config`, `placement`, `restart_policy`) only work in Swarm and are silently ignored in standalone mode.
> Use service-level `restart:` instead of `restart_policy` in standalone mode.

---

## 9. Cheat Sheet — Common Commands

### 9.1 Lifecycle and Build

| Command | Role |
| --- | --- |
| `docker compose up -d` | Start services in the background |
| `docker compose up --watch` | Watch files and auto-sync or rebuild |
| `docker compose up` | Start in foreground with logs attached |
| `docker compose down` | Stop and remove containers and networks |
| `docker compose down -v` | Also delete volumes (destructive) |
| `docker compose restart <service>` | Restart one service |
| `docker compose build` | Build images |
| `docker compose build --no-cache` | Build without cache |
| `docker compose up -d --build` | Build and start in background |

### 9.2 Inspection and Shell Access

| Command | Role |
| --- | --- |
| `docker compose ps` | List service status |
| `docker compose logs -f <service>` | Stream logs |
| `docker compose top` | Show running processes |
| `docker compose config` | Print final merged YAML (first debug command) |
| `docker compose exec <service> /bin/sh` | Open a shell in a running container |
| `docker compose run --rm <service> <cmd>` | Run a one-off command and remove container |

> <strong>Bottom line</strong>:
> When configuration behaves unexpectedly, run <strong>`docker compose config`</strong> first.
> It prints the exact YAML Compose resolves after variable substitution, file merging, and defaults.
> Empty env vars and unexpected mount paths show up immediately.

---

## Recap

- <strong>What Compose does</strong> — Replaces stacked `docker run` commands with declarative YAML and groups containers per project on a shared network with service-name DNS.
- <strong>Three core keys</strong> — Understanding `services`, `networks`, and `volumes` resolves most Compose debugging on its own.
- <strong>`depends_on` and `healthcheck`</strong> — Bare `depends_on` guarantees start order only. Pair `condition: service_healthy`, a real `healthcheck`, and a 30s+ `start_period`, and still keep application-level retries for mid-flight disconnects.
- <strong>Environment separation</strong> — Split dev and prod with base + override files or `profiles`. Remember that "prod" here covers CI, self-hosted, and single-host use — real SaaS traffic belongs on Kubernetes or ECS.
- <strong>Four operational traps</strong> — Guard against `.env` commits, macOS bind mount I/O overhead, unbounded logs, and missing resource limits.

If you are new to Compose, focus on §2–4 (`services`, `volumes`, `networks`) and §5 (`depends_on`) first, then revisit §7–8 (environment separation and pitfalls) when needed. Build the habit of running `docker compose config` whenever behavior surprises you.

---

## Appendix — Options & Acronym Cheat Sheet

| Item | Meaning |
| --- | --- |
| Compose v2 | Go-based Docker CLI plugin (`docker compose ...`); v1 (`docker-compose`) is EOL |
| `services` | Top-level key defining containers |
| `networks` | Network definitions for inter-container communication |
| `volumes` | Persistent storage definitions (Named Volume, Bind Mount, external) |
| `depends_on` | Start order and optional health gating |
| `healthcheck` | Container health probe rule (`test` / `interval` / `timeout` / `retries` / `start_period`) |
| `restart` | Exit restart policy (`no` / `always` / `on-failure` / `unless-stopped`) |
| `expose` vs `ports` | `expose` opens ports to the internal network only; `ports` maps to the host |
| Named Volume | Docker-managed volume with clean portability and permissions |
| Bind Mount | Mount of an arbitrary host path for hot reload or config files |
| `.env` | Variable file loaded automatically by Compose; never commit |
| `${VAR:-default}` | Variable substitution syntax in Compose files with fallback value |
| `-f` merging | Deep-merging multiple Compose files in the base + override pattern |
| `profiles` | Service toggling inside one file via `--profile <name>` |
| `deploy.resources` | CPU/memory limits and reservations honored by Compose v2 `up` |
| `compose.yaml` | Official Compose Spec default filename (`docker-compose.yml` kept for compatibility) |
| `develop.watch` | Watches file changes to auto-`sync` or `rebuild` (`docker compose up --watch`) |
| `include` | Top-level key that pulls external Compose files in as modular sub-stacks |
| `stop_grace_period` | Wait time between `SIGTERM` and `SIGKILL` (default 10s); set above Spring's graceful shutdown timeout |
