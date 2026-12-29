# OrangeLab Proxmox

Provisions Proxmox VE virtual machines with Pulumi. Each VM is created from a
shared Fedora Cloud Base qcow2 image with a QEMU agent, a
`virtio-scsi-single` disk controller, and an optional second disk for Longhorn
storage nodes. Cloud-init installs the base guest packages, joins the tailnet,
configures firewalld, and optionally installs a K3s server or agent and prepares
the Longhorn data disk.

`pulumi up` owns Proxmox and guest first-boot actions. After the node joins
K3s, run `scripts/provision-node.sh <node>` on the management host to apply
Kubernetes role labels and register the Longhorn data disk. The manual node
guide in the OrangeLab repo remains for non-Pulumi nodes:
<https://github.com/orangelab-space/orangelab/blob/main/docs/proxmox-node.md>.

## Prerequisites

- Proxmox VE 8.4+ or 9 with root access to the host.
- Outbound access from the Proxmox host to the cloud image URL.
- API token for the Proxmox API (`<user>@<realm>!<token-name>=<uuid>`) with
  permissions to manage VMs and datastores. The token is stored as a Pulumi
  secret and never committed.
- Storage for VM disks with `images` content.
- Storage for the downloaded image with the `Import` content type enabled
  (Datacenter → Storage → Edit → Content → Import).
- Storage with `iso` content for temporary cloud-init seed ISOs
  (`proxmox:cloudInitStorage`, default `local`).
- A public SSH key for the `ciUser` cloud-init account.
- A Headscale control URL and reusable `tag:cluster` preauth key.
- A K3s agent token. For a new cluster, generate one and enable `k3s-server` on one
  VM; for an existing cluster, use its token and server IP.
- `kubectl` and `jq` on the management host for `scripts/provision-node.sh`.
- A `proxmox:vms` entry for every VM, keyed by node name.

## Host preparation

On a fresh Proxmox node, set up API access and storage before deploying.

### API token

```sh
pveum user token add root@pam pulumi --privsep 0 --output-format json
```

The output contains a one-time `value`. Set `proxmox:apiToken` to
`root@pam!pulumi=<value>`; the token is stored only as a Pulumi secret. For
tighter permissions, use a dedicated user with VM/datastore permissions plus
`Datastore.AllocateTemplate`, `Sys.Audit` and `Sys.Modify` for image downloads.

### Storage

- VM disks need an `images` datastore available on the VM's `nodeName`. A local
  LVM-thin pool can be created with `pvcreate`, `vgcreate`, and
  `lvcreate --type thin-pool --name data --poolmetadatasize 16G --size <pool-size> data`.
- In a cluster, add the node to the existing lvmthin storage's node list so
  one storage ID works on every node:
  `pvesm set data --nodes <existing-node>,<new-node>`.
- Image downloads use a directory storage (for example `local`) with `import`
  content: `pvesm set local --content rootdir,vztmpl,snippets,iso,images,backup,import`.
  Point `proxmox:imageStorage` at that storage; the cloud image is downloaded
  there on every node that creates VMs, so it must exist on each of them. Seed ISOs use a storage with `iso` content
  (`proxmox:cloudInitStorage`, default `local`).
- Confirm with `pvesm status` on every node.

## Quick start

```sh
npm install
pulumi stack init lab-proxmox

# Proxmox API connection
pulumi config set proxmox:endpoint https://<proxmox-host>:8006
pulumi config set --secret proxmox:apiToken '<user>@<realm>!<token-name>=<uuid>'
pulumi config set proxmox:insecure true # self-signed API certificate

# Shared cloud image
pulumi config set proxmox:imageUrl \
  https://download.fedoraproject.org/pub/fedora/linux/releases/<release>/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-<version>-x86_64.qcow2
pulumi config set proxmox:imageNode <proxmox-host>
pulumi config set proxmox:imageStorage local

# VM disks and cloud-init login
pulumi config set proxmox:storage <storage>
pulumi config set --path 'proxmox:sshKeys[0]' "$(cat ~/.ssh/<key>.pub)"

# Guest setup: tailnet join
pulumi config set proxmox:headscaleUrl https://headscale.<domain>
pulumi config set --secret proxmox:headscaleAuthKey <reusable-preauth-key>

# K3s, existing cluster: join its server
pulumi config set proxmox:k3sServerIp <k3s-server-ip>
pulumi config set --secret proxmox:k3sAgentToken <k3s-agent-token>
# K3s, new cluster: generate a token, leave k3sServerIp unset (see below)
# openssl rand -hex 32 | tr -d '\n' | pulumi config set --secret proxmox:k3sAgentToken

# One or more VMs
pulumi config set --path 'proxmox:vms["<node>"].vmid' 101
pulumi config set --path 'proxmox:vms["<node>"].nodeName' <proxmox-host>

# Optional per-VM features and node settings:
pulumi config set --path 'proxmox:vms["<node>"].features[0]' k3s
# Longhorn requires k3s and dataDiskGb (scsi1, GiB):
pulumi config set --path 'proxmox:vms["<node>"].features[1]' longhorn
pulumi config set --path 'proxmox:vms["<node>"].dataDiskGb' 2048
pulumi config set --path 'proxmox:vms["<node>"].zone' <zone>
# pulumi config set --path 'proxmox:vms["<node>"].labels[0]' <key=value>
# pulumi config set --path 'proxmox:vms["<node>"].taints[0]' <key=value:NoSchedule>
# Other overrides: cores, memoryMb, diskSizeGb.
# Keep this VM in config but inactive:
# pulumi config set --path 'proxmox:vms["<node>"].enabled' false
# Static address instead of DHCP:
# pulumi config set --path 'proxmox:vms["<node>"].ipv4' 10.0.0.10/24
# pulumi config set --path 'proxmox:vms["<node>"].gateway' 10.0.0.1

pulumi preview --diff
pulumi up --yes # with explicit approval

# After cloud-init completes and the node joins K3s:
./scripts/provision-node.sh <node>
```

The VM is created stopped and started by the `cloudinit.Bootstrap` resource,
which uploads a temporary NoCloud seed ISO, waits for cloud-init through the
QEMU guest agent, and removes the ISO. `features` defaults to empty for a basic
node (base packages, tailnet join, firewall). `k3s` installs the agent and
`k3s-server` the server, with the zone, kubelet-safe labels and taints. `longhorn` additionally formats and mounts
`/mnt/data`, creates `/mnt/data/longhorn`, and loads the Longhorn kernel modules.
Cloud-init only runs on first boot; changing its inputs requires replacing the
VM (`pulumi up --replace <vm-urn>`).

`provision-node.sh` waits for the Kubernetes node to be `Ready`, applies role
labels (`node-role.kubernetes.io/longhorn=true` for the `longhorn` feature, plus
any `node-role.kubernetes.io/*` entries in `labels`), and for `longhorn` patches
the Longhorn Node CR to schedule `/mnt/data/longhorn` and disable the default
`/var/lib/longhorn` disk. Stale Longhorn disk UUIDs from a previous VM are reset
so the new data disk is picked up. It is idempotent and can be re-run.

### Creating a new cluster

Enable `k3s-server` on one VM and `k3s` on the others. The server is created first;
agents in the same stack find its address by VM name on the tailnet and join it.

```sh
openssl rand -hex 32 | tr -d '\n' | pulumi config set --secret proxmox:k3sAgentToken
pulumi config set --path 'proxmox:vms["<server>"].features[0]' k3s-server
pulumi config set --path 'proxmox:vms["<node>"].features[0]' k3s
pulumi up --yes # with explicit approval
```

Leave `proxmox:k3sServerIp` unset. The tailnet control plane must already be running
outside the new cluster. For Tailscale's own, set `proxmox:headscaleUrl` to
`https://controlplane.tailscale.com` and use an auth key from its admin console.

Save the kubeconfig before running `provision-node.sh`. This writes a separate file, so
an existing `~/.kube/config` is kept:

```sh
SERVER_IP=$(tailscale ip -4 <server>)
(umask 077; ssh root@$SERVER_IP cat /etc/rancher/k3s/k3s.yaml \
    | sed "s#https://.*:6443#https://$SERVER_IP:6443#" > ~/.kube/<cluster>.yaml)
export KUBECONFIG=~/.kube/<cluster>.yaml
./scripts/provision-node.sh <server> <node>
```

To deploy OrangeLab on it, set `k3s:serverIp` and `k3s:agentToken` in the core stack to
the same address and token.

> **Warning**: the cluster database is on the server VM's root disk. Replacing or
> destroying that VM deletes the cluster, and agents have to be recreated to join a new
> one.

To run two clusters on one Proxmox host, use a stack per cluster and give each its own
`proxmox:imageFileName`. Otherwise both stacks manage the same image file, and
destroying one deletes it for the other.

### Recreating a VM

Destroy the VM, remove its stale Kubernetes Node object, then create it again:

```sh
pulumi destroy --yes # with explicit approval
./scripts/remove-node.sh <node>
pulumi up --yes      # with explicit approval
./scripts/provision-node.sh <node>
```

If using Headscale, delete the old node entry before the new VM joins so it
gets the same hostname instead of a suffixed name.

### Removing a VM

```sh
pulumi destroy --yes # with explicit approval
./scripts/remove-node.sh <node>
```

## Configuration

Top-level defaults live in [`Pulumi.yaml`](./Pulumi.yaml).

| Key                        | Description                                                            |
| -------------------------- | ---------------------------------------------------------------------- |
| `proxmox:endpoint`         | Proxmox VE API endpoint, e.g. `https://<proxmox-host>:8006` (required) |
| `proxmox:apiToken`         | API token, secret (required)                                           |
| `proxmox:insecure`         | Skip TLS verification for the API certificate                          |
| `proxmox:imageUrl`         | Cloud image URL (required)                                             |
| `proxmox:imageNode`        | Main image download node; other nodes with VMs get a copy (required)   |
| `proxmox:imageStorage`     | Datastore for the imported image (required)                            |
| `proxmox:imageFileName`    | Image file name on the storage (default: name from the URL)            |
| `proxmox:cloudInitStorage` | Datastore with `iso` content for seed ISOs (default `local`)           |
| `proxmox:storage`          | Datastore for VM disks (required)                                      |
| `proxmox:sshKeys`          | YAML list of cloud-init SSH public keys (required)                     |
| `proxmox:headscaleUrl`     | Headscale control URL (required)                                       |
| `proxmox:headscaleAuthKey` | Reusable Headscale preauth key, secret (required)                      |
| `proxmox:k3sServerIp`      | Existing K3s server IP (required for `k3s` without a `k3s-server` VM)  |
| `proxmox:k3sAgentToken`    | K3s agent token, secret (required with `k3s` or `k3s-server`)          |
| `proxmox:clusterCidr`      | K3s cluster CIDR (default `10.42.0.0/16`)                              |
| `proxmox:serviceCidr`      | K3s service CIDR (default `10.43.0.0/16`)                              |
| `proxmox:backupSchedule`   | Default backup time as a Proxmox calendar event (default `02:00`)      |
| `proxmox:backupKeepDaily`  | Default daily backups to keep per VM (default `7`)                     |
| `proxmox:backupKeepWeekly` | Default weekly backups to keep per VM (default `4`)                    |
| `proxmox:vms`              | Map of VM name to VM config (required)                                 |
| `proxmox:ciUser`           | Cloud-init user (default `root`)                                       |
| `proxmox:cpuType`          | Emulated CPU type (default `x86-64-v2-AES`)                            |
| `proxmox:cores`            | vCPU cores per VM (default `2`)                                        |
| `proxmox:memoryMb`         | Memory per VM in MiB (default `8192`)                                  |
| `proxmox:diskSizeGb`       | Root disk size in GiB (default `32`)                                   |
| `proxmox:bridge`           | Network bridge (default `vmbr0`)                                       |
| `proxmox:ipv4`             | Default IPv4 config: `dhcp` or CIDR (default `dhcp`)                   |
| `proxmox:gateway`          | Default IPv4 gateway for static addresses                              |
| `proxmox:ipv6Forwarding`   | Enable IPv6 forwarding in the guest (default `false`)                  |
| `proxmox:zone`             | Default Kubernetes zone label                                          |
| `proxmox:labels`           | Default node labels, YAML list                                         |
| `proxmox:taints`           | Default node taints, YAML list                                         |

Per-VM entries in `proxmox:vms`: `vmid` and `nodeName` are required; `enabled`
(default `true`) controls whether the VM is created; set it to `false` to keep
a VM definition configured but inactive. `cores`, `memoryMb`, `diskSizeGb`,
`dataDiskGb`, `dataStorage`, `ipv4`, `gateway`, `cpuType`, `machine`, `hostPci`, `usb`, `gttSizeMb`, `ipv6Forwarding`,
`features`, `zone`, `labels` and `taints` override the top-level defaults.
`features` accepts `k3s` (agent), `k3s-server` (at most one VM) and `longhorn`;
`longhorn` requires `k3s` or `k3s-server`, and `dataDiskGb`; `gttSizeMb` requires `hostPci`.
`dataStorage` puts the data disk on another datastore than `proxmox:storage`, for example
to keep backups on a different physical drive than the data they protect.

### VM backups

Set `backup` on a VM to schedule Proxmox backups while it runs:

```yaml
<node>:
    backup:
        enabled: true
        location: <backup-storage>
        schedule: '02:00' # optional, default proxmox:backupSchedule
        pruneBackups: # optional
            keepDaily: 7 # default proxmox:backupKeepDaily
            keepWeekly: 4 # default proxmox:backupKeepWeekly
```

`location` is the Proxmox storage name. `schedule` is a Proxmox calendar event, such as
`02:00` or `sun 03:00`.

Only the root disk is backed up. The data disk is left out, because Longhorn replicates
and backs up its own data. Imported VMs don't support this; add their job in Proxmox.

Keep backups on another machine than the VM. To use a disk on `<backup-host>`, mount it,
export it over NFS to the other Proxmox hosts, and add it as shared storage:

```sh
# on <backup-host>
apt install nfs-kernel-server
mkdir -p /etc/exports.d
echo '/mnt/backup <proxmox-host-ip>(rw,sync,no_subtree_check,no_root_squash,mp)' \
    > /etc/exports.d/backup.exports
exportfs -ra
pvesm add nfs <backup-storage> --server <backup-host-ip> --export /mnt/backup \
    --content backup --options vers=4.2,soft
```

Backups contain the VM's secrets, so export only to Proxmox hosts. Restore from the
storage's **Backups** tab in Proxmox. Never run the original VM and its restored copy at
the same time.

### PCI passthrough

`hostPci` attaches host PCI devices through Proxmox PCI mappings. The guest detects
what was passed through and installs matching drivers:

```yaml
hostPci:
    - id: <vendor:device>
      path: <pci-address>
      iommuGroup: <group>
      subsystemId: <vendor:device>
      pcie: true
      rombar: true
gttSizeMb: <gtt-size-mb>
```

Use `machine: q35` with `pcie: true` and `cpuType: host` when the guest driver
needs host CPU flags. GPU passthrough usually needs `rombar: true` so the guest
driver can read the device ROM. The guest installs the running kernel's
`kernel-modules`, plus `amd-gpu-firmware` when it finds an AMD GPU. Passthrough is
exclusive: only one VM can own the device while it is running, and the Proxmox
host must have IOMMU enabled. Changing `hostPci` stops the VM; start it again
after the update.

Set `gttSizeMb` per VM to add the guest kernel argument
`amdgpu.gttsize=<MiB>` via `grubby`; this raises the AMD GPU GTT limit above the
default half of guest RAM. It takes effect on the guest's next boot.

### USB passthrough

For a single device with a fixed USB ID, use `usb`. Proxmox attaches it through a USB
mapping and the host keeps its other ports. `path` ties it to one port, for when two
devices share an ID:

```yaml
usb:
    - id: <vendor:device>
      path: <bus-port> # optional, e.g. 1-2.1
```

Otherwise pass through the whole USB controller with `hostPci`. Every device on it moves to the
VM, and devices that change USB ID at runtime (such as the Coral accelerator) keep
working. Find the controller of a device and check that its IOMMU group holds nothing
else:

```sh
lsusb -t # bus number of the device
readlink -f /sys/bus/usb/devices/usb<bus> # PCI address is the parent directory
lspci -nns <pci-address>
ls /sys/bus/pci/devices/<pci-address>/iommu_group/devices
```

```yaml
machine: q35
hostPci:
    - id: <vendor:device>
      path: <pci-address>
      iommuGroup: <group>
      subsystemId: <vendor:device>
      pcie: true
```

The host loses access to all ports on that controller, including a keyboard. A USB
Bluetooth adapter on it gets `bluez` and MediaTek firmware in the guest.

### Importing an existing VM

Set `imported: true` to manage a VM that was created by hand. `pulumi up` adopts it
without running guest setup:

```yaml
<node>:
    vmid: <vmid>
    nodeName: <proxmox-host>
    imported: true
    cores: <current-cores>
    memoryMb: <current-memory>
    cpuType: <current-cpu-type>
```

Match the current values first, and check that `pulumi preview --diff` shows an import
and no update: an update can restart the VM. Only CPU and memory are managed afterwards; change disks, network and
passthrough in Proxmox. The VM is protected, so Pulumi refuses to delete it. To stop
managing it, run `pulumi state unprotect <vm-urn>` and `pulumi state delete <vm-urn>`,
then remove it from `proxmox:vms`.

## Project structure

| Path                                                       | Purpose                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| [`index.ts`](./index.ts)                                   | Pulumi entrypoint; provider, image, VM and bootstrap loop |
| [`config.ts`](./config.ts)                                 | Typed stack config parsing and validation                 |
| [`components/vm.ts`](./components/vm.ts)                   | Proxmox VM component                                      |
| [`components/cloud-init.ts`](./components/cloud-init.ts)   | Cloud-init user-data and network config                   |
| [`components/guest/`](./components/guest/)                 | Guest setup and K3s boot-guard shell scripts              |
| [`scripts/provision-node.sh`](./scripts/provision-node.sh) | Post-join labels and Longhorn disk registration           |
| [`scripts/remove-node.sh`](./scripts/remove-node.sh)       | Delete stale Kubernetes Node after VM removal             |
| [`Pulumi.yaml`](./Pulumi.yaml)                             | Runtime, non-secret defaults, config reference            |
| `Pulumi.<stack>.yaml`                                      | Local stack configuration and secrets (ignored)           |

## Commands

- Typecheck: `npm test` (`tsc --noEmit`)
- Format: `npm run format` / `npm run format:check`
- Preview: `pulumi preview --diff` (read-only)
- Deploy: `pulumi up --yes` — only with explicit approval
- Finish node: `./scripts/provision-node.sh <node>` — after the node joins K3s
- Remove node: `./scripts/remove-node.sh <node>` — after destroying the VM
