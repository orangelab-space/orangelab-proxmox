# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project Overview

This is an external OrangeLab repo, separate from the `orangelab` monorepo. It
provisions Proxmox VE virtual machines with Pulumi (`@muhlba91/pulumi-proxmoxve`,
bridged from the `bpg/proxmox` Terraform provider). It is not part of the
`orangelab` npm workspace and does not depend on `@orangelab/pulumi`.

VM creation only: guest setup, mesh join, firewall and K3s agent remain in the
OrangeLab node guide (`docs/proxmox-node.md` in the `orangelab` repo).

## Commands

- Typecheck: `npm test` (`tsc --noEmit`). Skip for Markdown or comment-only
  changes.
- Markdown: `npx prettier --write <files>` and `npx prettier --check <files>`.
- Preview: `pulumi preview --diff` (read-only).
- Deploy: `pulumi up --yes` — only with explicit user approval.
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
  the shared cloud image once (`proxmox.download.File`, content type `import`),
  and creates a `ProxmoxVm` component per `proxmox:vms` entry. Construct the
  disk `importFrom` value as `<datastore>:import/<fileName>` from that resource
  (its `id` is node-prefixed and not accepted by `importFrom`).
- `config.ts` owns stack config parsing and validation; config defaults live in
  `Pulumi.yaml` only. Use `config.require*` for keys with defaults and `get*`
  only for genuinely optional settings.
- `components/vm.ts` creates one `proxmox.VmLegacy`. Use `VmLegacy`, not the
  experimental `Vm` resource (marked "DO NOT USE" by the provider).
- The VM root disk imports the shared image; `dataDiskGb` adds `scsi1` for
  Longhorn storage nodes. Set `cdrom.fileId` to `none`: leaving it unset makes
  the provider add an empty `ide3` CD-ROM drive that QEMU refuses to start on
  PVE 9 (`host_cdrom` requires a filename).
- Ignore disk `speed` diffs per concrete disk index (`disks[0].speed`, ...).
  The provider defaults speed to zero while Proxmox returns `null` when no
  limits are set; wildcard ignore paths do not match in the bridge
  (`muhlba91/pulumi-proxmoxve#514`, `#664`). Other disk fields stay managed.
- The QEMU agent is enabled on the VM but `waitForIp.disabled` is set so apply
  does not depend on `qemu-guest-agent` (Fedora 45 includes it, older cloud
  images may not); guest setup installs it if missing. Do not remove that
  without adding guest-agent installation to cloud-init.
- Keep each VM's Proxmox name equal to its map key (`<node>`); that is the
  Kubernetes node name and Headscale hostname used by the OrangeLab docs.
- `proxmox:vms` is a YAML map set with
  `pulumi config set --path 'proxmox:vms["<node>"].<field>' ...`.
