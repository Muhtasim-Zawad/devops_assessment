# Task 5 — Application Deployment & CI/CD

A containerized Node.js service that is **built, scanned, tagged, pushed and deployed to
Kubernetes by a GitHub Actions pipeline** running on a self-hosted runner. Every push to `main`
produces a new immutable image tag, rolls the Deployment forward with zero downtime, verifies the
release over HTTP, and automatically rolls back if the rollout or the health check fails.

| Item | Value |
|------|-------|
| Application | Minimal Node.js HTTP service (`app/server.js`, no npm dependencies) |
| Image | `docker.io/zawad131/minimal-node-app` |
| Tag scheme | `v<run_number>-<short_sha>` (e.g. `v12-a1b2c3d`) |
| Pipeline | GitHub Actions — [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml) |
| Runner | Self-hosted Linux runner (`runs-on: [self-hosted, linux]`) |
| Cluster | 3-node k3d cluster (`scripts/setup-k3d.sh`) |
| Registry | Docker Hub |
| Security gate | Trivy image scan (HIGH / CRITICAL, fail on findings) |

> **Repository note:** the runs shown here execute in the
> [`ci_cd_pipeline_practice`](https://github.com/Muhtasim-Zawad/ci_cd_pipeline_practice) repository,
> where this workflow lives at the repository root. GitHub Actions only reads
> `.github/workflows/` from a repository root, so to enable the pipeline in the assessment
> repository, move `Task05/.github/workflows/deploy.yml` to `.github/workflows/deploy.yml` and
> change the build step to `docker build -f Task05/Dockerfile -t "${IMAGE}" Task05` (the Dockerfile
> expects the `Task05` folder as build context).

---

## Pipeline Evidence

![GitHub Actions pipeline run](./pipeline_flow_pic.png)

The screenshot above is the successful `deploy` job from GitHub Actions. The rollback step is
shown greyed out because it is **conditional** (`if: failure() && ...`) and the release succeeded.

---

## Repository Layout

```text
Task05/
├── .github/
│   └── workflows/
│       └── deploy.yml          # build → scan → push → deploy → health check → rollback
├── app/
│   ├── package.json            # name: minimal-node-app, start script
│   └── server.js               # HTTP server: "/" and "/healthz"
├── k8s/
│   ├── deployment.yaml         # 2 replicas, RollingUpdate, probes, revision history
│   └── service.yaml            # ClusterIP :80 → container :3000
├── scripts/
│   └── setup-k3d.sh            # creates a 3-node k3d cluster (1 server, 2 agents)
├── Dockerfile                  # node:26-alpine, non-root user, EXPOSE 3000
└── pipeline_flow_pic.png       # successful GitHub Actions run
```

---

## How the Pipeline Works

```mermaid
flowchart LR
    A([push to main]) --> B[Checkout]
    B --> C[Compute tag<br/>vN-shortsha]
    C --> D[Build image]
    D --> E{Trivy scan<br/>HIGH/CRITICAL}
    E -->|fail| X([job fails])
    E -->|pass| F[Push to Docker Hub]
    F --> G[Apply Service + Deployment<br/>set image + APP_VERSION]
    G --> H[kubectl rollout status<br/>timeout 120s]
    H --> I[Post-deploy health check<br/>port-forward + curl /healthz]
    I -->|ok| S([release live])
    H -->|fail| R[kubectl rollout undo]
    I -->|fail| R
    R --> R2[rollout status] --> X
```

### Step-by-step

| # | Step | What it does |
|---|------|--------------|
| 1 | **Checkout** | `actions/checkout@v6` pulls the repository onto the runner. |
| 2 | **Compute version tag** | `v${GITHUB_RUN_NUMBER}-${short_sha}` written to `$GITHUB_OUTPUT` — a unique, traceable tag for every build. |
| 3 | **Build Docker image** | `docker build -t <user>/minimal-node-app:<tag> -f Dockerfile .` |
| 4 | **Trivy vulnerability scan** | `trivy image --severity HIGH,CRITICAL --ignore-unfixed` — non-zero exit fails the job before anything is published. |
| 5 | **Push to Docker Hub** | `docker login` using `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`, then pushes the versioned tag. |
| 6 | **Deploy to k3d cluster** | `kubectl apply` for `service.yaml` and `deployment.yaml`, then `kubectl set image` and `kubectl set env APP_VERSION`, then `kubectl rollout status --timeout=120s`. |
| 7 | **Post-deployment health check** | Port-forwards the Service to `127.0.0.1:18080`, calls `/healthz`, and asserts the body contains `"status":"ok"`. |
| 8 | **Rollback on failure** | Runs only if step 6 or 7 failed: `kubectl rollout undo` followed by `rollout status`. |

The workflow triggers on **`push` to `main`** only, and shares configuration through job-level
`env` (`IMAGE_NAME`, `DEPLOYMENT_NAME`, `SERVICE_NAME`, `NAMESPACE`).

---

## Application

`app/server.js` is a dependency-free HTTP server:

| Route | Behaviour |
|-------|-----------|
| `GET /healthz` | `200` + `{"status":"ok","version":"<APP_VERSION>"}`; `500` + `{"status":"unhealthy"}` when `SIMULATE_FAIL=true` |
| `GET /` | `200` + `Minimal Node.js service (<APP_VERSION>)` |

`APP_VERSION` is injected by the pipeline (`kubectl set env`), so the running endpoint proves which
image tag is live — useful when verifying a rollout or a rollback.

> **Note on the application:** this is a purpose-built minimal service rather than a large
> third-party open-source project. The pipeline itself is image-agnostic: pointing it at an
> existing OSS application only requires changing the `Dockerfile` (and, if needed, the
> `IMAGE_NAME`, port and health path).

---

## Prerequisites

| Requirement | Notes |
|-------------|-------|
| Docker Engine | On the runner host; the runner user must be in the `docker` group |
| `kubectl` | Configured against the target cluster (`~/.kube/config` on the self-hosted runner) |
| k3d + kubectl | For the local cluster: `scripts/setup-k3d.sh` |
| Trivy | Installed on the runner (`trivy --version`) |
| Docker Hub account | With a read/write access token |
| Self-hosted runner | Registered with the `self-hosted, linux` labels |

### Create the cluster

```bash
bash scripts/setup-k3d.sh lab-cluster
# creates 1 server + 2 agents and switches kubectl to k3d-lab-cluster
kubectl get nodes -o wide
```

### Configure repository secrets

`Settings → Secrets and variables → Actions` on the GitHub repository:

| Secret | Purpose |
|--------|---------|
| `DOCKERHUB_USERNAME` | Docker Hub account name |
| `DOCKERHUB_TOKEN` | Docker Hub access token (not the account password) |

No kubeconfig secret is required because the pipeline runs on a **self-hosted** runner whose
`~/.kube/config` already points at the k3d cluster. For a GitHub-hosted runner, add a
`KUBECONFIG` secret and write it to a file before the deploy step.

### Register the self-hosted runner

```bash
mkdir -p ~/actions-runner && cd ~/actions-runner
curl -o actions-runner-linux-x64.tar.gz -L \
  https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-x64-2.338.2.tar.gz
echo "<sha256>  actions-runner-linux-x64.tar.gz" | shasum -a 256 -c
tar xzf ./actions-runner-linux-x64.tar.gz

# Token comes from: repo → Settings → Actions → Runners → New self-hosted runner
./config.sh --url https://github.com/<owner>/<repo> --token <REGISTRATION_TOKEN>
./run.sh
```

`./config.sh` registers the runner with the default labels `self-hosted`, `Linux`, `X64`, which
match `runs-on: [self-hosted, linux]` in the workflow.

---

## Running the Pipeline

```bash
git add .
git commit -m "feat: new release"
git push origin main
```

Watch the job under **Actions → Build, Scan, Deploy & Verify → deploy**. A successful run ends with
`Complete job` and the rollback step skipped.

### Verify the release

```bash
kubectl get deploy,po,svc -l app=minimal-node-app
kubectl rollout status deployment/minimal-node-app

kubectl port-forward svc/minimal-node-app-svc 8080:80
curl -s http://127.0.0.1:8080/healthz
# {"status":"ok","version":"v12-a1b2c3d"}
```

The `version` field must match the tag computed in the **Compute version tag** step.

---

## Requirement Coverage

| Requirement | Implementation | Where |
|-------------|----------------|-------|
| Select an existing application | Minimal Node.js service used as the deployable workload¹ | `app/` |
| Build a Docker image | Multi-stage-free `node:26-alpine` build, non-root user | `Dockerfile` |
| Push image to Docker Hub | `docker login` + `docker push` | `deploy.yml` step 5 |
| CI/CD pipeline (Jenkins / GitHub Actions) | GitHub Actions workflow | `.github/workflows/deploy.yml` |
| Automate image building | Build step on every push to `main` | `deploy.yml` step 3 |
| Automate registry push | Push step, gated on the Trivy scan passing | `deploy.yml` step 5 |
| Automate Kubernetes deployment | `kubectl apply` + `set image` + `set env` | `deploy.yml` step 6 |
| Image version tagging | `v<run_number>-<short_sha>`, injected as `APP_VERSION` | `deploy.yml` step 2 |
| Rolling deployment | `RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1` | `k8s/deployment.yaml` |
| Deployment rollback | Automatic `kubectl rollout undo` on failure (plus manual command) | `deploy.yml` step 8 |
| Post-deployment health check | Port-forward + `curl /healthz`, asserts `"status":"ok"` | `deploy.yml` step 7 |

¹ The assessment workload is a purpose-built demo service instead of a large third-party OSS
project; the pipeline and manifests are generic and work with any container image.

---

## Zero-Downtime Rolling Deployment

```yaml
replicas: 2
strategy:
  type: RollingUpdate
  rollingUpdate:
    maxUnavailable: 0   # never drop below 2 ready pods
    maxSurge: 1         # one extra pod appears during the update
revisionHistoryLimit: 5 # keeps 5 old ReplicaSets so rollback is possible
```

Because `maxUnavailable: 0`, a new pod must pass its **readiness probe** (`/healthz`, 2 s initial
delay, 5 s period) before an old pod is terminated. The **liveness probe** (10 s period) restarts a
wedged container. `kubectl rollout status --timeout=120s` blocks the pipeline until all replicas run
the new image, so the pipeline fails fast on a broken release.

---

## Rollback

**Automatic** — the final workflow step runs when the deploy or health step fails:

```yaml
if: failure() && (steps.k8s_deploy.outcome == 'failure' || steps.health_check.outcome == 'failure')
run: |
  kubectl rollout undo -n default deployment/minimal-node-app
  kubectl rollout status -n default deployment/minimal-node-app --timeout=120s
```

**Manual**, if you need to revert after a successful pipeline run:

```bash
kubectl rollout history deployment/minimal-node-app
kubectl rollout undo deployment/minimal-node-app                 # previous revision
kubectl rollout undo deployment/minimal-node-app --to-revision=3 # specific revision
kubectl rollout status deployment/minimal-node-app
```

### Failure drill (demonstrates the rollback path)

```bash
# Break the release: the app returns 500 on /healthz, readiness fails, rollout times out
kubectl set env deployment/minimal-node-app SIMULATE_FAIL=true

# The pipeline-equivalent checks
kubectl rollout status deployment/minimal-node-app --timeout=60s   # fails
kubectl rollout undo deployment/minimal-node-app
kubectl rollout status deployment/minimal-node-app
kubectl set env deployment/minimal-node-app SIMULATE_FAIL=false
```

In the pipeline, `SIMULATE_FAIL=true` makes `rollout status` time out in **Deploy to k3d cluster**,
which triggers the rollback step and reverts the Deployment to the previous revision.

---

## Post-Deployment Health Check

```bash
kubectl port-forward -n default svc/minimal-node-app-svc 18080:80 &
sleep 2
BODY=$(curl -fsS --max-time 5 http://127.0.0.1:18080/healthz)
echo "$BODY" | grep -q '"status":"ok"'
```

The check validates the **whole path** — Service → endpoint → pod → application — not just pod
status. A pod can be `Running` while the Service or the application is broken; this gate catches
that. The `trap` stops the port-forward even when the check fails, so the runner stays clean.

---

## Manual Reproduction

Run the same sequence locally without Actions:

```bash
TAG="v$(date +%s)-$(git rev-parse --short HEAD)"
IMAGE="zawad131/minimal-node-app:${TAG}"

docker build -t "${IMAGE}" -f Dockerfile .
trivy image --severity HIGH,CRITICAL --ignore-unfixed --no-progress "${IMAGE}"
docker push "${IMAGE}"

kubectl apply -f k8s/service.yaml
kubectl apply -f k8s/deployment.yaml
kubectl set image deployment/minimal-node-app app="${IMAGE}"
kubectl set env deployment/minimal-node-app APP_VERSION="${TAG}"
kubectl rollout status deployment/minimal-node-app --timeout=120s

kubectl port-forward svc/minimal-node-app-svc 18080:80 &
curl -fsS http://127.0.0.1:18080/healthz
```

---

## Evidence

### Runner log (successful iteration)

```text
2026-12-14 06:46:46Z: Running job: deploy   → Failed
2026-12-14 07:05:29Z: Running job: deploy   → Failed
2026-12-14 07:16:28Z: Running job: deploy   → Failed
2026-12-14 07:20:27Z: Running job: deploy   → Failed
2026-12-14 07:24:40Z: Running job: deploy   → Succeeded
```

Earlier iterations failed while the runner/cluster/registry setup was being fixed
(k3d cluster not yet reachable, Docker/registry credentials, and Trivy availability). Once the
runner had `kubectl`, Docker access and Trivy installed, the run completed in **1 m 32 s**.

### Step timing from the successful run

| Step | Duration |
|------|----------|
| Set up job | 3 s |
| Checkout | 1 s |
| Compute version tag | 0 s |
| Build Docker image | 3 s |
| Trivy vulnerability scan | 0 s |
| Push to Docker Hub | 22 s |
| Deploy to k3d cluster | 52 s |
| Post-deployment health check | 2 s |
| Rollback on deploy or health failure | skipped (success path) |
| Complete job | 1 s |

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `Job deploy completed with result: Failed` at **Build** | Docker daemon not reachable by the runner user | `sudo usermod -aG docker $USER`, then restart the runner |
| **Push to Docker Hub** denied | Wrong token or missing repo scope | Recreate the token with *Read & Write* and update `DOCKERHUB_TOKEN` |
| **Trivy** "command not found" | Trivy missing on the runner | Install Trivy on the runner host |
| `rollout status` times out | Image pull error, crash loop, or readiness probe failing | `kubectl describe pod`, `kubectl logs`, `kubectl get events` |
| `ImagePullBackOff` | Tag never pushed, or private repo without `imagePullSecrets` | Confirm the tag exists on Docker Hub; keep the repo public for the demo |
| Health check `curl` fails | Service selector/port mismatch, or app not ready | `kubectl get endpoints minimal-node-app-svc`, check `targetPort: 3000` |
| `port-forward` "bind: address already in use" | Previous forward still running | `pkill -f port-forward` or change `18080` |
| Rollback job also fails | No previous revision with a good image | `kubectl rollout history`; redeploy a known-good tag manually |

### Quick diagnostics

```bash
kubectl get deploy,po,svc,endpoints -l app=minimal-node-app -o wide
kubectl describe deployment minimal-node-app
kubectl logs -l app=minimal-node-app --tail=50
kubectl rollout history deployment/minimal-node-app
kubectl get events --sort-by=.lastTimestamp | tail -20
```

---

## Cleanup

```bash
kubectl delete -f k8s/deployment.yaml -f k8s/service.yaml
k3d cluster delete lab-cluster
```

Images remain on Docker Hub (remove tags there if a clean registry is required).
