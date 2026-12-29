# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project Overview

This is an external OrangeLab repo, separate from the `orangelab` monorepo. It
provisions Proxmox VE virtual machines with Pulumi (`@muhlba91/pulumi-proxmoxve`,
bridged from the `bpg/proxmox` Terraform provider). It is not part of the
`orangelab` npm workspace and does not depend on `@orangelab/pulumi`.

Creates VMs and bootstraps the guest with cloud-init (tailnet join, firewall,
optional K3s server or agent and Longhorn disk). After the node joins K3s,
`scripts/provision-node.sh` applies Kubernetes role labels and registers the
Longhorn disk. The manual node guide in the `orangelab` repo remains for
non-Pulumi nodes.

## Commands

- Typecheck: `npm test` (`tsc --noEmit`). Skip for Markdown or comment-only
  changes.
- Markdown: `npx prettier --write <files>` and `npx prettier --check <files>`.
- Preview: `pulumi preview --diff` (read-only).
- Deploy: `pulumi up --yes` — only with explicit user approval.
- Finish node: `./scripts/provision-node.sh <node>` — after the node joins K3s.
- Remove stale Kubernetes node after VM destroy: `./scripts/remove-node.sh <node>`.
- Destroy: `pulumi destroy --yes` — only with explicit user approval.
- Never kill a running Pulumi update. If an update was interrupted externally,
  clear it with `pulumi cancel --yes`, then rerun.

## Secrets and Stack Files

- Never read or modify `Pulumi.<stack>.yaml`; it is gitignored and contains the
  API token. Use `pulumi config` / `pulumi config set`.
- `Pulumi.yaml` holds non-secret defaults and may be edited. Stack files
  override those defaults and stay local.
- `pulumi config` and `pulumi stack output` redact secrets unless
  `--show-secrets` is passed. Never pass `--show-secrets`.
- `pulumi config get <key>` always prints the plaintext value, including for
  secrets. Never run it on a secret key; give that command to the user.
- Do not put real hostnames, IPs, machine names, account names, domains, or
  other environment-identifying values in committed docs, comments, examples, or
  commit messages. Use `example.com`, `<node>`, `<proxmox-host>`, and similar
  placeholders.

## Architecture

- `index.ts` reads config, creates one explicit `proxmox.Provider`, downloads
  the cloud image to every node that creates VMs (`proxmox.download.File`, content type `import`),
  creates a `ProxmoxVm` component per `proxmox:vms` entry, and bootstraps each
  VM with `proxmox.cloudinit.Bootstrap`. Construct the disk `importFrom` value as
  `<datastore>:import/<fileName>` from that resource (its `id` is node-prefixed
  and not accepted by `importFrom`).
- `config.ts` owns stack config parsing and validation; config defaults live in
  `Pulumi.yaml` only. Use `config.require*` for keys with defaults and `get*`
  only for genuinely optional settings. Node settings (features, zone, labels,
  taints) live in `proxmox:vms`; `provision-node.sh` reads the `vms` stack
  output instead of reading Pulumi config directly.
- `components/vm.ts` creates one `proxmox.VmLegacy`. Use `VmLegacy`, not the
  experimental `Vm` resource (marked "DO NOT USE" by the provider). The VM is
  created stopped (`started: false`); `started` is in `ignoreChanges` because
  `cloudinit.Bootstrap` starts it.
- The VM root disk imports the shared image; `dataDiskGb` adds `scsi1` for
  Longhorn storage nodes. Set `cdrom` to `{ interface: 'ide0', fileId: 'none' }`
  and pass `interface: 'ide0'` to `Bootstrap`: it requires a stopped VM with no
  Proxmox cloud-init drive and an empty CD-ROM slot for the temporary seed ISO.
  Leaving the interface unset makes the provider use `ide3`, which QEMU refuses
  to start on PVE 9 (`host_cdrom` requires a filename).
- `components/backup.ts` creates one Proxmox backup job per VM with `backup.enabled`. The data
  disk gets `backup: false` only then; changing that flag does not restart the VM.
- Ignore disk `speed` diffs per concrete disk index (`disks[0].speed`, ...).
  The provider defaults speed to zero while Proxmox returns `null` when no
  limits are set; wildcard ignore paths do not match in the bridge
  (`muhlba91/pulumi-proxmoxve#514`, `#664`). Other disk fields stay managed.
- The QEMU agent is enabled on the VM; `waitForIp.disabled` is set on `VmLegacy`
  so it does not wait before bootstrap, while `cloudinit.Bootstrap` waits for
  cloud-init through the guest agent. `components/cloud-init.ts` builds the
  cloud-config and env file; the guest shell scripts live in
  `components/guest/`; root `scripts/provision-node.sh` handles the post-join
  Kubernetes API step (role labels and Longhorn disk registration) from the
  management host.
- Keep each VM's Proxmox name equal to its map key (`<node>`); that is the
  Kubernetes node name and Headscale hostname used by the OrangeLab docs.
  Per-VM `enabled` defaults to true; `enabled: false` keeps the definition in
  config while skipping VM creation and excluding it from the `vms` output.
- `proxmox:vms` is a YAML map set with
  `pulumi config set --path 'proxmox:vms["<node>"].<field>' ...`.
- `k3s-server` runs on at most one enabled VM per stack. Its `Bootstrap` waits for the
  API, and agent `Bootstrap`s depend on it, then resolve its address with
  `tailscale ip -4 <server>`. `proxmox:k3sServerIp` is only for a server outside the
  stack. Server flags in `guest-setup.sh` mirror `scripts/k3s-server.sh` in `orangelab`;
  change both together.
- `imported` VMs are adopted with the `import` resource option, protected, and skip
  `Bootstrap`. Everything except CPU and memory is in `ignoreChanges`, because a
  leftover diff makes the import restart or replace the VM.
- `usb` entries create `proxmox.hardware.mapping.Usb` resources per VM. API tokens
  cannot attach raw host USB devices, only mappings.
- `hostPci` entries create `proxmox.hardware.mapping.Pci` resources per VM
  device and attach them as `hostpciN`; `id` is not used on `VmLegacy` because
  the provider requires root username/password for direct IDs. `pcie: true`
  needs `machine: q35`. With `hostPci` set, the guest installs the running
  kernel's `kernel-modules` and detects what was passed through: AMD GPU firmware and
  driver for an AMD display device, `bluez` for a USB Bluetooth adapter. Per-VM `gttSizeMb` adds
  `amdgpu.gttsize=<MiB>` through `grubby`; it requires `hostPci` and applies on
  the next guest boot.
