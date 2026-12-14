# DevOps Assessment — Docker & Kubernetes Infrastructure

A small **Node.js + PostgreSQL** application deployed two ways, plus an automated delivery pipeline:

1. **Docker Compose** — a three-tier stack with Nginx, a Node.js API and PostgreSQL.
2. **Kubernetes** — a three-node k3s cluster with Gateway API ingress, NetworkPolicies,
   persistent storage, backups and RBAC.
3. **CI/CD (Task 5)** — a GitHub Actions pipeline that builds, scans, tags, pushes and rolls out
   the container image to Kubernetes, with a health check and automatic rollback.

> **Note on the application:** the workload is a purpose-built dummy application rather than a
> large open-source project. Selecting an existing open-source application was not a mandatory
> requirement, and the assessment focus is the infrastructure. The Docker version is an Express
> app that counts visits; the Kubernetes version exposes `/items`, `/healthz`, `/ready` and
> `/slow` to make load balancing, probes and the 504 demo easy to observe.

---

## Repository Layout

```text
.
├── app/                              # Express app used by Docker Compose
│   ├── package.json
│   └── src/server.js
├── docker/                           # Task 1
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── .env.example
│   └── nginx/nginx.conf
├── kubernetes/                       # Tasks 2–4, 7
│   ├── app/                          # App image used by Kubernetes
│   │   ├── Dockerfile
│   │   ├── package.json
│   │   └── server.js
│   └── k8s/
│       ├── 00-namespaces.yaml
│       ├── 01-db-secret.yaml
│       ├── 02-db-storage.yaml
│       ├── 03-postgres.yaml
│       ├── 04-app-config.yaml
│       ├── 05-app.yaml
│       ├── 06-hpa.yaml
│       ├── 07-rbac.yaml
│       ├── 08-gateway.yaml
│       ├── 09-networkpolicies.yaml
│       ├── 10-db-cronjobs.yaml
│       └── ops/pg-restore-job.yaml
├── documentation/
│   ├── architecture.md
│   ├── deployment.md
│   ├── troubleshooting.md
│   ├── disaster-recovery.md
│   ├── task_1_docker_documentation.md
│   └── task_1_docker_container_logs.txt
├── Task05/                           # Task 5 — CI/CD
│   ├── .github/workflows/deploy.yml  # build → scan → push → deploy → health check → rollback
│   ├── app/                          # Minimal Node.js service
│   ├── k8s/                          # Deployment + Service
│   ├── scripts/setup-k3d.sh          # 3-node k3d cluster
│   ├── Dockerfile
│   ├── pipeline_flow_pic.png         # successful GitHub Actions run
│   └── README.md
└── README.md
```

---

## Architecture at a Glance

```mermaid
flowchart LR
    U([Client]) -->|"HTTP :80"| N["Nginx<br/>docker_app_net"]
    N --> A["Node.js API :3000"]
    A --> D[("PostgreSQL :5432<br/>docker_pgdata")]

    subgraph Docker["Docker Compose (Task 1)"]
        N
        A
        D
    end
```

```mermaid
flowchart TB
    C([Client]) -->|"app.local :80/:443"| G["NGINX Gateway Fabric"]
    C -->|":31000"| NP["NodePort web-nodeport"]
    G --> S["Service web (ClusterIP)"]
    NP --> S
    S --> W1["web pod 1"]
    S --> W2["web pod 2"]
    W1 --> P["Service postgres (ClusterIP)"]
    W2 --> P
    P --> PG[("postgres pod<br/>postgres-pvc")]
    CJ["pg-backup CronJob"] --> PG
    CJ --> B[("backup-pvc")]

    subgraph K8s["Kubernetes — k3s (Tasks 2–4, 7)"]
        G
        NP
        S
        W1
        W2
        P
        PG
        CJ
        B
    end
```

Full details: [`documentation/architecture.md`](./documentation/architecture.md).

---

## Quick Start

### Docker Compose

```bash
cd docker
cp .env.example .env          # set DB_PASSWORD
docker compose up -d --build
docker compose ps
curl -i http://localhost/
```

Only port `80` is published. Stop with `docker compose down` (keeps data) or
`docker compose down -v` (deletes data).

### Kubernetes

```bash
# 1. Three-node k3s cluster, NGINX Gateway Fabric and image build are covered in the deployment guide.
cd kubernetes
kubectl apply -f k8s/00-namespaces.yaml
kubectl apply -f k8s/01-db-secret.yaml
kubectl apply -f k8s/02-db-storage.yaml
kubectl apply -f k8s/03-postgres.yaml
kubectl apply -f k8s/04-app-config.yaml
kubectl apply -f k8s/05-app.yaml
kubectl apply -f k8s/06-hpa.yaml
kubectl apply -f k8s/07-rbac.yaml
kubectl apply -f k8s/08-gateway.yaml
kubectl apply -f k8s/09-networkpolicies.yaml
kubectl apply -f k8s/10-db-cronjobs.yaml

kubectl -n db rollout status deployment/postgres
kubectl -n app rollout status deployment/web
curl http://<node-ip>:31000/
```

The PostgreSQL PVs are pinned to the node named `k8s-worker1`. Change the `nodeAffinity` in
`k8s/02-db-storage.yaml` if your worker has a different hostname.

---

## Documentation

| Document | What it covers |
|----------|----------------|
| [`architecture.md`](./documentation/architecture.md) | Docker and Kubernetes topology, networking, storage, security, observability, design decisions |
| [`deployment.md`](./documentation/deployment.md) | Docker Compose steps, three-node k3s bootstrap, NGINX Gateway Fabric, TLS, manifest order, verification, rollback, teardown |
| [`troubleshooting.md`](./documentation/troubleshooting.md) | Pod/service/DNS/Gateway/NetworkPolicy/NodePort/database diagnostics, required Task 3 scenarios, diagnostic bundle |
| [`disaster-recovery.md`](./documentation/disaster-recovery.md) | RPO/RTO, backup and restore procedures, node failure, corruption, namespace loss, full cluster loss, validation checklist |
| [`task_1_docker_documentation.md`](./documentation/task_1_docker_documentation.md) | Task 1 network and deployment evidence with command output |
| [`task_1_docker_container_logs.txt`](./documentation/task_1_docker_container_logs.txt) | Raw Task 1 container logs |

---

## Task Completion Checklist

Legend:

- ✅ **Done** — implemented in the repository and ready to demonstrate.
- ⚠️ **Partial** — configuration exists, but a required piece or live evidence is still missing.
- ❌ **Not implemented** — no artifact in this repository.

> The checklist reflects the **actual files in this repository**. Cluster-level demonstrations
> (node failure, rollback, restore) are configured and documented, but their live command output
> must be captured on the running cluster for final submission.

### Summary

| Task | Status | Notes |
|------|--------|-------|
| Task 1 — Docker & Containerization | ✅ Done | Full Compose stack, network, volume, health checks, limits, logs |
| Task 2 — Kubernetes Cluster & Deployment | ✅ Done | 3-node k3s, Deployments, Services, Gateway, ConfigMaps/Secrets, HPA, probes, RBAC, node-failure tolerations |
| Task 3 — Networking & Load Balancing | ✅ Done | Flannel/CoreDNS, NGINX Gateway Fabric, NodePort, NetworkPolicies, TLS config, troubleshooting guide |
| Task 4 — Database & Storage | ✅ Done | PostgreSQL, PV/PVC, Secrets, backup CronJob, restore Job, exporter, storage check; database metric scraping waits on Task 6; bonus HA not attempted |
| Task 5 — Application & CI/CD | ✅ Done | GitHub Actions pipeline: build, Trivy scan, version tag, Docker Hub push, k3d rollout, health check, auto-rollback |
| Task 6 — Monitoring, Logging & Troubleshooting | ⚠️ Partial | Probes + postgres-exporter only; no Prometheus/Grafana/Loki/alerting |
| Task 7 — Security & Documentation | ⚠️ Partial | RBAC, secrets, NetworkPolicies, TLS, limits and docs done; no securityContext/PSA/ResourceQuota |

---

### Task 1 — Docker & Containerization (15 marks) — ✅ Done

- [x] Install and configure Docker Engine — documented prerequisite; Docker Compose v2 used.
- [x] Deploy an existing application using Docker — `docker/Dockerfile`, `docker/docker-compose.yml`.
- [x] Create a custom Docker network — `app_net` bridge, actual name `docker_app_net`.
- [x] Configure application environment variables — `docker/.env`, `.env.example`, Compose `environment`.
- [x] Configure Docker volumes for persistent data — `docker_pgdata` → `/var/lib/postgresql/data`.
- [x] Implement Docker health checks — health checks on `pg_db`, `node_app`, `nginx_proxy`.
- [x] Create a Compose configuration with application, PostgreSQL and Nginx — three services with `depends_on` health gating.
- [x] Configure container restart policies — `restart: unless-stopped` on all services.
- [x] Configure container resource limitations — CPU/memory limits and reservations under `deploy.resources`.
- [x] Demonstrate container-to-container communication — `ping app`, `ping db`, end-to-end `curl` output captured.

**Deliverables:** Dockerfile, `docker-compose.yml`, network configuration, container logs and
deployment documentation are all present in [`docker/`](./docker) and
[`documentation/task_1_docker_documentation.md`](./documentation/task_1_docker_documentation.md).

---

### Task 2 — Kubernetes Cluster & Deployment (20 marks) — ✅ Done

- [x] Deploy a minimum three-node cluster (1 control plane, 2 workers) — k3s topology documented in `architecture.md` and `deployment.md`.
- [x] Use kubeadm or K3s — k3s bootstrap commands in `deployment.md` §B.2.
- [x] Configure a CNI plugin — k3s default Flannel; manifests work with Calico/Cilium too.
- [x] Deploy the application using Kubernetes Deployments — `k8s/05-app.yaml`.
- [x] Configure ClusterIP and NodePort services — `web` (ClusterIP) and `web-nodeport` (`:31000`).
- [x] Configure Ingress or Gateway API — `k8s/08-gateway.yaml` (Gateway + HTTPRoute) with NGINX Gateway Fabric.
- [x] Configure ConfigMaps and Secrets — `k8s/04-app-config.yaml`, `k8s/01-db-secret.yaml`.
- [x] Configure CPU and memory requests and limits — web, postgres and exporter resources set.
- [x] Implement Horizontal Pod Autoscaler — `k8s/06-hpa.yaml`, 2–5 replicas at 50% CPU.
- [x] Configure liveness and readiness probes — `/healthz` and `/ready`; `pg_isready` for PostgreSQL.
- [x] Demonstrate rolling updates and rollback — RollingUpdate `maxSurge: 1`, `maxUnavailable: 0`; `kubectl rollout undo` documented.
- [x] Configure Kubernetes RBAC — `app-viewer` ServiceAccount/Role/RoleBinding, `k8s/07-rbac.yaml`.
- [x] Demonstrate pod rescheduling after a worker-node failure — `unreachable`/`not-ready` tolerations with `tolerationSeconds: 30`; procedure in `troubleshooting.md` §6.
- [x] Configure namespace-based workload isolation — separate `app` and `db` namespaces plus NetworkPolicies.

**Deliverables:** YAML manifests, cluster architecture diagram (Mermaid in `architecture.md`),
deployment configuration, RBAC configuration and Kubernetes troubleshooting documentation.

> Capture live output for the rolling update, rollback and node-failure demos before submission.

---

### Task 3 — Networking & Load Balancing (15 marks) — ✅ Done

- [x] Configure Kubernetes pod networking — Flannel overlay, k3s defaults documented.
- [x] Configure internal DNS resolution using CoreDNS — FQDNs such as `postgres.db.svc.cluster.local`; DNS troubleshooting section.
- [x] Deploy NGINX Gateway Fabric — installation steps in `deployment.md` §B.3 and Gateway/HTTPRoute manifests.
- [x] Configure external access to the application — Gateway (`app.local`) and NodePort (`:31000`).
- [x] Configure DNS records for the application — `app.local` mapping documented for `/etc/hosts`/DNS.
- [x] Configure TLS/SSL certificates — HTTPS listener plus self-signed certificate procedure (no public CA required).
- [x] Implement Kubernetes NetworkPolicies — default-deny, DNS allow, app→DB allow, DB client allow.
- [x] Configure application-to-database communication — `postgres.db.svc.cluster.local:5432`, namespace-scoped policy.
- [x] Configure load balancing across application replicas — 2 replicas behind the `web` Service, HPA up to 5.
- [x] Demonstrate troubleshooting of pod-to-pod, pod-to-service, DNS, 502/504, connectivity and NodePort/LoadBalancer — all covered in `troubleshooting.md`.

---

### Task 4 — Database & Storage Management (15 marks) — ✅ Done

- [x] Deploy PostgreSQL inside Kubernetes — `k8s/03-postgres.yaml`.
- [x] Configure PersistentVolumes and PersistentVolumeClaims — `postgres-pv`/`postgres-pvc` and `backup-pv`/`backup-pvc`.
- [x] Configure database credentials using Kubernetes Secrets — `postgres-secret`, `app-db-secret`.
- [x] Configure database resource requests and limits — `100m/500m` CPU, `256Mi/512Mi` memory.
- [x] Configure automated database backup — `pg-backup` CronJob daily at 02:00, 7-day retention.
- [x] Demonstrate database restoration — `ops/pg-restore-job.yaml` plus runbook in `disaster-recovery.md` (capture the live output).
- [x] Configure database monitoring — postgres-exporter sidecar on `:9187`; scraping/dashboards await Task 6.
- [x] Implement database access restrictions — NetworkPolicy allows only `app=web` and `role=db-client`.
- [x] Verify data persistence after database pod restart — PVC-backed `PGDATA`; verification commands in `deployment.md` §B.9.
- [x] Configure storage capacity monitoring — `pg-storage-check` CronJob every 15 minutes, fails above 80%.
- [x] Document database recovery procedures — `disaster-recovery.md`.
- [ ] Bonus: PostgreSQL primary-replica architecture — not implemented.
- [ ] Bonus: Configure database replication — not implemented.
- [ ] Bonus: Demonstrate database failover — not implemented.

---

### Task 5 — Application Deployment & CI/CD (15 marks) — ✅ Done

Implemented in [`Task05/`](./Task05) with a GitHub Actions pipeline running on a self-hosted
runner. Full documentation, including the pipeline screenshot and runner log, is in
[`Task05/README.md`](./Task05/README.md).

> The pipeline runs in the separate `ci_cd_pipeline_practice` repository. Because GitHub only reads
> `.github/workflows/` from a repository root, move `Task05/.github/workflows/deploy.yml` to the
> root (and adjust the build context) to enable it in this repository.

- [x] Select an application — minimal Node.js service in `Task05/app/` (the pipeline is image-agnostic).
- [x] Build a Docker image — `Task05/Dockerfile` (`node:26-alpine`, non-root user); built by the `Build Docker image` step.
- [x] Push the image to Docker Hub — `zawad131/minimal-node-app`, pushed by the `Push to Docker Hub` step.
- [x] Create a CI/CD pipeline using Jenkins or GitHub Actions — `.github/workflows/deploy.yml`, triggered on push to `main`.
- [x] Automate Docker image building — every pipeline run builds the image.
- [x] Automate image pushing to the registry — `docker login` + `docker push`, gated on the Trivy scan passing.
- [x] Automate Kubernetes deployment — `kubectl apply`, `set image`, `set env`, `rollout status --timeout=120s`.
- [x] Implement image version tagging — `v<run_number>-<short_sha>`, also injected as `APP_VERSION`.
- [x] Configure rolling deployment — `RollingUpdate`, `maxSurge: 1`, `maxUnavailable: 0`, 2 replicas.
- [x] Implement deployment rollback — automatic `kubectl rollout undo` when the deploy or health step fails (plus manual `--to-revision`).
- [x] Implement a post-deployment health check — port-forward to the Service and assert `/healthz` returns `"status":"ok"`; Trivy adds a pre-deploy security gate.

**Deliverables:** `Task05/Dockerfile`, `Task05/.github/workflows/deploy.yml`,
`Task05/k8s/deployment.yaml`, `Task05/k8s/service.yaml`, `Task05/scripts/setup-k3d.sh`, the
pipeline screenshot `Task05/pipeline_flow_pic.png` and the task guide
[`Task05/README.md`](./Task05/README.md).

---

### Task 6 — Monitoring, Logging & Troubleshooting (10 marks) — ⚠️ Partial

- [ ] Deploy Prometheus — not deployed.
- [ ] Deploy Grafana — not deployed.
- [ ] Monitor Kubernetes cluster health — metrics-server exists for HPA, but no dashboards/alerts.
- [ ] Monitor CPU, memory, disk and network utilization — `kubectl top` only; no retained metrics.
- [x] Monitor application pod health — liveness/readiness probes and rollout status (partial: no monitoring stack).
- [ ] Configure centralized logging using Loki or the ELK stack — not deployed; logs are read per pod.
- [ ] Create Grafana dashboards — not created.
- [ ] Configure Prometheus alerting — not configured.
- [x] Monitor database availability and performance — postgres-exporter sidecar exposes metrics on `:9187` (partial: no Prometheus scrape).
- [ ] Demonstrate troubleshooting using metrics and logs — troubleshooting guide exists, but no metrics/logging stack to demonstrate with.

**Remaining work:** deploy kube-prometheus-stack, Grafana dashboards, Alertmanager rules and
Loki/Promtail (or the ELK stack); scrape the `postgres:9187` exporter and add a database
availability alert.

---

### Task 7 — Infrastructure Security & Documentation (10 marks) — ⚠️ Partial

- [x] Configure Kubernetes RBAC — `app-viewer` read-only Role/RoleBinding in `app`.
- [ ] Restrict privileged container execution — no Pod Security Admission labels or admission policy.
- [ ] Configure container security contexts — no `securityContext` (non-root, dropped capabilities, read-only root filesystem).
- [x] Secure database credentials — Kubernetes Secrets; note the demo values are committed and must be rotated.
- [x] Configure TLS for external traffic — Gateway HTTPS listener and self-signed certificate procedure.
- [x] Document firewall rules and required ports — `architecture.md` §4.4.
- [ ] Configure Kubernetes resource quotas and limits — requests/limits exist, but no `ResourceQuota` or `LimitRange`.
- [x] Document backup and disaster recovery procedures — `disaster-recovery.md`.
- [x] Document infrastructure architecture — `architecture.md`.
- [x] Provide deployment and troubleshooting documentation — `deployment.md`, `troubleshooting.md`.

**Remaining work:** add namespace labels for Pod Security Admission (`pod-security.kubernetes.io/enforce: restricted`),
`securityContext` blocks for the app/database/exporter, `ResourceQuota` and `LimitRange` objects,
and a real secret-management solution.

---

## Known Gaps / Next Steps

| Priority | Gap | Suggested fix |
|----------|-----|---------------|
| High | No Prometheus/Grafana/Loki (Task 6) | Install kube-prometheus-stack and Loki/Promtail; scrape `postgres:9187` |
| High | Demo secrets committed | Rotate credentials and use Sealed Secrets/External Secrets |
| Medium | No container security contexts / PSA (Task 7) | Add `securityContext`, namespace PSA labels, `ResourceQuota`, `LimitRange` |
| Medium | No off-site backups | Upload dumps to S3/MinIO; test restores regularly |
| Medium | `hostPath` PVs pin PostgreSQL to `k8s-worker1` | Use a CSI StorageClass or a replicated database |
| Low | Pipeline targets a local k3d cluster | Point the workflow at a shared cluster and store `KUBECONFIG` as a secret for hosted runners |
| Low | No database HA/replication bonus | Add a primary/replica setup with failover |
| Low | TLS secret not in Git | Expected: generate it on the cluster; document issuance/rotation |

---

## Verification Commands

```bash
# Docker
cd docker && docker compose ps && curl -i http://localhost/

# Kubernetes
kubectl get nodes -o wide
kubectl -n app get deploy,pod,svc,hpa
kubectl -n db  get deploy,pod,svc,pvc,pv,cronjob
kubectl get gateway,httproute -A
kubectl get networkpolicy -A
kubectl -n app rollout status deployment/web
kubectl -n db rollout status deployment/postgres

# CI/CD (Task 5)
gh run list --workflow=deploy.yml --limit 5     # in the ci_cd_pipeline_practice repo
kubectl get deploy,po,svc -l app=minimal-node-app
kubectl rollout history deployment/minimal-node-app
curl -s http://127.0.0.1:8080/healthz   # after: kubectl port-forward svc/minimal-node-app-svc 8080:80
```

Detailed checks: [`documentation/deployment.md`](./documentation/deployment.md).
Failure diagnosis: [`documentation/troubleshooting.md`](./documentation/troubleshooting.md).
CI/CD guide: [`Task05/README.md`](./Task05/README.md).
