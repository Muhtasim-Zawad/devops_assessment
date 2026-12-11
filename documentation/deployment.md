# Deployment Guide

This guide covers both deployment targets:

- **Part A** — Docker Compose stack (Task 1).
- **Part B** — Kubernetes cluster and application (Tasks 2–4, 7).

Run every command from the repository root unless a step says otherwise.

```text
devops_assessment/
├── app/                 # Express application used by Docker
├── docker/              # Dockerfile, docker-compose.yml, nginx config, .env
├── kubernetes/
│   ├── app/             # Application used by Kubernetes
│   └── k8s/             # Kubernetes manifests
└── documentation/
```

---

## Part A — Docker Compose (Task 1)

### A.1 Prerequisites

| Requirement | Check |
|-------------|-------|
| Docker Engine | `docker version` |
| Docker Compose plugin (v2) | `docker compose version` |
| Port `80` free on the host | `ss -ltnp \| grep ':80 '` |
| Repository checked out with `app/` and `docker/` present | `ls app docker` |

### A.2 Configure environment variables

The compose stack reads `docker/.env`. Create it from the template:

```bash
cd docker
cp .env.example .env
```

Then edit `docker/.env`:

```dotenv
PORT=3000
DB_HOST=db
DB_PORT=5432
DB_USER=appuser
DB_PASSWORD=replace-with-a-strong-password
DB_NAME=appdb
```

`DB_HOST=db` is the Compose service name, not `localhost`: containers communicate over the
`docker_app_net` bridge network using Docker's embedded DNS.

> `docker/.env` is git-ignored. Only `docker/.env.example` is tracked. Never commit real
> credentials.

### A.3 Build and start

```bash
cd docker
docker compose up -d --build
```

What happens:

1. `postgres:16-alpine` and `nginx:1.27-alpine` are pulled; `docker-app` is built from
   `docker/Dockerfile` using the repository root as build context.
2. The `docker_app_net` bridge network and the `docker_pgdata` volume are created.
3. `pg_db` starts and must pass its `pg_isready` health check.
4. `node_app` starts only after the database is healthy; its `/health` endpoint queries PostgreSQL.
5. `nginx_proxy` starts only after the API is healthy and listens on host port `80`.

### A.4 Verify the deployment

```bash
docker compose ps
curl -i http://localhost/
```

Expected:

- All three containers show `Up ... (healthy)`.
- `curl` returns `HTTP/1.1 200 OK` with a JSON body similar to:

```json
{"message":"Node.js -> PostgreSQL via Nginx reverse proxy is working","totalVisits":36}
```

`totalVisits` increments on every request, proving the full request path and database writes work.

Check container-to-container connectivity explicitly:

```bash
docker exec nginx_proxy ping -c 2 app
docker exec node_app ping -c 2 db
```

Check that internal ports are **not** published:

```bash
curl http://localhost:3000/   # expected: connection refused
curl http://localhost:5432/   # expected: connection refused
```

Only port `80` is published by design.

### A.5 Logs and operations

| Task | Command |
|------|---------|
| Show status | `docker compose ps` |
| Follow all logs | `docker compose logs -f` |
| Follow one service | `docker compose logs -f app` |
| Restart one service | `docker compose restart app` |
| Rebuild after code change | `docker compose up -d --build` |
| Stop, keep data | `docker compose down` |
| Inspect network | `docker network inspect docker_app_net` |
| Inspect volume | `docker volume inspect docker_pgdata` |

### A.6 Teardown and clean redeploy

Keep the database volume:

```bash
cd docker
docker compose down
docker compose up -d --build
```

Full reset (destroys database data and built/pulled images):

```bash
cd docker
docker compose down --volumes --rmi all --remove-orphans
docker compose up -d --build
```

Use `--volumes` only when a data reset is intended. `--rmi all` removes the locally built
`docker-app` and the pulled images; `--rmi local` keeps the pulled base images.

### A.7 Task 1 evidence

- Network/deployment walkthrough: [`task_1_docker_documentation.md`](./task_1_docker_documentation.md)
- Raw container logs: [`task_1_docker_container_logs.txt`](./task_1_docker_container_logs.txt)

---

## Part B — Kubernetes (Tasks 2–4, 7)

### B.1 Prerequisites

| Requirement | Notes |
|-------------|-------|
| Three Linux nodes (1 control plane, 2 workers) | 2 vCPU / 2 GiB RAM per node is enough for this stack |
| Unique hostnames, resolvable between nodes | Example: `k8s-control-plane`, `k8s-worker1`, `k8s-worker2` |
| `kubectl` on the admin machine | Same minor version as the cluster |
| `helm` | Used to install NGINX Gateway Fabric |
| Container registry access | Docker Hub account or another registry |
| Ports open | `6443/tcp`, `80/tcp`, `443/tcp`, `31000/tcp`, `8472/udp`, `10250/tcp` |

The manifests are standard Kubernetes YAML. The reference cluster uses **k3s** because it
provides the control plane, Flannel CNI, CoreDNS and metrics-server in one installation. Equivalent
steps work for kubeadm with Calico/Cilium; only the cluster bootstrap changes.

### B.2 Bootstrap the three-node k3s cluster

On the **control-plane node**:

```bash
curl -sfL https://get.k3s.io | \
  INSTALL_K3S_EXEC="--write-kubeconfig-mode 644 --disable traefik" sh -
```

`--disable traefik` avoids a conflict with NGINX Gateway Fabric on ports 80/443. k3s still
installs Flannel, CoreDNS and metrics-server.

Collect the join token:

```bash
sudo cat /var/lib/rancher/k3s/server/node-token
```

On **each worker node** (replace the URL and token):

```bash
curl -sfL https://get.k3s.io | \
  K3S_URL=https://<control-plane-ip>:6443 \
  K3S_TOKEN=<node-token> \
  sh -
```

On the admin machine, copy the kubeconfig:

```bash
mkdir -p ~/.kube
sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config
sudo chown "$USER":"$USER" ~/.kube/config
# If the control plane is remote, replace 127.0.0.1 with its IP:
# sed -i 's/127.0.0.1/<control-plane-ip>/' ~/.kube/config
```

Verify:

```bash
kubectl get nodes -o wide
kubectl get pods -n kube-system
```

Expected: three nodes `Ready`, and CoreDNS/metrics-server pods running.

> If your worker hostname is not `k8s-worker1`, edit the `nodeAffinity` values in
> `kubernetes/k8s/02-db-storage.yaml` before applying the storage manifests.

### B.3 Install NGINX Gateway Fabric

Install the Gateway API CRDs and the NGINX Gateway Fabric chart:

```bash
# Gateway API standard CRDs (use the version compatible with your cluster)
kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.2.0/standard-install.yaml

# NGINX Gateway Fabric
helm install ngf oci://ghcr.io/nginx/charts/nginx-gateway-fabric \
  --create-namespace \
  --namespace nginx-gateway
```

Verify:

```bash
kubectl get gatewayclass
kubectl get pods -n nginx-gateway
```

`nginx` should appear as an accepted `GatewayClass`, and the NGF pods should be `Running`.

### B.4 Build and push the application image

The Deployment currently references `docker.io/zawad131/node-pg-app:v1`. To use your own registry:

```bash
# From the repository root
docker build --build-arg VERSION=v1 -t <registry-user>/node-pg-app:v1 kubernetes/app
docker push <registry-user>/node-pg-app:v1
```

Then update the image in `kubernetes/k8s/05-app.yaml`:

```yaml
image: docker.io/<registry-user>/node-pg-app:v1
```

`APP_VERSION` is baked in at build time through the `VERSION` build argument. Use a new tag for
every release (for example `v2`, `v3`, or a Git SHA) so rollbacks are unambiguous.

### B.5 Create the TLS secret (optional but recommended)

The Gateway references a TLS secret named `app-tls` in the `nginx-gateway` namespace. For the
assessment, a self-signed certificate is sufficient (no certificate authority is required):

```bash
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout tls.key -out tls.crt \
  -subj "/CN=app.local" \
  -addext "subjectAltName=DNS:app.local"

kubectl create secret tls app-tls \
  --namespace nginx-gateway \
  --cert=tls.crt --key=tls.key
```

If you skip this step, either remove the `https` listener from
`kubernetes/k8s/08-gateway.yaml` or expect the HTTPS listener to remain unprogrammed. HTTP on port
80 continues to work.

### B.6 Apply the manifests

Apply in dependency order (from the repository root):

```bash
kubectl apply -f kubernetes/k8s/00-namespaces.yaml
kubectl apply -f kubernetes/k8s/01-db-secret.yaml
kubectl apply -f kubernetes/k8s/02-db-storage.yaml
kubectl apply -f kubernetes/k8s/03-postgres.yaml
kubectl apply -f kubernetes/k8s/04-app-config.yaml
kubectl apply -f kubernetes/k8s/05-app.yaml
kubectl apply -f kubernetes/k8s/06-hpa.yaml
kubectl apply -f kubernetes/k8s/07-rbac.yaml
kubectl apply -f kubernetes/k8s/08-gateway.yaml
kubectl apply -f kubernetes/k8s/09-networkpolicies.yaml
kubectl apply -f kubernetes/k8s/10-db-cronjobs.yaml
```

The `ops/` directory is intentionally not applied with the main set:

```bash
kubectl apply -f kubernetes/k8s/ops/pg-restore-job.yaml   # on demand only
```

Wait for the database, then the application:

```bash
kubectl -n db rollout status deployment/postgres
kubectl -n app rollout status deployment/web
```

### B.7 Verify the deployment

```bash
kubectl get all -n app
kubectl get all -n db
kubectl get pv,pvc -n db
kubectl get gateway,httproute -A
kubectl get networkpolicy -n app
kubectl get networkpolicy -n db
kubectl get hpa -n app
kubectl get cronjob -n db
```

Expected:

- `web` Deployment has 2 ready replicas.
- `postgres` Deployment has 1 ready replica.
- Both PVCs are `Bound`.
- `web-gateway` is `Accepted`/`Programmed` (once NGF is installed).
- HPA reports a current CPU percentage (requires metrics-server).

Functional checks:

```bash
# ClusterIP service (DNS + Service routing) from the unrestricted default namespace
kubectl run curl --rm -it --restart=Never \
  --image=curlimages/curl:8.10.1 -- \
  curl -s http://web.app.svc.cluster.local/

# Database connectivity from inside the database pod
kubectl -n db exec deploy/postgres -c postgres -- \
  psql -U appuser -d appdb -c 'SELECT 1;'
```

> The `app` and `db` namespaces both have default-deny egress. A temporary test pod created in
> `app` cannot reach the `web` Service unless an egress rule allows it, and a test pod in `db`
> needs the `role=db-client` label to reach PostgreSQL. The commands above use the unrestricted
> `default` namespace for the HTTP test and `exec` into the database pod for the SQL test.
> See [`troubleshooting.md`](./troubleshooting.md) §4 for policy-aware test commands.

### B.8 Access the application

#### Option 1 — NodePort

```bash
curl http://<any-node-ip>:31000/
```

#### Option 2 — Gateway API

Add the hostname to your DNS server or local hosts file:

```bash
# Linux/macOS
echo "<node-ip-or-gateway-ip> app.local" | sudo tee -a /etc/hosts
```

Then:

```bash
curl http://app.local/
curl -k https://app.local/    # -k because the certificate is self-signed
```

If the Gateway data-plane Service is not reachable on ports 80/443 directly, inspect the Service
created by NGINX Gateway Fabric:

```bash
kubectl get svc -n nginx-gateway
```

#### Option 3 — Port-forward (debugging only)

```bash
kubectl -n app port-forward svc/web 8080:80
curl http://localhost:8080/
```

### B.9 Verify database persistence

```bash
# Write a row
kubectl -n app exec -it deployment/web -- \
  sh -c 'wget -qO- --post-data="persistence-test" http://localhost:3000/items'

# Restart the database pod
kubectl -n db rollout restart deployment/postgres
kubectl -n db rollout status deployment/postgres

# Read the rows back
kubectl -n app exec -it deployment/web -- \
  sh -c 'wget -qO- http://localhost:3000/items'
```

The row must survive the restart because PostgreSQL stores data in `postgres-pvc`.

### B.10 Rolling update and rollback

```bash
# Deploy a new image tag
kubectl -n app set image deployment/web web=docker.io/<registry-user>/node-pg-app:v2

# Watch the rollout (maxSurge=1, maxUnavailable=0 keeps 2 pods available)
kubectl -n app rollout status deployment/web
kubectl -n app get pods -w

# Roll back if the new version fails
kubectl -n app rollout undo deployment/web
kubectl -n app rollout status deployment/web
```

The readiness probe (`/ready`) prevents a broken pod from receiving traffic, and the liveness probe
(`/healthz`) restarts a wedged pod.

### B.11 Autoscaling

```bash
kubectl -n app get hpa web
kubectl -n app describe hpa web
```

The HPA targets 50% CPU with 2–5 replicas. metrics-server must be running. To generate load:

```bash
kubectl run load --rm -it --restart=Never \
  --image=busybox:1.36 -- \
  sh -c 'while true; do wget -qO- http://web.app.svc.cluster.local/ >/dev/null; done'
```

### B.12 RBAC check

```bash
kubectl auth can-i list pods -n app \
  --as=system:serviceaccount:app:app-viewer   # yes

kubectl auth can-i list secrets -n app \
  --as=system:serviceaccount:app:app-viewer   # no

kubectl auth can-i list pods -n db \
  --as=system:serviceaccount:app:app-viewer   # no
```

### B.13 Backups and restore

Backups run daily at 02:00 and keep 7 days of dumps:

```bash
kubectl -n db get cronjob pg-backup
kubectl -n db create job --from=cronjob/pg-backup pg-backup-manual
kubectl -n db logs job/pg-backup-manual
```

Restore on demand:

```bash
kubectl apply -f kubernetes/k8s/ops/pg-restore-job.yaml
kubectl -n db logs job/pg-restore
kubectl -n db delete job pg-restore      # remove before the next restore
```

Full recovery procedures are in [`disaster-recovery.md`](./disaster-recovery.md).

### B.14 Update or redeploy

After editing manifests:

```bash
kubectl apply -f kubernetes/k8s/
kubectl -n app rollout status deployment/web
kubectl -n db rollout status deployment/postgres
```

If only the image changed, `kubectl set image` is faster than editing YAML:

```bash
kubectl -n app set image deployment/web web=<registry>/node-pg-app:<new-tag>
```

### B.15 Teardown

Remove the application and database workloads but keep the namespaces, PVCs and PVs:

```bash
kubectl delete -f kubernetes/k8s/05-app.yaml
kubectl delete -f kubernetes/k8s/03-postgres.yaml
```

Full removal (deletes namespaces, PVCs and, depending on reclaim policy, the hostPath data):

```bash
kubectl delete -f kubernetes/k8s/09-networkpolicies.yaml
kubectl delete -f kubernetes/k8s/08-gateway.yaml
kubectl delete -f kubernetes/k8s/10-db-cronjobs.yaml
kubectl delete -f kubernetes/k8s/06-hpa.yaml
kubectl delete -f kubernetes/k8s/07-rbac.yaml
kubectl delete -f kubernetes/k8s/05-app.yaml
kubectl delete -f kubernetes/k8s/04-app-config.yaml
kubectl delete -f kubernetes/k8s/03-postgres.yaml
kubectl delete -f kubernetes/k8s/02-db-storage.yaml
kubectl delete -f kubernetes/k8s/01-db-secret.yaml
kubectl delete -f kubernetes/k8s/00-namespaces.yaml
```

Because the PVs use `hostPath`, the data under `/mnt/data/postgres` and `/mnt/data/pg-backup` on
`k8s-worker1` is not deleted by Kubernetes. Remove it manually only after taking a backup.

### B.16 Deployment order summary

| Order | Manifest | Wait for |
|-------|----------|----------|
| 1 | `00-namespaces.yaml` | Namespaces `Active` |
| 2 | `01-db-secret.yaml` | Secret exists |
| 3 | `02-db-storage.yaml` | PVCs `Bound` |
| 4 | `03-postgres.yaml` | `postgres` Deployment ready |
| 5 | `04-app-config.yaml` | ConfigMap/Secret exist |
| 6 | `05-app.yaml` | `web` Deployment ready |
| 7 | `06-hpa.yaml` | HPA reports metrics |
| 8 | `07-rbac.yaml` | Role/RoleBinding created |
| 9 | `08-gateway.yaml` | Gateway `Programmed`, HTTPRoute `Accepted` |
| 10 | `09-networkpolicies.yaml` | Policies created |
| 11 | `10-db-cronjobs.yaml` | CronJobs scheduled |

---

## References

- [Architecture](./architecture.md)
- [Troubleshooting](./troubleshooting.md)
- [Disaster recovery](./disaster-recovery.md)
- [Task 1 Docker documentation](./task_1_docker_documentation.md)
