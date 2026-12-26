#!/usr/bin/env bash
set -euo pipefail

#
# Finish provisioning a node after `pulumi up` has created the VM and cloud-init
# has installed the guest. Applies Kubernetes role labels and registers a
# Proxmox VM's Longhorn data disk.
#
# Usage: ./scripts/provision-node.sh <node> [<node>...]
# Run where kubectl and Pulumi are configured for the target cluster.
#

NODE_READY_TIMEOUT=${NODE_READY_TIMEOUT:-600}
LONGHORN_TIMEOUT=${LONGHORN_TIMEOUT:-600}

usage() {
    cat >&2 <<EOF
Usage: $0 <node> [<node>...]

Run after 'pulumi up' once the VM has joined K3s. Available nodes are listed
from the 'vms' stack output.
EOF
}

require_command() {
    command -v "$1" >/dev/null || {
        echo "$1 is required" >&2
        exit 1
    }
}

wait_for_node() {
    local node=$1
    local deadline=$((SECONDS + NODE_READY_TIMEOUT))
    until kubectl get node "$node" >/dev/null 2>&1; do
        if ((SECONDS >= deadline)); then
            echo "Timed out waiting for node/$node to register" >&2
            return 1
        fi
        sleep 5
    done
    kubectl wait --for=condition=Ready "node/$node" --timeout="${NODE_READY_TIMEOUT}s"
}

role_labels_for_node() {
    local node=$1
    jq -r -f "$JQ_DIR/role-labels.jq" --arg node "$node" <<<"$VMS"
}

apply_role_labels() {
    local node=$1
    local labels=()
    mapfile -t labels < <(role_labels_for_node "$node")
    if [ "${#labels[@]}" -eq 0 ]; then
        echo "node/$node: no role labels to apply"
        return 0
    fi
    local label
    for label in "${labels[@]}"; do
        kubectl label node "$node" "$label" --overwrite >/dev/null
        echo "node/$node: applied $label"
    done
}

wait_for_longhorn_node() {
    local node=$1
    local deadline=$((SECONDS + LONGHORN_TIMEOUT))
    echo "node/$node: waiting for Longhorn node"
    until kubectl -n longhorn-system get nodes.longhorn.io "$node" >/dev/null 2>&1; do
        if ((SECONDS >= deadline)); then
            echo "Timed out waiting for Longhorn node/$node" >&2
            return 1
        fi
        sleep 5
    done
}

patch_longhorn_disk() {
    local node=$1
    local deadline=$((SECONDS + LONGHORN_TIMEOUT))
    echo "node/$node: configuring Longhorn data disk"
    while true; do
        local current patch result
        current=$(kubectl -n longhorn-system get nodes.longhorn.io "$node" -o json)
        patch=$(jq -c -f "$JQ_DIR/longhorn-disk-patch.jq" <<<"$current")
        if result=$(kubectl -n longhorn-system patch nodes.longhorn.io "$node" \
            --type=merge -p "$patch" 2>&1); then
            return 0
        fi
        if ((SECONDS >= deadline)); then
            echo "Failed to configure Longhorn disk on node/$node: $result" >&2
            return 1
        fi
        sleep 5
    done
}

reset_stale_longhorn_disks() {
    local node=$1
    local node_created current patch
    node_created=$(kubectl get node "$node" -o jsonpath='{.metadata.creationTimestamp}')
    current=$(kubectl -n longhorn-system get nodes.longhorn.io "$node" -o json)
    patch=$(jq -c --arg nodeCreated "$node_created" \
        -f "$JQ_DIR/longhorn-disk-reset.jq" <<<"$current")
    if [ "$patch" = "{}" ]; then
        return 0
    fi
    echo "node/$node: resetting stale Longhorn disk IDs"
    kubectl -n longhorn-system patch nodes.longhorn.io "$node" \
        --subresource=status --type=merge -p "$patch" >/dev/null
}

wait_for_longhorn_disk() {
    local node=$1
    local deadline=$((SECONDS + LONGHORN_TIMEOUT))
    echo "node/$node: waiting for Longhorn data disk to become ready and schedulable"
    while true; do
        reset_stale_longhorn_disks "$node"
        if kubectl -n longhorn-system get nodes.longhorn.io "$node" -o json |
            jq -e -f "$JQ_DIR/longhorn-disk-ready.jq" >/dev/null 2>&1; then
            break
        fi
        if ((SECONDS >= deadline)); then
            echo "Timed out waiting for Longhorn data disk on node/$node" >&2
            return 1
        fi
        sleep 5
    done
    echo "node/$node: Longhorn data disk ready"
}

provision_longhorn() {
    local node=$1
    wait_for_longhorn_node "$node"
    patch_longhorn_disk "$node"
    wait_for_longhorn_disk "$node"
}

provision_node() {
    local node=$1
    local info
    info=$(jq -c --arg node "$node" '.[$node]' <<<"$VMS")
    if [ "$info" = "null" ]; then
        echo "Node '$node' is not defined in proxmox:vms" >&2
        exit 1
    fi
    echo "==> $node: waiting for Kubernetes node"
    wait_for_node "$node"
    apply_role_labels "$node"
    if jq -e --arg node "$node" \
        '.[$node].features | any(. == "longhorn")' >/dev/null <<<"$VMS"; then
        provision_longhorn "$node"
    fi
    echo "==> $node: provisioning complete"
}

if [ "$#" -eq 0 ]; then
    usage
    echo >&2
    echo "Available nodes:" >&2
    pulumi stack output vms --json 2>/dev/null | jq -r 'keys[]' >&2 || true
    exit 1
fi

require_command kubectl
require_command jq

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
JQ_DIR="$SCRIPT_DIR/jq"
cd "$(dirname -- "$SCRIPT_DIR")"
VMS=$(pulumi stack output vms --json)

for node in "$@"; do
    provision_node "$node"
done
