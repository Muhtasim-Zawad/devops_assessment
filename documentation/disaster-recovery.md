# Disaster Recovery Runbook

This runbook covers the Docker Compose stack and the Kubernetes deployment. It states what is
protected, what can be recovered, and the exact steps for each failure scenario.

The honest summary: **the current setup is good enough for the assessment, but it is not a
production-grade disaster-recovery design.** PostgreSQL and its backups both live on
`k8s-worker1` (`hostPath` volumes), and backups run once per day. Losing that node or its disk can
lose up to 24 hours of data and both copies of the backup. Off-site backup copies and a replicated
database are listed as required improvements.

---

## 1. Recovery Objectives

| Objective | Current value | Explanation |
|-----------|---------------|-------------|
| **RPO** (maximum data loss) | 24 hours | One `pg_dump` per day at 02:00 |
| **RTO** (target restore time) | 30–60 minutes | Rebuild pod from dump and verify |
| Backup retention | 7 days | `find /backup -mtime +7 -delete` |
| Backup location | `backup-pvc` → `/mnt/data/pg-backup` on `k8s-worker1` | Same node as the database |
| Off-site copy | None | Must be added for real DR |
| Database replication | None | Single PostgreSQL instance; bonus HA not implemented |

Improving RPO/RTO requires:

1. Copy dumps to object storage (S3/MinIO) or another host after each run.
2. Enable PostgreSQL WAL archiving for point-in-time recovery.
3. Use a replicated database (primary + replica) or a managed database.
4. Use a CSI-backed StorageClass instead of `hostPath`.

---

## 2. What Is Backed Up

| Asset | Method | Location | Retention |
|-------|--------|----------|-----------|
| PostgreSQL logical data | `pg_dump --clean --if-exists` | `backup-pvc` (`/backup/appdb-*.sql`, `/backup/latest.sql`) | 7 days |
| PostgreSQL physical data | Kubernetes PVC (`postgres-pvc`) | `/mnt/data/postgres` on `k8s-worker1` | Until deleted |
| Application code | Git repository | GitHub | Git history |
| Kubernetes manifests | Git repository | `kubernetes/k8s/` | Git history |
| Docker images | Docker Hub (`docker.io/zawad131/node-pg-app`) + local build | Registry | Registry policy |
| TLS certificate | Generated on the cluster / local files; not committed | `app-tls` Secret | 365 days (self-signed) |
| Configuration and secrets | Manifests in Git (demo values) | Git | Git history; rotate for production |

The database dump contains the schema and data. It does **not** contain PostgreSQL role passwords
stored outside the database, nor the Kubernetes Secret objects. Recreate secrets separately.

---

## 3. Backup Procedures

### 3.1 Kubernetes automated backup

The `pg-backup` CronJob in `kubernetes/k8s/10-db-cronjobs.yaml` runs daily at 02:00:

```text
schedule: "0 2 * * *"
dump:     /backup/appdb-YYYYmmdd-HHMMSS.sql
copy:     /backup/latest.sql
retention: delete appdb-*.sql older than 7 days
```

Check it:

```bash
kubectl -n db get cronjob pg-backup
kubectl -n db get jobs -l job-name --sort-by=.metadata.creationTimestamp
kubectl -n db logs job/<latest-backup-job>
```

Run an immediate backup:

```bash
kubectl -n db create job --from=cronjob/pg-backup pg-backup-manual-$(date +%s)
kubectl -n db get pods -l job-name=pg-backup-manual-... -w
kubectl -n db logs -f job/<job-name>
```

Verify the dump file exists. The backup pod mounts `backup-pvc`; you can inspect it from a
temporary pod:

```bash
kubectl -n db run backup-ls --rm -it --restart=Never \
  --image=busybox:1.36 \
  --overrides='{"spec":{"containers":[{"name":"backup-ls","image":"busybox:1.36","command":["ls","-lh","/backup"],"volumeMounts":[{"name":"b","mountPath":"/backup"}]}],"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"backup-pvc"}}]}}'
```

Expected: `latest.sql` plus up to seven timestamped dumps.

> The backup pod **must** carry `role=db-client`: the database NetworkPolicy only accepts
> `app=web` pods from the `app` namespace and `role=db-client` pods from the `db` namespace.
> The CronJob template already sets `role: db-client`.

### 3.2 Off-site copy (not yet automated)

For a real disaster-recovery posture, copy `latest.sql` off the node after every backup, for
example:

```bash
# From a machine with kubectl access: start a pod that mounts the backup volume
kubectl -n db run backup-copy --restart=Never --image=busybox:1.36 \
  --overrides='{"spec":{"containers":[{"name":"backup-copy","image":"busybox:1.36","command":["sleep","3600"],"volumeMounts":[{"name":"b","mountPath":"/backup"}]}],"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"backup-pvc"}}]}}'

kubectl -n db wait --for=condition=Ready pod/backup-copy --timeout=60s
kubectl -n db cp backup-copy:/backup/latest.sql ./pg-backup-$(date +%F).sql
kubectl -n db delete pod backup-copy

# Then upload to object storage
aws s3 cp pg-backup-$(date +%F).sql s3://<bucket>/postgres/
```

Alternatively, add an S3/MinIO sidecar or a second CronJob that uploads the dump. This is a
recommended improvement, not part of the current manifests.

### 3.3 Docker volume backup

The Compose stack stores data in the `docker_pgdata` volume. Back it up while the stack is running
(a logical dump is safer) or stopped (a volume archive is simpler).

Logical dump:

```bash
cd docker
docker exec -e PGPASSWORD="$(grep '^DB_PASSWORD=' .env | cut -d= -f2-)" pg_db \
  pg_dump -U appuser -d appdb -Fc -f /tmp/appdb.dump

docker cp pg_db:/tmp/appdb.dump ./appdb-$(date +%F).dump
docker exec pg_db rm /tmp/appdb.dump
```

Volume archive (stop writes first for consistency):

```bash
cd docker
docker compose stop app nginx

docker run --rm \
  -v docker_pgdata:/data:ro \
  -v "$PWD":/backup \
  alpine:3.20 \
  sh -c 'tar czf /backup/docker_pgdata-$(date +%F).tgz -C /data .'

docker compose start app nginx
```

---

## 4. Restore Procedures

### 4.1 Kubernetes restore from `latest.sql`

The restore Job is in `kubernetes/k8s/ops/pg-restore-job.yaml`. It runs:

```text
PGPASSWORD=$POSTGRES_PASSWORD psql -v ON_ERROR_STOP=1 \
  -h postgres -U $POSTGRES_USER -d $POSTGRES_DB -f /backup/latest.sql
```

Procedure:

```bash
# 1. Stop application writes during the restore.
#    Remove the HPA first: otherwise it will scale the Deployment back to its minimum of 2.
kubectl -n app delete hpa web --ignore-not-found
kubectl -n app scale deployment/web --replicas=0

# 2. Confirm the database is healthy and the backup exists
kubectl -n db get pods
kubectl -n db get pvc backup-pvc
kubectl -n db logs job/<last-backup-job> | tail -20

# 3. Run the restore
kubectl apply -f kubernetes/k8s/ops/pg-restore-job.yaml
kubectl -n db wait --for=condition=complete job/pg-restore --timeout=10m || \
  kubectl -n db logs job/pg-restore

# 4. Verify
kubectl -n db logs job/pg-restore
kubectl -n db exec deploy/postgres -c postgres -- \
  psql -U appuser -d appdb -c '\dt'
kubectl -n db exec deploy/postgres -c postgres -- \
  psql -U appuser -d appdb -c 'SELECT COUNT(*) FROM items;'

# 5. Restart the application and restore autoscaling
kubectl -n app scale deployment/web --replicas=2
kubectl apply -f kubernetes/k8s/06-hpa.yaml
kubectl -n app rollout status deployment/web

# 6. Remove the completed Job so it can run again later
kubectl -n db delete job pg-restore
```

The dump was created with `--clean --if-exists`, so it drops and recreates the objects it contains.
Any rows written after the dump are lost (RPO). If the restore is from an older file, edit the
`-f` path in the Job manifest or copy the desired dump to `latest.sql` first.

Restore one table or inspect the dump before applying:

```bash
kubectl -n db run restore-shell --rm -it --restart=Never \
  --image=busybox:1.36 \
  --overrides='{"spec":{"containers":[{"name":"restore-shell","image":"busybox:1.36","command":["sh","-c","ls -lh /backup; head -40 /backup/latest.sql"],"volumeMounts":[{"name":"b","mountPath":"/backup"}]}],"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"backup-pvc"}}]}}'
```

### 4.2 Kubernetes restore when the database volume is empty or corrupt

Use this when PostgreSQL cannot start because the data directory is damaged.

```bash
# 1. Scale down the app and database (remove the HPA first so it cannot scale the app back up)
kubectl -n app delete hpa web --ignore-not-found
kubectl -n app scale deployment/web --replicas=0
kubectl -n db scale deployment/postgres --replicas=0

# 2. Preserve the damaged directory for forensics (on k8s-worker1)
#    sudo mv /mnt/data/postgres /mnt/data/postgres.corrupt-$(date +%F)

# 3. Ensure the PV/PVC are still bound and the mount path exists
kubectl -n db get pvc postgres-pvc
#    sudo mkdir -p /mnt/data/postgres
#    sudo chown -R 999:999 /mnt/data/postgres   # postgres UID in the official image

# 4. Start PostgreSQL with an empty data directory
kubectl -n db scale deployment/postgres --replicas=1
kubectl -n db rollout status deployment/postgres

# 5. Restore the latest dump
kubectl apply -f kubernetes/k8s/ops/pg-restore-job.yaml
kubectl -n db wait --for=condition=complete job/pg-restore --timeout=10m
kubectl -n db logs job/pg-restore

# 6. Verify and restart the app
kubectl -n db exec deploy/postgres -c postgres -- psql -U appuser -d appdb -c 'SELECT COUNT(*) FROM items;'
kubectl -n app scale deployment/web --replicas=2
kubectl apply -f kubernetes/k8s/06-hpa.yaml
kubectl -n db delete job pg-restore
```

If the `backup-pvc` is also unavailable (same failed node), use the off-site copy from section 3.2
and copy it into a new backup volume.

### 4.3 Docker restore

From a logical dump (custom format):

```bash
cd docker
docker cp appdb-YYYY-MM-DD.dump pg_db:/tmp/appdb.dump
docker exec -e PGPASSWORD="$(grep '^DB_PASSWORD=' .env | cut -d= -f2-)" pg_db \
  pg_restore -U appuser -d appdb --clean --if-exists /tmp/appdb.dump
docker exec pg_db rm /tmp/appdb.dump
```

From a volume archive:

```bash
cd docker
docker compose down

docker run --rm \
  -v docker_pgdata:/data \
  -v "$PWD":/backup \
  alpine:3.20 \
  sh -c 'rm -rf /data/* && tar xzf /backup/docker_pgdata-YYYY-MM-DD.tgz -C /data'

docker compose up -d --build
docker compose ps
curl -i http://localhost/
```

Recreate the volume from scratch if the archive is missing:

```bash
cd docker
docker compose down -v
docker compose up -d --build
```

This loses all previous data; only do it when no backup is available or a clean demo is intended.

---

## 5. Failure Scenarios and Runbooks

### 5.1 Application pod crash or failed readiness

**Impact:** one replica unavailable; the Service routes to the remaining ready pod.

**Detection:**

```bash
kubectl -n app get pods
kubectl -n app get events --sort-by=.lastTimestamp | tail -20
```

**Recovery:** Kubernetes restarts the container automatically. If it crash-loops:

```bash
kubectl -n app logs <pod> --previous
kubectl -n app describe pod <pod>
kubectl -n app rollout restart deployment/web
```

If a new image caused the failure, roll back:

```bash
kubectl -n app rollout undo deployment/web
kubectl -n app rollout status deployment/web
```

**Validate:** `kubectl -n app get pods` shows 2/2 ready; `curl http://<node-ip>:31000/` returns 200.

---

### 5.2 Bad application deployment (rollback)

**Impact:** new pods fail readiness or return errors.

**Recovery:**

```bash
kubectl -n app rollout history deployment/web
kubectl -n app rollout undo deployment/web                 # previous revision
kubectl -n app rollout undo deployment/web --to-revision=1 # specific revision
kubectl -n app rollout status deployment/web
```

Because `maxUnavailable: 0`, the old pods remain available until the new ones pass `/ready`.

**Validate:** `kubectl -n app get rs` shows the old ReplicaSet scaled up, and requests succeed.

---

### 5.3 Worker node failure (application tier)

**Impact:** web pods on the failed node become unavailable; after ~30 seconds the
`unreachable`/`not-ready` tolerations allow rescheduling.

**Detection:**

```bash
kubectl get nodes -w
kubectl -n app get pods -o wide
kubectl describe node <failed-node> | tail -30
```

**Recovery:** no manual action for the app if another worker has capacity. Kubernetes evicts the
pods and the Deployment creates replacements. Restore the node when possible:

```bash
# On the failed worker
sudo systemctl start k3s-agent
# or, if the node is unrecoverable, remove it from the cluster
kubectl delete node <failed-node>
```

**Validate:** `kubectl -n app get pods -o wide` shows both replicas on healthy nodes.

> If the failed node is `k8s-worker1`, PostgreSQL is affected. See 5.4.

---

### 5.4 `k8s-worker1` failure (database node)

**Impact:** the PostgreSQL pod cannot be scheduled elsewhere because both PVs are `hostPath`
volumes pinned to `k8s-worker1`. The application loses its database; writes fail.

**Options, in order of preference:**

1. **Recover the node with its disk intact.** Restart the k3s agent, wait for `Ready`, and confirm
   the PostgreSQL pod starts and the PVC remains bound. This preserves all data.
2. **Move the data to another node.** If the node is gone but the disk is available, copy
   `/mnt/data/postgres` and `/mnt/data/pg-backup` to the replacement node at the same paths, then
   update the PV `nodeAffinity` hostname to the new node. Because the PVs are static, you may need
   to delete and recreate the PV/PVC objects (keep the data) or patch the node affinity.
3. **Restore from an off-site backup.** If the disk is lost, create new `hostPath` directories and
   PVs on a healthy worker, restore `latest.sql` (or the off-site copy), and point the app at the
   recreated database.

Example of option 3 using `k8s-worker2`:

```bash
# 1. Stop the app (remove the HPA first so it cannot scale the app back up)
kubectl -n app delete hpa web --ignore-not-found
kubectl -n app scale deployment/web --replicas=0

# 2. Remove the old database workload and storage objects (data on the failed node is untouched)
kubectl -n db delete deployment postgres --ignore-not-found
kubectl -n db delete pvc postgres-pvc backup-pvc --ignore-not-found
kubectl delete pv postgres-pv backup-pv --ignore-not-found

# 3. On k8s-worker2, create the directories and fix ownership
#    sudo mkdir -p /mnt/data/postgres /mnt/data/pg-backup
#    sudo chown -R 999:999 /mnt/data/postgres

# 4. Edit 02-db-storage.yaml: change hostPath paths if needed and nodeAffinity to k8s-worker2
#    Then apply
kubectl apply -f kubernetes/k8s/02-db-storage.yaml
kubectl apply -f kubernetes/k8s/03-postgres.yaml
kubectl -n db rollout status deployment/postgres

# 5. Copy the latest dump into the new backup volume and restore
kubectl apply -f kubernetes/k8s/ops/pg-restore-job.yaml
kubectl -n db wait --for=condition=complete job/pg-restore --timeout=10m
kubectl -n db logs job/pg-restore

# 6. Restart the app and validate
kubectl -n app scale deployment/web --replicas=2
kubectl apply -f kubernetes/k8s/06-hpa.yaml
kubectl -n app rollout status deployment/web
kubectl -n db delete job pg-restore
```

**Data loss:** up to 24 hours (last successful backup). If the backup volume was also on the failed
node and no off-site copy exists, the data is unrecoverable.

To seed the new backup volume from an off-site copy, start a pod that mounts `backup-pvc` and use
`kubectl cp` (the reverse of section 3.2) to place the dump at `/backup/latest.sql` before running
the restore Job.

**Validate:** PVCs `Bound`, `postgres` ready, rows present, app returns 200.

---

### 5.5 Database corruption

**Symptoms:** PostgreSQL crashes, `invalid page`, `could not read block`, or queries fail
consistently.

**Recovery:** follow 4.2 (empty data directory + restore). If the database still starts, take a
fresh logical dump of readable tables before replacing the data directory, then restore.

**Validate:** `pg_isready` succeeds, `SELECT COUNT(*)` returns expected rows, app `/ready` is 200.

---

### 5.6 Accidental namespace or PVC deletion

**Impact:** `kubectl delete namespace db` removes the Deployment, Service, PVCs, Secrets and Jobs.
The `hostPath` data remains on the node, but the PV objects and bindings are gone.

**Recovery:**

```bash
# Recreate namespaces and configuration
kubectl apply -f kubernetes/k8s/00-namespaces.yaml
kubectl apply -f kubernetes/k8s/01-db-secret.yaml
kubectl apply -f kubernetes/k8s/02-db-storage.yaml

# If the PVs were deleted, point them at the existing directories on k8s-worker1.
# If the data directory was also deleted, the PVC will initialize an empty database.

kubectl apply -f kubernetes/k8s/03-postgres.yaml
kubectl apply -f kubernetes/k8s/04-app-config.yaml
kubectl apply -f kubernetes/k8s/05-app.yaml
kubectl apply -f kubernetes/k8s/06-hpa.yaml
kubectl apply -f kubernetes/k8s/07-rbac.yaml
kubectl apply -f kubernetes/k8s/08-gateway.yaml
kubectl apply -f kubernetes/k8s/09-networkpolicies.yaml
kubectl apply -f kubernetes/k8s/10-db-cronjobs.yaml
```

If the data directory was lost too, restore from the backup volume (if it survived) or the off-site
copy. Recreate the TLS secret if the `nginx-gateway` namespace was also deleted.

---

### 5.7 Total cluster loss

**Impact:** all nodes or the control plane are gone. Workloads and in-cluster storage are
unavailable.

**Recovery:**

1. Rebuild the three-node k3s cluster (see [`deployment.md`](./deployment.md), Part B).
2. Reinstall NGINX Gateway Fabric and the Gateway API CRDs.
3. Recreate the namespaces and secrets.
4. Recreate the PV/PVCs. If the old node disks are available, mount the same paths on
   `k8s-worker1`; otherwise start with empty volumes and restore.
5. Apply the manifests in the documented order.
6. Restore the latest off-site database dump.
7. Recreate the `app-tls` secret (or issue a new certificate).
8. Validate with the functional checks in section 6.

**RTO:** approximately 30–60 minutes with the manifests and a known-good dump.

---

### 5.8 Backup loss or corruption

**Detection:** the backup CronJob fails; `latest.sql` is missing or truncated; the restore Job
fails with a syntax/EOF error.

**Recovery:**

- Inspect the backup volume and job logs.
- If an older dump is intact, copy it to `latest.sql` and restore.
- If no local dump is intact, use the off-site copy.
- If neither exists, the data is unrecoverable; rebuild the database schema by starting the
  application, which creates the `items` table, and accept the data loss.

**Prevention:** verify dumps automatically (restore into a scratch database), upload to object
storage, and monitor backup job failures.

---

### 5.9 Credential exposure

**Impact:** database credentials or the TLS private key are exposed.

**Recovery:**

1. Rotate the database password:

   ```bash
   kubectl -n db exec deploy/postgres -c postgres -- \
     psql -U appuser -d appdb -c "ALTER USER appuser WITH PASSWORD '<new-password>';"
   ```

2. Update `postgres-secret` and `app-db-secret` with the new value.
3. Restart the application and database pods.
4. Reissue the TLS certificate and replace the `app-tls` secret.
5. Remove the old credentials from Git history if they were committed; use a secret manager going
   forward.

---

## 6. Post-Recovery Validation Checklist

Run these checks after any recovery:

```bash
# Cluster and workloads
kubectl get nodes
kubectl get pods -A
kubectl -n app get deploy,rs,pod,svc,endpoints,hpa
kubectl -n db  get deploy,pod,svc,endpoints,pvc,pv,cronjob,job

# Application health
kubectl -n app rollout status deployment/web
kubectl -n db rollout status deployment/postgres
kubectl -n app exec deploy/web -- wget -qO- http://127.0.0.1:3000/healthz
kubectl -n app exec deploy/web -- wget -qO- http://127.0.0.1:3000/ready

# External access
curl -i http://<node-ip>:31000/
curl -i -H 'Host: app.local' http://<gateway-ip>/
curl -k -i https://app.local/

# Data
kubectl -n app exec deploy/web -- wget -qO- http://127.0.0.1:3000/items
kubectl -n db exec deploy/postgres -c postgres -- \
  psql -U appuser -d appdb -c 'SELECT COUNT(*) FROM items;'

# Backups
kubectl -n db get cronjob pg-backup
kubectl -n db get jobs --sort-by=.metadata.creationTimestamp | tail -5
```

Docker equivalent:

```bash
cd docker
docker compose ps
docker compose logs --tail=50
curl -i http://localhost/
docker volume inspect docker_pgdata
```

Acceptance criteria:

- [ ] All nodes `Ready`.
- [ ] `web` has the expected ready replicas; `postgres` is `1/1 Ready`.
- [ ] Both PVCs are `Bound`.
- [ ] `/healthz` and `/ready` return 200.
- [ ] External access (NodePort and/or Gateway) returns 200.
- [ ] The row count matches the expected post-restore state.
- [ ] A new backup completes successfully.
- [ ] No pods are in `CrashLoopBackOff`, `ImagePullBackOff`, or `Pending`.

---

## 7. Preventive Measures

| Measure | Why |
|---------|-----|
| Copy dumps off `k8s-worker1` | The backup volume is on the same node as the database |
| Test restores regularly | An untested backup is not a backup |
| Add WAL archiving / PITR | Reduce RPO below 24 hours |
| Use a CSI StorageClass | `hostPath` cannot follow a pod to another node |
| Run PostgreSQL with a replica/operator | Database failover and higher availability |
| Monitor backup and storage CronJobs | Detect failures before a disaster |
| Rotate demo secrets | Current values are in Git |
| Add `ResourceQuota`/`LimitRange` | Prevent a runaway workload from exhausting a node |
| Add Pod Security Admission labels / `securityContext` | Block privileged pods and enforce non-root |
| Store TLS keys outside Git | The certificate is generated, not committed |
| Document and rehearse runbooks | Recovery under pressure is faster when practised |

---

## 8. Related Documentation

- [Architecture](./architecture.md)
- [Deployment](./deployment.md)
- [Troubleshooting](./troubleshooting.md)
- [Task 1 Docker documentation](./task_1_docker_documentation.md)
