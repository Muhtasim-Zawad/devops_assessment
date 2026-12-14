#!/usr/bin/env bash
set -euo pipefail

CLUSTER_NAME="${1:-lab-cluster}"

k3d cluster create "${CLUSTER_NAME}" --servers 1 --agents 2
kubectl config use-context "k3d-${CLUSTER_NAME}"
kubectl get nodes -o wide