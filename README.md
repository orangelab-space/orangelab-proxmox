# OrangeLab Proxmox

Provisions Proxmox VE virtual machines with Pulumi. Each VM is created from a
shared Fedora Cloud Base qcow2 image with cloud-init, a QEMU agent, a
`virtio-scsi-single` disk controller, and an optional second disk for Longhorn
storage nodes.

This repo owns VM creation only. Guest setup (packages, Headscale/Tailscale
join, firewall, K3s agent, Longhorn disk mount) is done afterwards with the
node guide in the OrangeLab repo:
<https://github.com/orangelab-space/orangelab/blob/main/docs/proxmox-node.md>.

## Prerequisites

- Proxmox VE 8.4+ or 9 with root access to the host.
- Outbound access from the Proxmox host to the cloud image URL.
- API token for the Proxmox API (`<user>@<realm>!<token-name>=<uuid>`) with
  permissions to manage VMs and datastores. The token is stored as a Pulumi
  secret and never committed.
- Storage for VM disks and cloud-init drives with `images` content.
- Storage for the downloaded image with the `Import` content type enabled
  (Datacenter → Storage → Edit → Content → Import).
- A public SSH key for the `root` cloud-init account.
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

- VM disks and cloud-init drives need an `images` datastore available on the
  VM's `nodeName`. A local LVM-thin pool can be created with `pvcreate`,
  `vgcreate`, and
  `lvcreate --type thin-pool --name data --poolmetadatasize 16G --size <pool-size> data`.
- In a cluster, add the node to the existing lvmthin storage's node list so
  one storage ID works on every node:
  `pvesm set data --nodes <existing-node>,<new-node>`.
- Image downloads use a directory storage (for example `local`) with `import`
  content: `pvesm set local --content rootdir,vztmpl,snippets,iso,images,backup,import`.
  Point `proxmox:imageStorage` at that storage; the cloud image is downloaded
  there once per stack.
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

# One or more VMs
pulumi config set --path 'proxmox:vms["<node>"].vmid' 101
pulumi config set --path 'proxmox:vms["<node>"].nodeName' <proxmox-host>

# Optional per-VM overrides:
# Longhorn storage node data disk (scsi1, GiB):
# pulumi config set --path 'proxmox:vms["<node>"].dataDiskGb' 2048
# pulumi config set --path 'proxmox:vms["<node>"].cores' 4
# pulumi config set --path 'proxmox:vms["<node>"].memoryMb' 16384
# pulumi config set --path 'proxmox:vms["<node>"].diskSizeGb' 64
# Static address instead of DHCP:
# pulumi config set --path 'proxmox:vms["<node>"].ipv4' 10.0.0.10/24
# pulumi config set --path 'proxmox:vms["<node>"].gateway' 10.0.0.1

pulumi preview --diff
pulumi up --yes # with explicit approval
```

The VM starts when created. The QEMU agent is enabled on the VM, but the
provider does not wait for its IP at apply time so older cloud images without
`qemu-guest-agent` still apply; install it during guest setup (step 5 of the
node guide) if missing. Stack exports contain the VM IDs and node names.
`dataDiskGb` creates an unformatted `scsi1` disk; format and mount it in the
guest as described in the node guide's Longhorn data disk section.

## Configuration

Top-level defaults live in [`Pulumi.yaml`](./Pulumi.yaml).

| Key                    | Description                                                            |
| ---------------------- | ---------------------------------------------------------------------- |
| `proxmox:endpoint`     | Proxmox VE API endpoint, e.g. `https://<proxmox-host>:8006` (required) |
| `proxmox:apiToken`     | API token, secret (required)                                           |
| `proxmox:insecure`     | Skip TLS verification for the API certificate                          |
| `proxmox:imageUrl`     | Cloud image URL (required)                                             |
| `proxmox:imageNode`    | Proxmox node that downloads the image (required)                       |
| `proxmox:imageStorage` | Datastore for the imported image (required)                            |
| `proxmox:storage`      | Datastore for VM disks and cloud-init drives (required)                |
| `proxmox:sshKeys`      | YAML list of cloud-init SSH public keys (required)                     |
| `proxmox:vms`          | Map of VM name to VM config (required)                                 |
| `proxmox:ciUser`       | Cloud-init user (default `root`)                                       |
| `proxmox:cpuType`      | Emulated CPU type (default `x86-64-v2-AES`)                            |
| `proxmox:cores`        | vCPU cores per VM (default `2`)                                        |
| `proxmox:memoryMb`     | Memory per VM in MiB (default `8192`)                                  |
| `proxmox:diskSizeGb`   | Root disk size in GiB (default `32`)                                   |
| `proxmox:bridge`       | Network bridge (default `vmbr0`)                                       |
| `proxmox:ipv4`         | Default IPv4 config: `dhcp` or CIDR (default `dhcp`)                   |
| `proxmox:gateway`      | Default IPv4 gateway for static addresses                              |

Per-VM entries in `proxmox:vms`: `vmid` and `nodeName` are required; `cores`,
`memoryMb`, `diskSizeGb`, `dataDiskGb`, `ipv4` and `gateway` override the
top-level defaults.

## Project structure

| Path                                     | Purpose                                         |
| ---------------------------------------- | ----------------------------------------------- |
| [`index.ts`](./index.ts)                 | Pulumi entrypoint; provider, image, VM loop     |
| [`config.ts`](./config.ts)               | Typed stack config parsing and validation       |
| [`components/vm.ts`](./components/vm.ts) | Proxmox VM component                            |
| [`Pulumi.yaml`](./Pulumi.yaml)           | Runtime, non-secret defaults, config reference  |
| `Pulumi.<stack>.yaml`                    | Local stack configuration and secrets (ignored) |

## Commands

- Typecheck: `npm test` (`tsc --noEmit`)
- Format: `npm run format` / `npm run format:check`
- Preview: `pulumi preview --diff` (read-only)
- Deploy: `pulumi up --yes` — only with explicit approval
