# Troubleshooting Guide

This guide covers the Docker Compose stack and the Kubernetes cluster. Work from the outermost
layer inward:

```text
Client → DNS/hosts → Gateway/NodePort → Service → Pod → Container → Database
```

Do not change multiple things at once. Capture the failing command and its output before and after
each fix.

### Task 3 troubleshooting scenarios

| Required scenario | Section |
|-------------------|---------|
| Pod-to-pod communication | [4.1](#41-pod-to-pod-communication) |
| Pod-to-service communication | [4.2](#42-pod-to-service-communication) |
| DNS resolution failures | [4.3](#43-dns-resolution-failures) |
| Ingress 502 Bad Gateway | [4.4](#44-ingress--gateway-502-bad-gateway) |
| Ingress 504 Gateway Timeout | [4.5](#45-ingress--gateway-504-gateway-timeout) |
| General network connectivity | [4.6](#46-network-connectivity-issues) |
| NodePort connectivity | [4.7](#47-nodeport-connectivity) |
| LoadBalancer connectivity | [4.8](#48-loadbalancer-service-stays-pending) |

---

## 1. Quick Triage

### 1.1 Docker Compose

```bash
cd docker

docker compose ps
docker compose logs --tail=100
docker inspect --format '{{.State.Health.Status}}' pg_db node_app nginx_proxy
docker network inspect docker_app_net
```

### 1.2 Kubernetes

```bash
kubectl get nodes -o wide
kubectl get pods -A -o wide
kubectl get events -A --sort-by=.lastTimestamp | tail -40

kubectl -n app get deploy,rs,pod,svc,endpoints,hpa
kubectl -n db  get deploy,pod,svc,endpoints,pvc,pv,cronjob,job
kubectl get gateway,httproute -A
kubectl get networkpolicy -A
```

Useful follow-ups:

```bash
kubectl -n <ns> describe pod <pod>
kubectl -n <ns> logs <pod> --all-containers --tail=200
kubectl -n <ns> logs <pod> -c <container> --previous
kubectl -n <ns> get events --sort-by=.lastTimestamp
```

### 1.3 Exit codes and pod states

| Symptom | Likely cause |
|---------|--------------|
| `Pending` | No schedulable node, unsatisfied node affinity, unbound PVC, insufficient CPU/memory |
| `ImagePullBackOff` / `ErrImagePull` | Wrong image name/tag, private registry without imagePullSecret |
| `CrashLoopBackOff` | Application exits, bad env/secret, database unreachable at startup |
| `Running` but `0/1 Ready` | Readiness probe failing (`/ready`, wrong port, DB unreachable) |
| `OOMKilled` | Memory limit too low |
| `Evicted` | Node disk/memory pressure |
| `Completed` | Normal for Jobs; CronJob pods should complete |
| `Terminating` forever | Finalizer, node unreachable, or stuck volume detach |

---

## 2. Docker Compose Issues

### 2.1 `network app_net not found` or `docker_app_net not found`

Compose prefixes networks with the project name (the directory name). The actual network is
`docker_app_net`.

```bash
docker network ls
docker network inspect docker_app_net
```

If it is missing, recreate the stack:

```bash
cd docker
docker compose up -d
```

### 2.2 Port 80 already in use

```bash
sudo ss -ltnp | grep ':80 '
```

Stop the conflicting service, or change the published port in `docker-compose.yml`:

```yaml
ports:
  - "8080:80"
```

Then use `http://localhost:8080/`.

### 2.3 A container is `unhealthy`

Check the health log:

```bash
docker inspect --format '{{json .State.Health}}' node_app | jq
docker compose logs --tail=100 app
```

Common causes:

| Container | Cause | Fix |
|-----------|-------|-----|
| `pg_db` | `DB_USER`/`DB_NAME` mismatch in the health check | Align `.env` with the values used at initialization |
| `node_app` | Database not ready, wrong `DB_*` values | Check `docker compose logs db`; verify `.env` |
| `nginx_proxy` | API unhealthy, so Nginx cannot proxy | Fix `node_app` first |

The startup chain is `db → app → nginx`; the proxy will not become healthy while the API is down.

### 2.4 `Database initialization failed` in the app log

The app exits when it cannot create/connect to its table. Verify:

```bash
docker compose logs db | tail -50
docker exec node_app env | grep DB_
docker exec pg_db pg_isready -U appuser -d appdb
```

The credentials in `docker/.env` must match the ones used when the PostgreSQL volume was first
initialized. If the volume was created with different credentials, either restore the correct
values or recreate the volume (this destroys data):

```bash
docker compose down -v
docker compose up -d --build
```

### 2.5 `curl localhost:3000` / `localhost:5432` refused

This is expected. Only Nginx publishes a host port. Use `http://localhost/` instead. If you need
temporary direct access for debugging, publish the port in a local override file rather than
changing the committed compose file.

### 2.6 Data disappeared after `docker compose down`

`docker compose down` keeps the named volume; `docker compose down -v` deletes it. Confirm:

```bash
docker volume ls | grep pgdata
docker volume inspect docker_pgdata
```

Restore from a volume backup (see [`disaster-recovery.md`](./disaster-recovery.md)) or accept the
data loss if no backup exists.

---

## 3. Kubernetes Pod Scheduling and Startup

### 3.1 Pod stuck in `Pending`

```bash
kubectl -n app describe pod <pod>
kubectl -n db describe pod <pod>
kubectl get nodes
kubectl describe node <node> | sed -n '/Allocated resources/,/Events/p'
```

Look at the `Events` section:

| Event | Meaning / fix |
|-------|---------------|
| `0/3 nodes are available: 3 Insufficient cpu/memory` | Lower requests or free resources |
| `node(s) didn't match Pod's node affinity` | `postgres-pv` is pinned to `k8s-worker1`; use that node or update the PV/PVC |
| `persistentvolumeclaim "..." not found` | Apply storage manifests before the database |
| `volume node affinity conflict` | Pod scheduled on a different node than the PV |
| `unbound immediate PersistentVolumeClaims` | Check PVC/PV `storageClassName` and capacity |

The PostgreSQL pod must run on `k8s-worker1` because both PVs are `hostPath` volumes with
`nodeAffinity`. If `k8s-worker1` is down, see section 6.

### 3.2 `ImagePullBackOff` / `ErrImagePull`

```bash
kubectl -n app describe pod <pod> | sed -n '/Events/,$p'
```

Check:

```bash
kubectl -n app get deployment web -o jsonpath='{.spec.template.spec.containers[0].image}'
docker manifest inspect docker.io/zawad131/node-pg-app:v1
```

Fix the image name/tag in `kubernetes/k8s/05-app.yaml`, then:

```bash
kubectl apply -f kubernetes/k8s/05-app.yaml
kubectl -n app rollout status deployment/web
```

For a private registry, create an image pull secret and reference it under
`spec.template.spec.imagePullSecrets`.

### 3.3 `CrashLoopBackOff`

```bash
kubectl -n app logs deploy/web --tail=100
kubectl -n app logs <pod> --previous
kubectl -n app describe pod <pod> | sed -n '/Events/,$p'
```

For the web app, check the environment:

```bash
kubectl -n app exec deploy/web -- env | sort
kubectl -n app get configmap app-config -o yaml
kubectl -n app get secret app-db-secret -o jsonpath='{.data}' | jq
```

If the database is not reachable, the app logs `db not ready` and retries every 3 seconds; the
pod should become ready once PostgreSQL is available. If PostgreSQL is up but DNS or
NetworkPolicy is broken, see sections 4 and 5.

### 3.4 Pod is `Running` but not `Ready`

```bash
kubectl -n app describe pod <pod> | sed -n '/Readiness/,$p'
kubectl -n app exec deploy/web -- wget -qO- http://127.0.0.1:3000/healthz
kubectl -n app exec deploy/web -- wget -qO- http://127.0.0.1:3000/ready
```

- `/healthz` fails → the process is not listening on `3000`; check logs and `PORT`.
- `/ready` fails → the database query failed; check `postgres` Service/DNS/NetworkPolicy.

Probe definitions live in `kubernetes/k8s/05-app.yaml`:

```yaml
readinessProbe:
  httpGet: { path: /ready, port: 3000 }
livenessProbe:
  httpGet: { path: /healthz, port: 3000 }
```

Do not point the liveness probe at `/ready`: a temporary database outage would restart otherwise
healthy pods.

### 3.5 `OOMKilled`

```bash
kubectl -n app describe pod <pod> | grep -A5 'Last State'
kubectl -n app get deploy web -o jsonpath='{.spec.template.spec.containers[0].resources}'
```

Increase the memory limit in `05-app.yaml` or reduce the workload. For PostgreSQL, check
`shared_buffers` and query memory. The current limits are 128Mi (web) and 512Mi (database).

### 3.6 HPA shows `<unknown>` for CPU

metrics-server is missing or not ready:

```bash
kubectl -n kube-system get pods | grep metrics-server
kubectl top nodes
kubectl top pods -n app
kubectl -n app describe hpa web
```

k3s includes metrics-server by default. If it was disabled, install it separately. Wait 1–2 minutes
after startup for the first metrics sample.

---

## 4. Service and DNS Troubleshooting (Task 3)

### 4.1 Pod-to-pod communication

Test with a temporary pod in the unrestricted `default` namespace:

```bash
# From the default namespace to a web pod IP
kubectl run nettest --rm -it --restart=Never \
  --image=busybox:1.36 -- \
  sh -c 'wget -qO- http://<pod-ip>:3000/healthz'
```

If the pod IP works but the Service name does not, the problem is DNS or Service routing, not the
pod. Find pod IPs with:

```bash
kubectl -n app get pods -o wide
```

Remember that the `app` namespace has default-deny ingress/egress. A bare test pod created **in
`app`** is not labelled `app=web`, so its egress is denied (except DNS) and it cannot reach the
`web` Service. A test pod in the unrestricted `default` namespace can reach web pods on port 3000
because the `web` ingress rule allows that port from any source. For database tests, use a pod
labelled `role=db-client` in the `db` namespace or exec into the postgres pod.

### 4.2 Pod-to-service communication

```bash
kubectl -n app get svc web -o wide
kubectl -n app get endpoints web
kubectl -n app get endpointslices
```

`Endpoints` must list the ready pod IPs. If it is empty:

- The selector `app: web` does not match the pod labels.
- The pods are not ready (readiness probe failing).
- The target port is wrong (`Service :80 → targetPort :3000`).

Test from the unrestricted `default` namespace:

```bash
kubectl run curl --rm -it --restart=Never \
  --image=curlimages/curl:8.10.1 -- \
  curl -sv http://web.app.svc.cluster.local/
```

Test the NodePort/ClusterIP directly from a node:

```bash
curl -v http://<node-ip>:31000/
```

### 4.3 DNS resolution failures

Symptom: `bad address`, `Name or service not known`, `Could not resolve host`, or
`Temporary failure in name resolution`.

```bash
kubectl -n kube-system get pods -l k8s-app=kube-dns
kubectl -n kube-system logs -l k8s-app=kube-dns --tail=100

kubectl -n app run dns --rm -it --restart=Never \
  --image=busybox:1.36 -- \
  nslookup postgres.db.svc.cluster.local
```

Check the pod's DNS configuration:

```bash
kubectl -n app exec deploy/web -- cat /etc/resolv.conf
```

Expected `nameserver` is the CoreDNS ClusterIP (typically `10.43.0.10` in k3s) and the search
domains include `app.svc.cluster.local`, `svc.cluster.local`, and `cluster.local`.

Common causes:

| Cause | Fix |
|-------|-----|
| CoreDNS pods down | `kubectl -n kube-system rollout restart deployment/coredns` |
| NetworkPolicy blocks UDP/TCP 53 | Keep the `allow-dns` policy in both namespaces |
| Wrong service name or namespace | Use `postgres.db.svc.cluster.local` |
| Pod `dnsPolicy` overridden | Restore `ClusterFirst` |
| Node-local DNS cache issue | Restart the affected pod and CoreDNS |

The `allow-dns` policies in `09-networkpolicies.yaml` are required because both namespaces have
default-deny egress. Removing them breaks DNS even though the application and database are healthy.

### 4.4 Ingress / Gateway 502 Bad Gateway

A 502 means the gateway could not get a valid response from the backend. Check:

```bash
kubectl get gateway,httproute -A
kubectl -n app get svc web,endpoints web
kubectl -n app get pods -o wide
kubectl -n nginx-gateway get pods,svc
kubectl -n nginx-gateway logs deploy/ngf-nginx-gateway-fabric --tail=100
```

Common causes:

| Cause | Fix |
|-------|-----|
| HTTPRoute references the wrong Service/port | `backendRefs: name: web, port: 80` |
| Service has no ready endpoints | Fix readiness probes / selectors |
| Gateway not `Programmed` | Check NGF pods and GatewayClass `nginx` |
| Wrong hostname | Request `Host: app.local` or add `app.local` to `/etc/hosts` |
| NetworkPolicy blocks gateway → pod | The `web` policy allows port 3000 from any source; do not tighten it without allowing the gateway namespace |

Quick isolation test from the unrestricted `default` namespace:

```bash
kubectl run curl --rm -it --restart=Never \
  --image=curlimages/curl:8.10.1 -- \
  curl -sv -H 'Host: app.local' http://web.app.svc.cluster.local/
```

If this returns 200, the backend is fine and the problem is in the Gateway/HTTPRoute path.

### 4.5 Ingress / Gateway 504 Gateway Timeout

A 504 means the backend accepted the connection but did not respond in time. The application has a
deliberate 70-second endpoint for this demo:

```bash
kubectl run curl --rm -it --restart=Never \
  --image=curlimages/curl:8.10.1 -- \
  curl -v http://web.app.svc.cluster.local/slow
```

Check:

```bash
kubectl -n app logs deploy/web --tail=100
kubectl -n app top pod
kubectl -n nginx-gateway logs --tail=100
```

Causes:

| Cause | Fix |
|-------|-----|
| Request intentionally slow (`/slow`) | Expected; this is the 504 demonstration |
| Database slow or locked | Check `pg_stat_activity`, CPU/memory, and exporter metrics |
| Gateway/proxy timeout too low | Raise the NGF/proxy timeout for the route if the workload is legitimately slow |
| Pod CPU throttled | Raise CPU limit or add replicas (HPA) |

### 4.6 Network connectivity issues

Use a temporary debug pod in the unrestricted `default` namespace:

```bash
kubectl run netdebug --rm -it --restart=Never \
  --image=nicolaka/netshoot:latest -- bash
```

Inside the pod:

```bash
ip addr
ip route
cat /etc/resolv.conf
nslookup web.app.svc.cluster.local
nslookup postgres.db.svc.cluster.local
curl -v http://web.app.svc.cluster.local/
nc -zv postgres.db.svc.cluster.local 5432   # blocked by NetworkPolicy from this namespace
traceroute <pod-ip>
```

The HTTP checks work because the `web` ingress policy allows port 3000 from any source. The
database port is intentionally **not** reachable from the `default` namespace. For database
connectivity tests, run a labelled client pod in `db` (section 5.3) or exec into the postgres pod.

Check policies and CNI:

```bash
kubectl get networkpolicy -n app -o yaml
kubectl get networkpolicy -n db -o yaml
kubectl -n kube-system get pods | grep -E 'flannel|calico|cilium|kube-proxy'
kubectl -n kube-system logs <cni-pod> --tail=100
```

| Symptom | Likely cause |
|---------|--------------|
| Pod IPs unreachable from another node | CNI/overlay problem, firewall blocking `8472/udp` |
| Service IP unreachable but pod IP works | kube-proxy/iptables or Service selector/endpoints |
| DNS works, TCP times out | NetworkPolicy or firewall |
| Only one direction fails | Asymmetric NetworkPolicy egress/ingress rules |

The `default-deny` policies are intentional. When adding a new client (for example a monitoring
pod), add a specific `role` label and policy rule instead of deleting the default deny.

### 4.7 NodePort connectivity

```bash
kubectl -n app get svc web-nodeport
sudo ss -ltnp | grep ':31000'
curl -v http://<node-ip>:31000/
```

Check:

- The Service type is `NodePort` and `nodePort: 31000`.
- The node firewall allows TCP `31000` (and the cloud security group, if applicable).
- The node's external IP is reachable from the client.
- The `web` pods are ready and the target port is `3000`.
- If it works on one node but not another, the second node's kube-proxy or firewall is the problem.

### 4.8 LoadBalancer Service stays `Pending`

A `LoadBalancer` Service needs a cloud controller or a load-balancer implementation. k3s includes
Klipper ServiceLB, but on bare metal without an external IP it may not provide a reachable address.
For this assessment the supported external paths are the **NodePort** and the **Gateway**.

```bash
kubectl -n app get svc
kubectl -n kube-system get pods | grep -Ei 'svclb|servicelb'
kubectl -n app describe svc <service>
```

Use `type: NodePort` or the Gateway API instead of waiting for a `LoadBalancer` IP.

---

## 5. Database Troubleshooting (Task 4)

### 5.1 Database pod not ready

```bash
kubectl -n db get pods
kubectl -n db describe pod <postgres-pod> | sed -n '/Events/,$p'
kubectl -n db logs deploy/postgres -c postgres --tail=100
kubectl -n db exec deploy/postgres -c postgres -- pg_isready -U appuser -d appdb
```

Common causes:

| Cause | Fix |
|-------|-----|
| PVC not bound | Apply `02-db-storage.yaml`; check PV node affinity and capacity |
| Permission denied on `/var/lib/postgresql/data` | `hostPath` directory ownership; use `PGDATA` subdirectory (already set) and correct ownership |
| `database files are incompatible with server` | Data directory was created by a different PostgreSQL major version; restore/rebuild |
| Password authentication failed | Secret mismatch after the volume was initialized; rotate the DB password or recreate the volume |
| Pod scheduled on the wrong node | PV node affinity, see 3.1 |

### 5.2 Connection refused / timeout from the app

```bash
kubectl -n db get svc postgres -o wide
kubectl -n db get endpoints postgres
kubectl -n app exec deploy/web -- nc -zv postgres.db.svc.cluster.local 5432
kubectl -n app exec deploy/web -- env | grep -E 'PG(HOST|PORT|DATABASE|USER)'
```

- `Connection refused` → nothing is listening on 5432; the database pod is down or the Service
  target port is wrong.
- `Timeout` → DNS resolved but packets are dropped; check NetworkPolicy and CNI.
- `password authentication failed` → `app-db-secret` does not match `postgres-secret`.

The app ConfigMap uses `postgres.db.svc.cluster.local`; the database Service listens on `5432` and
targets the pod's `5432`.

### 5.3 Access denied by NetworkPolicy

Only these sources may reach PostgreSQL:

- Pods labelled `app=web` in namespace `app`.
- Pods labelled `role=db-client` in namespace `db` (backup/restore jobs).

Test with a correctly labelled pod:

```bash
kubectl -n db run psql-test --rm -it --restart=Never \
  --labels='role=db-client' \
  --image=postgres:16-alpine -- \
  psql -h postgres -U appuser -d appdb -W -c 'SELECT 1;'
```

Enter the database password when prompted (the demo value is in `postgres-secret`; replace it in a
real environment). The `role=db-client` label is what allows this pod to be selected by both the
`db-client` egress policy and the `postgres` ingress policy.

If this works but a monitoring pod fails, add a policy for the monitoring namespace/pod instead of
opening the database to all namespaces.

### 5.4 Backup job failed

```bash
kubectl -n db get cronjob,job,pod
kubectl -n db describe job <job>
kubectl -n db logs job/<job>
kubectl -n db get pvc backup-pvc
kubectl -n db exec deploy/postgres -c postgres -- ls -lh /backup   # only if mounted there
```

The backup pod mounts `backup-pvc` at `/backup`. Check:

- The PVC is bound.
- `postgres-secret` exists and contains `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`.
- The `postgres` Service resolves and the pod is ready.
- The `role=db-client` label is present (required by the database ingress policy).
- The backup volume has free space (the storage-check CronJob reports usage).

Run a manual backup:

```bash
kubectl -n db create job --from=cronjob/pg-backup pg-backup-manual
kubectl -n db logs -f job/pg-backup-manual
```

### 5.5 Storage capacity warning

```bash
kubectl -n db get jobs | grep pg-storage-check
kubectl -n db logs job/<storage-check-job>
kubectl -n db exec deploy/postgres -c postgres -- df -h /var/lib/postgresql/data
```

The CronJob fails when usage reaches 80%. Free space by pruning old backups (the backup job keeps
7 days), archiving dumps off the node, or expanding the PV/PVC. `hostPath` PVs cannot be expanded
online; recreate with a larger capacity if needed.

### 5.6 Data did not persist after a restart

```bash
kubectl -n db get pvc postgres-pvc -o wide
kubectl -n db get pv postgres-pv -o yaml | grep -E 'path|capacity|nodeAffinity' -A5
kubectl -n db exec deploy/postgres -c postgres -- ls -la /var/lib/postgresql/data
```

The PVC must be `Bound` to `postgres-pv`, and the pod must run on `k8s-worker1`. If the Deployment
was changed to a different volume or the `PGDATA` path changed, PostgreSQL may initialize a new
empty directory. The current manifest uses `PGDATA=/var/lib/postgresql/data/pgdata`, so the
database files live in the `pgdata` subdirectory of the mounted volume.

---

## 6. Node Failure and Rescheduling (Task 2)

The application pods tolerate `node.kubernetes.io/unreachable` and `not-ready` for 30 seconds, so
they are evicted and rescheduled quickly after a worker failure:

```bash
kubectl get nodes -w
kubectl -n app get pods -o wide -w
kubectl -n app describe pod <pod> | sed -n '/Tolerations/,/Events/p'
```

Demonstrate with a worker that hosts an app replica:

```bash
# Pick a worker running a web pod
kubectl -n app get pods -o wide

# Simulate failure (on the node, or stop the k3s agent service)
sudo systemctl stop k3s-agent     # on the worker

# Observe
kubectl get nodes
kubectl -n app get pods -o wide
```

Expected: the node becomes `NotReady`; after roughly 30 seconds the pod is marked for deletion and
a replacement starts on the remaining worker. Restore the node with `sudo systemctl start k3s-agent`.

> PostgreSQL **cannot** be rescheduled to another node while its `hostPath` PV is pinned to
> `k8s-worker1`. If that node fails, follow the database recovery procedure in
> [`disaster-recovery.md`](./disaster-recovery.md).

---

## 7. RBAC and Security

### 7.1 `forbidden` errors

```bash
kubectl auth can-i list pods -n app --as=system:serviceaccount:app:app-viewer
kubectl auth can-i list secrets -n app --as=system:serviceaccount:app:app-viewer
kubectl -n app describe rolebinding app-viewer
```

The `app-viewer` role is intentionally read-only and scoped to `app`; it cannot read Secrets or
resources in `db`. Use an admin kubeconfig for cluster administration and the ServiceAccount only
for the intended read-only use case.

### 7.2 Secrets are visible in the manifests

`01-db-secret.yaml` and `04-app-config.yaml` contain demo values. For a real deployment:

```bash
kubectl -n db create secret generic postgres-secret \
  --from-literal=POSTGRES_USER=appuser \
  --from-literal=POSTGRES_PASSWORD='<strong-password>' \
  --from-literal=POSTGRES_DB=appdb \
  --dry-run=client -o yaml | kubectl apply -f -
```

Then restart the database and application pods so they pick up the new values. Note that changing
the PostgreSQL password in the Secret does not change the password already stored inside the
database; use `ALTER USER` as well, or recreate the volume for a fresh demo environment.

---

## 8. Collecting a Diagnostic Bundle

Useful for escalation or for attaching evidence to the assessment report:

```bash
mkdir -p /tmp/k8s-diag
kubectl get nodes -o wide > /tmp/k8s-diag/nodes.txt
kubectl get pods -A -o wide > /tmp/k8s-diag/pods.txt
kubectl get events -A --sort-by=.lastTimestamp > /tmp/k8s-diag/events.txt
kubectl -n app get all,configmap,secret,hpa -o yaml > /tmp/k8s-diag/app.yaml
kubectl -n db  get all,pvc,pv,cronjob,job -o yaml > /tmp/k8s-diag/db.yaml
kubectl get gateway,httproute -A -o yaml > /tmp/k8s-diag/gateway.yaml
kubectl get networkpolicy -A -o yaml > /tmp/k8s-diag/netpol.yaml
kubectl -n app logs deploy/web --tail=500 > /tmp/k8s-diag/web.log
kubectl -n db logs deploy/postgres -c postgres --tail=500 > /tmp/k8s-diag/postgres.log
```

For Docker:

```bash
mkdir -p /tmp/docker-diag
docker compose ps > /tmp/docker-diag/ps.txt
docker compose logs --no-color > /tmp/docker-diag/logs.txt
docker network inspect docker_app_net > /tmp/docker-diag/network.json
docker inspect pg_db node_app nginx_proxy > /tmp/docker-diag/containers.json
```

---

## 9. Related Documentation

- [Architecture](./architecture.md)
- [Deployment](./deployment.md)
- [Disaster recovery](./disaster-recovery.md)
- [Task 1 Docker documentation](./task_1_docker_documentation.md)
