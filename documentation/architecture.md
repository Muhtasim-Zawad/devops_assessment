# Architecture

This document describes the two deployment topologies used in this assessment:

1. **Docker Compose** — the Task 1 three-tier stack.
2. **Kubernetes** — the Tasks 2–4 and 7 cluster topology.

The application is deliberately a small **dummy Node.js + PostgreSQL** service. It was chosen
instead of a large open-source project because selecting an existing open-source application was
not mandatory; the assessment focus is the infrastructure.

---

## 1. Application Overview

| Item | Docker stack (`app/`) | Kubernetes stack (`kubernetes/app/`) |
|------|-----------------------|--------------------------------------|
| Runtime | Node.js 22 + Express | Node.js 22 + native `http` |
| Database driver | `pg` | `pg` |
| Table | `visits` | `items` |
| Health endpoint | `GET /health` (runs `SELECT 1`) | `GET /healthz` (liveness, no DB) |
| Readiness endpoint | — | `GET /ready` (runs `SELECT 1`) |
| Main endpoint | `GET /` inserts a visit and returns the count | `GET /` returns app name, version and pod name |
| Data endpoints | — | `GET /items`, `POST /items` |
| Slow endpoint (504 demo) | — | `GET /slow` (waits 70 s) |
| Port | `3000` | `3000` |

The Docker application writes one row per request to `visits`; the returned `totalVisits` value is
the end-to-end proof that Nginx → Node.js → PostgreSQL works and that data survives a restart.
The Kubernetes application exposes pod identity and item storage, which makes load balancing,
rolling updates and persistence easy to demonstrate.

---

## 2. Docker Architecture (Task 1)

### 2.1 Topology

```mermaid
flowchart LR
    Client([Client / curl]) -->|"HTTP :80"| N["nginx_proxy<br/>nginx:1.27-alpine"]
    N -->|"app:3000"| A["node_app<br/>docker-app"]
    A -->|"db:5432"| D["pg_db<br/>postgres:16-alpine"]
    D --- V[("docker_pgdata<br/>named volume")]

    subgraph NET["docker_app_net — bridge 172.18.0.0/16"]
        N
        A
        D
    end
```

Only port `80` is published to the host. The API and database are reachable only inside
`docker_app_net`, using Docker's embedded DNS (`app`, `db`).

### 2.2 Services

| Service | Container | Image | Host port | Internal port | Restart policy |
|---------|-----------|-------|-----------|---------------|----------------|
| `nginx` | `nginx_proxy` | `nginx:1.27-alpine` | `80` | `80` | `unless-stopped` |
| `app` | `node_app` | `docker-app` (built locally) | — | `3000` | `unless-stopped` |
| `db` | `pg_db` | `postgres:16-alpine` | — | `5432` | `unless-stopped` |

### 2.3 Network and persistence

| Resource | Value |
|----------|-------|
| Compose network | `app_net` (`driver: bridge`) |
| Actual Docker network name | `docker_app_net` (project-prefixed) |
| Subnet / gateway | `172.18.0.0/16` / `172.18.0.1` |
| Data volume | `docker_pgdata` → `/var/lib/postgresql/data` |
| Config volume | `./nginx/nginx.conf` → `/etc/nginx/nginx.conf:ro` |
| Environment file | `docker/.env` (template: `docker/.env.example`) |

### 2.4 Health checks and startup order

| Container | Check | Interval / retries | Effect |
|-----------|-------|--------------------|--------|
| `pg_db` | `pg_isready -U $DB_USER -d $DB_NAME` | 10 s / 5 | `app` waits for `service_healthy` |
| `node_app` | `fetch('/health')` | 10 s / 3 | `nginx` waits for `service_healthy` |
| `nginx_proxy` | `wget -qO- http://127.0.0.1/` | 10 s / 3 | Container marked healthy |

The dependency chain is `db → app → nginx`. The API health check queries PostgreSQL, so a healthy
API also proves database connectivity.

### 2.5 Resource limits

| Service | CPU limit | Memory limit | Memory reservation |
|---------|-----------|--------------|--------------------|
| `db` | `0.50` | `512M` | `128M` |
| `app` | `0.50` | `256M` | `64M` |
| `nginx` | `0.25` | `128M` | `32M` |

Details and verified command output are in
[`task_1_docker_documentation.md`](./task_1_docker_documentation.md), with raw logs in
[`task_1_docker_container_logs.txt`](./task_1_docker_container_logs.txt).

---

## 3. Kubernetes Architecture (Tasks 2–4, 7)

### 3.1 Cluster topology

The reference cluster is a **three-node k3s cluster**:

| Node | Role | Notes |
|------|------|-------|
| `k8s-control-plane` | control-plane | API server, scheduler, controller-manager, embedded datastore (SQLite by default) |
| `k8s-worker1` | worker | Hosts the PostgreSQL pod and both `hostPath` persistent volumes |
| `k8s-worker2` | worker | Hosts application replicas and can take over app pods after node failure |

> Node names are the names used by this project. Confirm them with `kubectl get nodes -o wide`.
> The PostgreSQL PVs are pinned to `k8s-worker1` through `nodeAffinity`; if the worker has a
> different hostname, update `kubernetes/k8s/02-db-storage.yaml`.

Cluster components:

| Component | Purpose |
|-----------|---------|
| k3s | Lightweight Kubernetes distribution (single binary, embedded etcd/SQLite control plane) |
| Flannel (k3s default CNI) | Pod-to-pod overlay networking |
| CoreDNS (k3s add-on) | Cluster DNS and service discovery |
| metrics-server (k3s add-on) | Resource metrics used by the HPA |
| NGINX Gateway Fabric | Gateway API implementation for external HTTP/HTTPS traffic |
| kube-proxy (k3s) | Service VIP and NodePort implementation |

The manifests are CNI-agnostic and also work with Calico or Cilium. k3s ships Flannel by default,
so no separate CNI installation is required for the reference cluster.

### 3.2 Namespaces and workload isolation

| Namespace | Purpose | Workloads |
|-----------|---------|-----------|
| `app` | Application tier | `web` Deployment, `web` / `web-nodeport` Services, HPA, ConfigMap, Secret, RBAC, HTTPRoute |
| `db` | Data tier | `postgres` Deployment + Service, Secrets, PV/PVCs, backup/restore Jobs, storage-check CronJob |
| `nginx-gateway` | Ingress/data plane | `web-gateway` Gateway and the NGINX Gateway Fabric data plane |

`app` and `db` are isolated by namespace-scoped RBAC and default-deny `NetworkPolicy` objects.
The database is never exposed through a NodePort or the Gateway.

### 3.3 Kubernetes topology

```mermaid
flowchart TB
    U([Client]) -->|"http(s)://app.local"| GW["NGINX Gateway Fabric<br/>namespace: nginx-gateway"]
    U -->|":31000"| NP["Service web-nodeport<br/>NodePort"]
    GW -->|"HTTPRoute web"| SVC["Service web<br/>ClusterIP :80"]
    NP --> SVC
    SVC --> P1["web pod 1 :3000"]
    SVC --> P2["web pod 2 :3000"]
    P1 -->|"postgres.db.svc.cluster.local:5432"| PS["Service postgres<br/>ClusterIP :5432"]
    P2 --> PS
    PS --> PG["postgres pod<br/>namespace: db"]
    PG --- PV[("PVC postgres-pvc<br/>PV postgres-pv 2Gi<br/>hostPath /mnt/data/postgres")]
    CJ["CronJob pg-backup<br/>daily 02:00"] -->|"pg_dump"| PS
    CJ --- BV[("PVC backup-pvc<br/>PV backup-pv 2Gi<br/>hostPath /mnt/data/pg-backup")]
    HPA["HPA web<br/>2–5 replicas @ 50% CPU"] -.-> P1
    HPA -.-> P2
```

### 3.4 Workload inventory

| File | Resources | Purpose |
|------|-----------|---------|
| `k8s/00-namespaces.yaml` | Namespace `app`, `db` | Workload isolation |
| `k8s/01-db-secret.yaml` | Secret `postgres-secret` | Database credentials (demo values) |
| `k8s/02-db-storage.yaml` | PV/PVC `postgres-pv`, `postgres-pvc`, `backup-pv`, `backup-pvc` | Persistent database and backup storage |
| `k8s/03-postgres.yaml` | Deployment + Service `postgres`, postgres-exporter sidecar | Database tier and metrics endpoint |
| `k8s/04-app-config.yaml` | ConfigMap `app-config`, Secret `app-db-secret` | Non-sensitive and sensitive app configuration |
| `k8s/05-app.yaml` | Deployment `web`, Service `web` (ClusterIP), Service `web-nodeport` (NodePort) | Application tier and internal/external access |
| `k8s/06-hpa.yaml` | HPA `web` | CPU-based autoscaling, 2–5 replicas |
| `k8s/07-rbac.yaml` | ServiceAccount, Role, RoleBinding `app-viewer` | Read-only namespace-scoped RBAC |
| `k8s/08-gateway.yaml` | Gateway `web-gateway`, HTTPRoute `web` | Gateway API HTTP/HTTPS routing for `app.local` |
| `k8s/09-networkpolicies.yaml` | Default-deny + allow rules in `app` and `db` | Pod and namespace network isolation |
| `k8s/10-db-cronjobs.yaml` | CronJobs `pg-backup`, `pg-storage-check` | Automated backup and storage capacity monitoring |
| `k8s/ops/pg-restore-job.yaml` | Job `pg-restore` | On-demand restore from `latest.sql` |

### 3.5 Application deployment behaviour

| Setting | Value |
|---------|-------|
| Image | `docker.io/zawad131/node-pg-app:v1` |
| Replicas | `2` (HPA `minReplicas: 2`, `maxReplicas: 5`) |
| Strategy | RollingUpdate, `maxSurge: 1`, `maxUnavailable: 0` |
| Requests | `cpu: 50m`, `memory: 64Mi` |
| Limits | `cpu: 200m`, `memory: 128Mi` |
| Readiness probe | `GET /ready` on port `3000`, every `5s` |
| Liveness probe | `GET /healthz` on port `3000`, every `10s` after `5s` |
| Eviction toleration | `node.kubernetes.io/unreachable` / `not-ready`, `tolerationSeconds: 30` |

The short `tolerationSeconds` makes pod rescheduling after a worker-node failure visible quickly
instead of waiting for the default 300 seconds.

### 3.6 Database deployment behaviour

| Setting | Value |
|---------|-------|
| Image | `postgres:16-alpine` |
| Strategy | `Recreate` (single writer, RWO volume) |
| Data directory | `/var/lib/postgresql/data/pgdata` |
| Requests / limits | `cpu: 100m / 500m`, `memory: 256Mi / 512Mi` |
| Probes | `pg_isready -U appuser -d appdb` (readiness + liveness) |
| Metrics sidecar | `prometheuscommunity/postgres-exporter:v0.17.1` on `:9187` |
| Persistence | `postgres-pvc` (2 GiB) mounted at `/var/lib/postgresql/data` |

---

## 4. Networking

### 4.1 Cluster network ranges (k3s defaults)

| Range | Purpose |
|-------|---------|
| `10.42.0.0/16` | Pod network (Flannel) |
| `10.43.0.0/16` | Service ClusterIP network |
| Node IPs | Provided by the host network; NodePorts are exposed on every node |

These values are the k3s defaults. If the cluster is built with kubeadm or custom CIDRs, use the
CIDRs configured at cluster creation.

### 4.2 DNS and service discovery

CoreDNS resolves:

| Name | Resolves to |
|------|-------------|
| `web` / `web.app.svc.cluster.local` | ClusterIP of the `web` Service |
| `postgres` / `postgres.db.svc.cluster.local` | ClusterIP of the `postgres` Service |
| `postgres.db` | Short cross-namespace form |
| `kubernetes.default.svc` | API server Service |

The application ConfigMap uses the fully qualified name
`postgres.db.svc.cluster.local`, which avoids ambiguity and survives namespace moves.

### 4.3 External access paths

| Path | Endpoint | Use |
|------|----------|-----|
| Gateway API (HTTP) | `http://app.local` | Primary production-style entry point |
| Gateway API (HTTPS) | `https://app.local` | TLS listener using secret `app-tls` |
| NodePort | `http://<any-node-ip>:31000` | Direct access without DNS or gateway |
| Port-forward | `kubectl -n app port-forward svc/web 8080:80` | Local debugging only |

The Gateway is defined in the `nginx-gateway` namespace and routes to the `web` Service in `app`
through an `HTTPRoute`. `app.local` must resolve to a cluster node (or to the Gateway data-plane
address) via DNS or `/etc/hosts`.

### 4.4 Required ports

| Port | Protocol | Component | Exposure |
|------|----------|-----------|----------|
| `6443` | TCP | Kubernetes API server | Cluster network / admin only |
| `80` | TCP | NGINX Gateway Fabric HTTP listener | External |
| `443` | TCP | NGINX Gateway Fabric HTTPS listener | External |
| `31000` | TCP | `web-nodeport` NodePort | External (demo) |
| `8472` | UDP | Flannel VXLAN | Node-to-node |
| `10250` | TCP | kubelet API | Node-to-node / control plane |
| `2379–2380` | TCP | etcd (if external etcd is used) | Control plane only |
| `3000` | TCP | Node.js app | Cluster-internal only |
| `5432` | TCP | PostgreSQL | Cluster-internal only (`db` namespace) |
| `9187` | TCP | postgres-exporter | Cluster-internal only |

Firewall rules documented in this table are the minimum needed for a working cluster. On a
cloud provider, also allow the provider's load-balancer health-check ranges if a `LoadBalancer`
Service is used.

Example host-firewall rules (adjust to your distribution/provider):

```bash
# Every node: external application access
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 31000/tcp       # NodePort demo

# Control plane: Kubernetes API and cluster membership
sudo ufw allow 6443/tcp
sudo ufw allow 8472/udp        # Flannel VXLAN
sudo ufw allow 10250/tcp       # kubelet

# Only if using an external etcd cluster
sudo ufw allow 2379:2380/tcp
```

Do not expose `3000`, `5432` or `9187` outside the cluster. The application and database are
reachable through Services and Gateway/NodePort only.

### 4.5 NetworkPolicy model

`app` namespace:

| Policy | Direction | Allow |
|--------|-----------|-------|
| `default-deny` | Ingress + Egress | Nothing (baseline) |
| `allow-dns` | Egress | UDP/TCP `53` to CoreDNS in `kube-system` |
| `web` | Ingress | TCP `3000` from any source (Gateway, NodePort, in-cluster) |
| `web` | Egress | TCP `5432` to `postgres` pods in `db` |

`db` namespace:

| Policy | Direction | Allow |
|--------|-----------|-------|
| `default-deny` | Ingress + Egress | Nothing (baseline) |
| `allow-dns` | Egress | UDP/TCP `53` to CoreDNS |
| `postgres` | Ingress | TCP `5432` from `app/web` pods and from pods labelled `role=db-client` in `db` |
| `db-client` | Egress | TCP `5432` to `postgres` pods |

The `role=db-client` label is used by the backup CronJob and restore Job, allowing them to reach
the database without opening it to the whole cluster.

---

## 5. Storage Architecture

| Volume | Type | Capacity | Node | Mount |
|--------|------|----------|------|-------|
| `postgres-pv` | `hostPath` (`/mnt/data/postgres`, `DirectoryOrCreate`) | 2 GiB | `k8s-worker1` | `postgres-pvc` → `/var/lib/postgresql/data` |
| `backup-pv` | `hostPath` (`/mnt/data/pg-backup`, `DirectoryOrCreate`) | 2 GiB | `k8s-worker1` | `backup-pvc` → `/backup` in backup/restore jobs |

Both PVs use `storageClassName: manual`, `ReadWriteOnce`, and `nodeAffinity` to `k8s-worker1`.
This keeps the database on local disk and makes the persistence model explicit for the assessment.
It is **not** production-grade: a `hostPath` volume ties the database to one node and provides no
replication. A production deployment would use a CSI-backed StorageClass, a managed database, or
a replicated database operator.

The backup volume is intentionally separate from the database volume so that a corrupt database
directory does not automatically destroy the dumps. Both volumes are still on the same node, so
an off-site copy is required for true disaster recovery (see
[`disaster-recovery.md`](./disaster-recovery.md)).

---

## 6. Security Architecture (Task 7)

| Control | Implementation | Status |
|---------|----------------|--------|
| Namespace isolation | `app` and `db` namespaces | Implemented |
| RBAC | `app-viewer` ServiceAccount + Role + RoleBinding, read-only in `app` only | Implemented |
| Network isolation | Default-deny + least-privilege policies in both namespaces | Implemented |
| Database credentials | Kubernetes `Secret` (`postgres-secret`, `app-db-secret`) | Implemented (demo values) |
| External TLS | Gateway HTTPS listener referencing `app-tls`; self-signed certificate procedure documented | Configured; certificate not committed |
| Resource limits | CPU/memory requests and limits on app, database and exporter | Implemented |
| Privileged containers | No privileged containers defined | Not explicitly enforced |
| Pod security context | No `securityContext` / Pod Security Admission labels yet | Not implemented |
| ResourceQuota / LimitRange | Not defined | Not implemented |
| Secret encryption at rest | Not configured | Not implemented |
| Firewall/port documentation | Documented in this file | Implemented |
| Backup/DR documentation | [`disaster-recovery.md`](./disaster-recovery.md) | Implemented |
| Deployment/troubleshooting docs | This file, [`deployment.md`](./deployment.md), [`troubleshooting.md`](./troubleshooting.md) | Implemented |

The demo credentials are committed in the manifests for reproducibility. Before any real
deployment they must be rotated and supplied through a secret manager (for example Sealed
Secrets, External Secrets Operator, or a cloud secret store).

---

## 7. Observability Architecture

| Capability | Current state |
|------------|---------------|
| Container health | Docker health checks and Kubernetes liveness/readiness probes |
| Application logs | `docker compose logs` / `kubectl logs` |
| Database metrics | `postgres-exporter` sidecar on `:9187` |
| Cluster metrics | metrics-server (used by HPA) |
| Prometheus / Grafana | Not deployed in this repository |
| Centralised logging (Loki/ELK) | Not deployed in this repository |
| Alerting | Not deployed in this repository |

The exporter exposes database metrics, but nothing scrapes them yet. The planned Task 6 stack is:

```mermaid
flowchart LR
    MS[metrics-server] --> P[Prometheus]
    NE[node-exporter] --> P
    KSM[kube-state-metrics] --> P
    PE[postgres-exporter :9187] --> P
    P --> G[Grafana dashboards]
    P --> A[Alertmanager]
    PODS[Pod logs] --> PT[Promtail/Alloy] --> L[Loki] --> G
```

This is **not deployed** in the repository. Task 6 remains open; see the README checklist for the
exact gaps.

---

## 8. CI/CD Architecture

Task 5 is implemented in [`Task05/`](../Task05) as a GitHub Actions workflow running on a
self-hosted Linux runner. Every push to `main` follows this path:

```mermaid
flowchart LR
    P[Developer push to main] --> G[GitHub repository]
    G --> CI[GitHub Actions<br/>self-hosted runner]
    CI --> B[Build image<br/>vN-shortsha]
    B --> S[Trivy scan<br/>HIGH/CRITICAL]
    S --> R[Push to Docker Hub]
    R --> D[Deploy to k3d<br/>set image + APP_VERSION]
    D --> H[Rollout status<br/>120s timeout]
    H --> HC[Post-deploy health check<br/>curl /healthz]
    HC -->|success| OK[Complete]
    H -->|failure| RB[rollout undo]
    HC -->|failure| RB
```

The pipeline builds the minimal Node.js service in `Task05/app/`, tags the image
`v<run_number>-<short_sha>`, and pushes `zawad131/minimal-node-app` to Docker Hub. The Deployment
uses a rolling update strategy (`maxSurge: 1`, `maxUnavailable: 0`) and readiness/liveness probes,
so a failed release never receives traffic; `kubectl rollout status` gates the pipeline, and
`kubectl rollout undo` reverts the Deployment when the rollout or the health check fails.

The same pipeline applies to the Task 2 application: change `IMAGE_NAME`, the `Dockerfile` and the
health path, and point `kubectl set image` at `deployment/web` in namespace `app`. Registry
credentials live in GitHub secrets (`DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`); the self-hosted
runner supplies the kubeconfig. Full usage and evidence are in
[`Task05/README.md`](../Task05/README.md).

---

## 9. Design Decisions and Limitations

| Decision | Reason | Limitation |
|----------|--------|------------|
| Dummy Node.js app | Application choice was not mandatory; keeps focus on infrastructure | Not a real open-source workload |
| Compose project in `docker/` | Separates Task 1 from the Kubernetes work | Network/image names get the `docker_` prefix |
| k3s instead of kubeadm | Fast three-node bootstrap, built-in CoreDNS/metrics-server | k3s-specific defaults; manifests remain standard |
| Flannel | k3s default, no extra install | Flannel provides connectivity only; NetworkPolicy enforcement comes from the k3s kube-router controller |
| `hostPath` PVs | Simple, dependency-free persistence for the assessment | Node-bound, no replication, no dynamic provisioning |
| Single PostgreSQL instance | Matches the 15-mark requirement; simple to operate | No HA/failover; bonus primary-replica work not done |
| `Recreate` DB strategy | Avoids two writers on a RWO volume | Short downtime during database rollout |
| NodePort `31000` | Easy external demo access | Not a production ingress pattern |
| Gateway API + TLS | Modern ingress abstraction and HTTPS demo | Requires NGINX Gateway Fabric and a TLS secret |
| Demo secrets in Git | Reproducible assessment environment | Must be replaced before real use |

---

## 10. Related Documentation

| Document | Contents |
|----------|----------|
| [`deployment.md`](./deployment.md) | Step-by-step Docker and Kubernetes deployment |
| [`troubleshooting.md`](./troubleshooting.md) | Diagnostic workflows and fixes |
| [`disaster-recovery.md`](./disaster-recovery.md) | Backup, restore and recovery runbooks |
| [`task_1_docker_documentation.md`](./task_1_docker_documentation.md) | Task 1 network/deployment evidence |
| [`task_1_docker_container_logs.txt`](./task_1_docker_container_logs.txt) | Task 1 container logs |
