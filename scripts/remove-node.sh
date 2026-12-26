#!/usr/bin/env bash
set -euo pipefail

#
# Delete stale Kubernetes Node objects after their VMs are destroyed, so a
# recreated VM can register with the same node name instead of failing on the
# old node password.
#
# Usage: ./scripts/remove-node.sh <node> [<node>...]
#

if [ "$#" -eq 0 ]; then
    echo "Usage: $0 <node> [<node>...]" >&2
    exit 1
fi

command -v kubectl >/dev/null || {
    echo "kubectl is required" >&2
    exit 1
}

for node in "$@"; do
    kubectl delete node "$node" --ignore-not-found >/dev/null
    echo "node/$node: removed Kubernetes Node object"
done
