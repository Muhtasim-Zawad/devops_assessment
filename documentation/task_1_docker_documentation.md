# Task 1 — Docker Network Configuration & Deployment Documentation

This document describes the Docker network topology and the deployment procedure for the
three-tier stack defined in [`docker-compose.yml`](../docker/docker-compose.yml):

| Service | Container    | Image                | Role                                | Host port | Internal port |
|---------|--------------|----------------------|-------------------------------------|-----------|---------------|
| `nginx` | `nginx_proxy`| `nginx:1.27-alpine`  | Reverse proxy / public entry point  | `80`      | `80`          |
| `app`   | `node_app`   | `docker-app` (built) | Node.js + Express API               | —         | `3000`        |
| `db`    | `pg_db`      | `postgres:16-alpine` | PostgreSQL database                 | —         | `5432`        |

Traffic path:

```
Client ──HTTP:80──► nginx_proxy ──app:3000──► node_app ──db:5432──► pg_db
```

---

## 1. Docker Network Configuration

### 1.1 Network definition

The stack declares a single user-defined bridge network in `docker-compose.yml`:

```yaml
networks:
  app_net:
    driver: bridge
```

All three services attach to it:

```yaml
networks:
  - app_net
```

### 1.2 Actual network name

Compose prefixes network names with the **project name**, which defaults to the name of the
directory containing the compose file. Because the project lives in `.../devops_assessment/docker`,
the network is created as:

```
docker_app_net
```

### 1.3 Network properties (from `docker network inspect docker_app_net`)

| Property      | Value                          |
|---------------|--------------------------------|
| Driver        | `bridge`                       |
| Scope         | `local`                        |
| Subnet        | `172.18.0.0/16`                |
| Gateway       | `172.18.0.1`                   |
| IPv6          | Disabled                       |
| Internal      | `false` (has outbound access)  |
| Attachable    | `false`                        |

### 1.4 Container addressing

IPs are assigned dynamically by the embedded Docker DNS/IPAM; the observed allocation was:

| Container    | IPv4 address     | MAC address          |
|--------------|------------------|----------------------|
| `pg_db`      | `172.18.0.2/16`  | `d6:d4:0d:81:5e:26`  |
| `node_app`   | `172.18.0.3/16`  | `4e:d4:2a:41:e9:f6`  |
| `nginx_proxy`| `172.18.0.4/16`  | `d6:0b:c0:8c:8b:fe`  |

Do not rely on these addresses: on the user-defined bridge network Docker provides **automatic
service discovery**, so containers address each other by service/container name.

- `nginx` reaches the API via `app:3000` (see the `upstream node_backend` block in
  [`nginx/nginx.conf`](../docker/nginx/nginx.conf)).
- `app` reaches the database via `db:5432` (`DB_HOST=db`, `DB_PORT=5432` in `.env`).

Connectivity was verified both ways:

- `docker exec nginx_proxy ping -c 2 app` → replies from `172.18.0.3`
- `docker exec node_app ping -c 2 db` → replies from `172.18.0.2`

### 1.5 Port exposure model

Only the proxy publishes a host port:

```yaml
nginx:
  ports:
    - "80:80"
```

`node_app` and `pg_db` expose their ports **only inside `docker_app_net`** (shown as `3000/tcp`
and `5432/tcp` without a host binding in `docker ps`). As a result:

- `curl http://localhost/` → succeeds through Nginx.
- `curl http://localhost:3000/` → connection refused (API is not host-published, by design).
- `curl http://localhost:5432/` → connection refused (database is not host-published, by design).

This is intentional: the database and application are reachable only through the reverse proxy,
reducing the exposed attack surface.

---

## 2. Deployment Documentation

### 2.1 Prerequisites

- Docker Engine with the Compose plugin (`docker compose version` → `5.8.0` used here).
- Port `80` free on the host.
- Repository checked out with the `app/` and `docker/` directories intact (the build context is
  the repository root, `context: ..`).

### 2.2 Environment configuration

Runtime settings come from `docker/.env`. A template is provided in
[`.env.example`](../docker/.env.example):

```dotenv
PORT=3000
DB_HOST=db
DB_PORT=5432
DB_USER=appuser
DB_PASSWORD=<secret>
DB_NAME=appdb
```

Create the file before the first start:

```bash
cp .env.example .env
# then set a real DB_PASSWORD
```

> The real `.env` must never be committed; only `.env.example` is tracked.

### 2.3 Build and start

Run from the `docker/` directory:

```bash
docker compose up -d --build
```

Compose will, in order:

1. Pull `postgres:16-alpine` and `nginx:1.27-alpine`, and build `docker-app` from
   [`Dockerfile`](../docker/Dockerfile) (`npm ci --omit=dev`, then copy `app/src`).
2. Create the `docker_app_net` bridge network and the `docker_pgdata` volume.
3. Start `pg_db`, wait for its `pg_isready` healthcheck.
4. Start `node_app` (`depends_on: db: condition: service_healthy`), wait for its `/health` check.
5. Start `nginx_proxy` (`depends_on: app: condition: service_healthy`), wait for its HTTP check.

### 2.4 Healthchecks and startup ordering

| Container    | Healthcheck                                             | Interval | Start period | Retries |
|--------------|---------------------------------------------------------|----------|--------------|---------|
| `pg_db`      | `pg_isready -U $DB_USER -d $DB_NAME`                    | 10s      | 10s          | 5       |
| `node_app`   | `node -e "fetch('http://127.0.0.1:3000/health')..."`    | 10s      | 10s          | 3       |
| `nginx_proxy`| `wget -qO- http://127.0.0.1/ >/dev/null`                | 10s      | 5s           | 3       |

`depends_on ... condition: service_healthy` ensures the dependency chain is respected: database
first, then API, then proxy. The API's `/health` endpoint runs `SELECT 1` against PostgreSQL, so a
green API healthcheck also proves database connectivity.

### 2.5 Resource limits

Per-service CPU/memory limits are declared under `deploy.resources`:

| Service | CPU limit | Memory limit | Memory reservation |
|---------|-----------|--------------|--------------------|
| `db`    | `0.50`    | `512M`       | `128M`             |
| `app`   | `0.50`    | `256M`       | `64M`              |
| `nginx` | `0.25`    | `128M`       | `32M`              |

### 2.6 Verification

```bash
# All three containers running and healthy
docker compose ps

# End-to-end request through the proxy
curl -i http://localhost/
```

A healthy response is `HTTP/1.1 200 OK` from `nginx/1.27.5` carrying the JSON body:

```json
{"message":"Node.js -> PostgreSQL via Nginx reverse proxy is working","totalVisits":36}
```

`totalVisits` increments on each request, proving the full path
Nginx → Node.js → PostgreSQL → Node.js → client works and that data persists in the
`docker_pgdata` volume.

### 2.7 Operations

| Task                          | Command                                   |
|-------------------------------|-------------------------------------------|
| Status                        | `docker compose ps`                       |
| Follow logs                   | `docker compose logs -f`                  |
| Save logs                     | `docker compose logs > container_logs.txt`|
| Restart a service             | `docker compose restart app`              |
| Rebuild after code changes    | `docker compose up -d --build`            |
| Stop (keep data)              | `docker compose down`                     |
| Stop and delete volumes       | `docker compose down -v`                  |
| Inspect network               | `docker network inspect docker_app_net`   |

### 2.8 Teardown and redeploy

```bash
docker compose down          # stop and remove containers + network, keep pgdata
docker compose up -d --build # redeploy
```

Use `docker compose down -v` only when a full data reset is intended, since it removes the
`docker_pgdata` volume and all visit records.

### 2.9 Troubleshooting quick reference

| Symptom                                   | Likely cause / fix                                                       |
|-------------------------------------------|--------------------------------------------------------------------------|
| `network app_net not found`               | Use the project-prefixed name `docker_app_net`.                          |
| `curl localhost:3000` refused             | Expected — only port 80 is published. Test via `http://localhost/`.      |
| `nginx_proxy` unhealthy                   | API not healthy; check `docker compose logs app` and DB credentials.     |
| API exits with "Database initialization failed" | Wrong `DB_*` values in `.env`, or DB not ready.                    |
| 500 from `/` with DB error                | Verify `DB_HOST=db` and that `pg_db` is healthy.                         |

---

## 3. Command Outputs

### 3.1 `docker compose ps`

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker compose ps
NAME          IMAGE                COMMAND                  SERVICE   CREATED         STATUS                   PORTS
nginx_proxy   nginx:1.27-alpine    "/docker-entrypoint.…"   nginx     3 minutes ago   Up 3 minutes (healthy)   0.0.0.0:80->80/tcp, [::]:80->80/tcp
node_app      docker-app           "docker-entrypoint.s…"   app       3 minutes ago   Up 3 minutes (healthy)   3000/tcp
pg_db         postgres:16-alpine   "docker-entrypoint.s…"   db        3 minutes ago   Up 3 minutes (healthy)   5432/tcp
```

### 3.2 `docker ps -a`

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker ps -a
CONTAINER ID   IMAGE                COMMAND                  CREATED         STATUS                   PORTS                                 NAMES
f537423ec4be   nginx:1.27-alpine    "/docker-entrypoint.…"   3 minutes ago   Up 3 minutes (healthy)   0.0.0.0:80->80/tcp, [::]:80->80/tcp   nginx_proxy
99364a66450b   docker-app           "docker-entrypoint.s…"   3 minutes ago   Up 3 minutes (healthy)   3000/tcp                              node_app
b545b2f53b80   postgres:16-alpine   "docker-entrypoint.s…"   3 minutes ago   Up 3 minutes (healthy)   5432/tcp                              pg_db
```

### 3.3 Network inspection — incorrect names

These confirm the network is **not** named `app-stack_app_net` or `app_net`:

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker network inspect app-stack_app_net
[]
Error response from daemon: network app-stack_app_net not found
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker network inspect app_net
[]
Error response from daemon: network app_net not found
```

### 3.4 `docker network ls`

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker network ls
NETWORK ID     NAME             DRIVER    SCOPE
ce608e24c937   bridge           bridge    local
8a535d3d2d7d   docker_app_net   bridge    local
7bd9e2ba1b69   host             host      local
21a6009d7d46   none             null      local
```

### 3.5 `docker network inspect docker_app_net`

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker network inspect docker_app_net
[
    {
        "Name": "docker_app_net",
        "Id": "8a535d3d2d7de8cb839d7aecd9483c2d4c0d4ff35b7e386c272b7a443f973166",
        "Created": "2026-12-09T12:45:28.539339995+06:00",
        "Scope": "local",
        "Driver": "bridge",
        "EnableIPv4": true,
        "EnableIPv6": false,
        "IPAM": {
            "Driver": "default",
            "Options": null,
            "Config": [
                {
                    "Subnet": "172.18.0.0/16",
                    "Gateway": "172.18.0.1"
                }
            ]
        },
        "Internal": false,
        "Attachable": false,
        "Ingress": false,
        "ConfigFrom": {
            "Network": ""
        },
        "ConfigOnly": false,
        "Options": {},
        "Labels": {
            "com.docker.compose.config-hash": "c7ceddfdc62d3f0f6de72b190791ae79928a68ede073226b8fac5555ab17b3c5",
            "com.docker.compose.network": "app_net",
            "com.docker.compose.project": "docker",
            "com.docker.compose.version": "5.8.0"
        },
        "Containers": {
            "99364a66450bf8400e049a6c5b7077ba84bbcdd161ccb8b9412bc3e61e5d39bb": {
                "Name": "node_app",
                "EndpointID": "b603d05aba7f06213c6e4841fa100a50e30fc2e35e33f33c6ff9b1e088a6600b",
                "MacAddress": "4e:d4:2a:41:e9:f6",
                "IPv4Address": "172.18.0.3/16",
                "IPv6Address": ""
            },
            "b545b2f53b80175496cc9c77f160533675b3945aeefe5c8ba6fb4367324cc89a": {
                "Name": "pg_db",
                "EndpointID": "cf164b2b06a25ff6e210c099c7307b44544e18a0e1af0a0a76ff491e50bb92d4",
                "MacAddress": "d6:d4:0d:81:5e:26",
                "IPv4Address": "172.18.0.2/16",
                "IPv6Address": ""
            },
            "f537423ec4be4eba6621ce5623c7b50117b780fb234a4fcc1447d3972078ead7": {
                "Name": "nginx_proxy",
                "EndpointID": "5ee24c58576fb31c67875d9a255621346ce831ad4865eac36e57e4e7fcb7fb5e",
                "MacAddress": "d6:0b:c0:8c:8b:fe",
                "IPv4Address": "172.18.0.4/16",
                "IPv6Address": ""
            }
        },
        "Status": {
            "IPAM": {
                "Subnets": {
                    "172.18.0.0/16": {
                        "IPsInUse": 6,
                        "DynamicIPsAvailable": 65530
                    }
                }
            }
        }
    }
]
```

### 3.6 Intra-network connectivity

Nginx → App (service-name DNS resolution):

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker exec nginx_proxy ping -c 2 app
PING app (172.18.0.3): 56 data bytes
64 bytes from 172.18.0.3: seq=0 ttl=64 time=0.118 ms
64 bytes from 172.18.0.3: seq=1 ttl=64 time=0.195 ms

--- app ping statistics ---
2 packets transmitted, 2 packets received, 0% packet loss
round-trip min/avg/max = 0.118/0.156/0.195 ms
```

App → Database:

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker exec node_app ping -c 2 db
PING db (172.18.0.2): 56 data bytes
64 bytes from 172.18.0.2: seq=0 ttl=64 time=0.057 ms
64 bytes from 172.18.0.2: seq=1 ttl=64 time=0.162 ms

--- db ping statistics ---
2 packets transmitted, 2 packets received, 0% packet loss
round-trip min/avg/max = 0.057/0.109/0.162 ms
```

### 3.7 End-to-end request through Nginx

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ curl -i http://localhost/
HTTP/1.1 200 OK
Server: nginx/1.27.5
Date: Wed, 09 Dec 2026 06:51:35 GMT
Content-Type: application/json; charset=utf-8
Content-Length: 87
Connection: keep-alive
X-Powered-By: Express
ETag: W/"57-b4Itb/yoDDAW2w9sb+2jgs9c/P4"

{"message":"Node.js -> PostgreSQL via Nginx reverse proxy is working","totalVisits":36}
```

### 3.8 Direct access to internal ports (expected failures)

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ curl -i http://localhost:3000/
curl: (7) Failed to connect to localhost port 3000 after 0 ms: Could not connect to server
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ curl -i http://localhost:5432/
curl: (7) Failed to connect to localhost port 5432 after 0 ms: Could not connect to server
```

These failures are the intended security posture: only port 80 is published; the API and database
are reachable exclusively inside `docker_app_net`.

### 3.9 Log capture

```text
muhtasim-zawad@zawad-pc:~/Documents/projects/devops_assessment/docker$ docker compose logs > container_logs.txt
```

The output is stored in [`task_1_docker_container_logs.txt`](./task_1_docker_container_logs.txt). Relevant excerpts:

```text
node_app  | Node server listening on port 3000
nginx_proxy  | /docker-entrypoint.sh: Configuration complete; ready for start up
nginx_proxy  | 172.18.0.1 - - [09/Dec/2026:06:51:35 +0000] "GET / HTTP/1.1" 200 87 "-" "curl/8.18.0"
pg_db        | 2026-12-09 06:45:32.077 UTC [57] LOG:  database system was shut down at 2026-12-09 06:45:31 UTC
pg_db        | 2026-12-09 06:45:32.086 UTC [1] LOG:  database system is ready to accept connections
```

The Nginx access log shows the `curl` request forwarded from the bridge gateway (`172.18.0.1`)
returning `200` with an 87-byte body, and PostgreSQL reports it is ready to accept connections.
