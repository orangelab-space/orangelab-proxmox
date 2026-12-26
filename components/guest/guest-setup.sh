#!/usr/bin/env bash
set -euo pipefail

# Env: NODE_NAME hostname/tailscale name; HEADSCALE_URL, HEADSCALE_AUTH_KEY
# tailnet join; CLUSTER_CIDR, SERVICE_CIDR firewall sources; FEATURE_K3S,
# FEATURE_LONGHORN feature flags; HOST_PCI enables GPU driver packages;
# GPU_GTT_SIZE_MB sets amdgpu.gttsize when HOST_PCI is true; K3S_SERVER_IP,
# K3S_AGENT_TOKEN K3s join; KUBELET_LABELS, NODE_TAINTS kubelet flags.
# shellcheck source=/dev/null
source /etc/provision-guest.env

install_packages() {
    local packages=(
        tailscale
        firewalld
        qemu-guest-agent
        iscsi-initiator-utils
        policycoreutils
    )
    if [ "$FEATURE_LONGHORN" = "true" ]; then
        packages+=(nfs-utils cryptsetup)
    fi
    if [ "$HOST_PCI" = "true" ]; then
        packages+=(amd-gpu-firmware grubby "kernel-modules-$(uname -r)")
    fi
    echo "==> Installing packages"
    dnf install -y "${packages[@]}"
    systemctl daemon-reload
    systemctl enable --now tailscaled firewalld qemu-guest-agent \
        iscsid.socket iscsid.service
}

load_gpu_driver() {
    if [ "$HOST_PCI" != "true" ]; then
        return 0
    fi
    echo "==> Loading GPU driver"
    modprobe amdgpu
}

configure_gpu_gtt() {
    if [ "$HOST_PCI" != "true" ] || [ -z "${GPU_GTT_SIZE_MB:-}" ]; then
        return 0
    fi
    echo "==> Configuring GPU GTT size (${GPU_GTT_SIZE_MB} MB, applies on reboot)"
    grubby --update-kernel=ALL --args="amdgpu.gttsize=${GPU_GTT_SIZE_MB}"
}

# cloudinit.Bootstrap reads result.json through the guest agent; Fedora/RHEL
# restrict that by default. Keep SELinux enforcing.
allow_guest_agent_result_access() {
    if [ -f /etc/sysconfig/qemu-ga ]; then
        sed -i -E '/^FILTER_RPC_ARGS=/ s/--allow-rpcs=/--allow-rpcs=guest-file-open,guest-file-read,guest-file-close,/' /etc/sysconfig/qemu-ga
        sed -i -E '/^(BLACKLIST_RPC|BLOCK_RPCS)=/ { s/guest-file-(open|read|close),?//g; s/,("?)$/\1/; }' /etc/sysconfig/qemu-ga
    fi
    if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" = "Enforcing" ]; then
        setsebool -P virt_qemu_ga_read_nonsecurity_files on
    fi
    systemctl restart qemu-guest-agent
}

disable_swap() {
    echo "==> Disabling swap"
    swapoff -a || true
    systemctl mask dev-zram0.swap >/dev/null 2>&1 || true
}

join_tailnet() {
    echo "==> Joining tailnet"
    umask 077
    printf '%s' "$HEADSCALE_AUTH_KEY" > /run/headscale-authkey
    tailscale up --login-server "$HEADSCALE_URL" \
        --authkey file:/run/headscale-authkey --hostname "$NODE_NAME"
    rm -f /run/headscale-authkey
}

wait_for_tailnet_ip() {
    local node_ip=""
    for _ in $(seq 1 60); do
        node_ip=$(tailscale ip -4 2>/dev/null || true)
        [ -n "$node_ip" ] && break
        sleep 2
    done
    if [ -z "$node_ip" ]; then
        echo "tailscale did not get an IPv4 address" >&2
        return 1
    fi
    printf '%s\n' "$node_ip"
}

configure_firewall() {
    local zone
    zone=$(firewall-cmd --get-default-zone)
    echo "==> Configuring firewall"
    firewall-cmd --permanent --zone="$zone" --add-source="$CLUSTER_CIDR"
    firewall-cmd --permanent --zone="$zone" --add-source="$SERVICE_CIDR"
    firewall-cmd --permanent --zone="$zone" --add-port=6443/tcp
    firewall-cmd --permanent --zone="$zone" --add-port=10250/tcp
    firewall-cmd --permanent --zone="$zone" --add-port=41641/udp
    firewall-cmd --permanent --zone="$zone" --add-port=8472/udp
    firewall-cmd --permanent --zone="$zone" --add-interface=tailscale0
    firewall-cmd --reload
}

find_root_disk() {
    local source parent
    source=$(findmnt -no SOURCE /)
    source=${source%%\[*}
    parent=$(lsblk -no PKNAME "$source")
    if [ -n "$parent" ]; then
        printf '/dev/%s\n' "$parent"
    else
        printf '%s\n' "$source"
    fi
}

find_data_disk() {
    local root_disk
    root_disk=$(find_root_disk)
    lsblk -dpno NAME,TYPE | awk -v root="$root_disk" \
        '$2 == "disk" && $1 != root && $1 !~ /^\/dev\/zram/ { print $1; exit }'
}

prepare_longhorn_disk() {
    echo "==> Preparing Longhorn data disk"
    modprobe dm_crypt iscsi_tcp
    local data_disk
    data_disk=$(find_data_disk)
    if [ -z "$data_disk" ]; then
        echo "no data disk found for Longhorn" >&2
        return 1
    fi
    local label
    label=$(blkid -o value -s LABEL "$data_disk" 2>/dev/null || true)
    if [ "$label" != "data" ]; then
        mkfs.ext4 -F -L data "$data_disk"
    fi
    mkdir -p /mnt/data
    if ! grep -Eq 'LABEL=data[[:space:]]+/mnt/data[[:space:]]' /etc/fstab; then
        echo 'LABEL=data /mnt/data ext4 defaults,nofail 0 2' >> /etc/fstab
    fi
    mountpoint -q /mnt/data || mount /mnt/data
    mkdir -p /mnt/data/longhorn
    df -h /mnt/data
}

install_node_ip_guard() {
    local node_ip=$1
    mkdir -p /etc/systemd/system/k3s-agent.service.d
    cat >/etc/systemd/system/k3s-agent.service.d/10-tailscale-address.conf <<EOF
[Unit]
Wants=tailscaled.service
After=tailscaled.service

[Service]
ExecStartPre=/usr/local/sbin/k3s-node-ip-guard $node_ip
EOF
}

install_k3s_agent() {
    local node_ip=$1
    local k3s_url="https://${K3S_SERVER_IP}:6443"
    local args=(
        --server "$k3s_url"
        --token "$K3S_AGENT_TOKEN"
        --bind-address=0.0.0.0
        --flannel-iface=tailscale0
        --node-ip="$node_ip"
        --node-name="$NODE_NAME"
        --selinux
    )
    local label taint
    for label in "${KUBELET_LABELS[@]}"; do
        args+=(--node-label="$label")
    done
    for taint in "${NODE_TAINTS[@]}"; do
        args+=(--node-taint="$taint")
    done
    echo "==> Installing k3s agent"
    install_node_ip_guard "$node_ip"
    export K3S_URL="$k3s_url"
    export K3S_TOKEN="$K3S_AGENT_TOKEN"
    curl -sfL https://get.k3s.io | sh -s - "${args[@]}"
    systemctl daemon-reload
    systemctl enable k3s-agent.service --now
    systemctl restart k3s-agent.service
}

install_packages
configure_gpu_gtt
load_gpu_driver
allow_guest_agent_result_access
disable_swap
join_tailnet
NODE_IP=$(wait_for_tailnet_ip)
configure_firewall
if [ "$FEATURE_LONGHORN" = "true" ]; then
    prepare_longhorn_disk
fi
if [ "$FEATURE_K3S" = "true" ]; then
    install_k3s_agent "$NODE_IP"
fi
echo "==> Guest setup complete"
