import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NodeSettings, ProxmoxConfig, VmConfig } from '../config';

const GUEST_SETUP_SCRIPT = readFileSync(
    join(__dirname, 'guest', 'guest-setup.sh'),
    'utf8',
);
const NODE_IP_GUARD_SCRIPT = readFileSync(
    join(__dirname, 'guest', 'k3s-node-ip-guard.sh'),
    'utf8',
);

export interface CloudInitArgs {
    name: string;
    vm: VmConfig;
    config: ProxmoxConfig;
    settings: NodeSettings;
    headscaleAuthKey: string;
    k3sAgentToken: string;
}

interface WriteFile {
    path: string;
    permissions: string;
    owner: string;
    content: string;
}

export function buildNetworkConfig(vm: VmConfig, config: ProxmoxConfig): string {
    const ipv4 = vm.ipv4 ?? config.ipv4;
    const gateway = ipv4 === 'dhcp' ? undefined : (vm.gateway ?? config.gateway);
    const ethernet: Record<string, unknown> = {
        match: { name: 'en*' },
        dhcp4: ipv4 === 'dhcp',
    };
    if (ipv4 !== 'dhcp') {
        ethernet.addresses = [ipv4];
        if (gateway) ethernet.routes = [{ to: 'default', via: gateway }];
    }
    return `${JSON.stringify({ version: 2, ethernets: { eth0: ethernet } }, null, 2)}\n`;
}

export function buildCloudInit(args: CloudInitArgs): string {
    const config = {
        hostname: args.name,
        preserve_hostname: false,
        disable_root: false,
        ssh_pwauth: false,
        users: [
            {
                name: args.config.ciUser,
                shell: '/bin/bash',
                lock_passwd: true,
                ssh_authorized_keys: args.config.sshKeys,
            },
        ],
        write_files: buildWriteFiles(args, buildGuestEnv(args)),
        runcmd: ['/usr/local/sbin/provision-guest'],
    };
    return `#cloud-config\n${JSON.stringify(config, null, 2)}\n`;
}

function buildWriteFiles(args: CloudInitArgs, guestEnv: string): WriteFile[] {
    const files: WriteFile[] = [
        {
            path: '/etc/provision-guest.env',
            permissions: '0600',
            owner: 'root:root',
            content: guestEnv,
        },
        {
            path: '/etc/systemd/system/tailscaled.service.d/10-firewall-mode.conf',
            permissions: '0644',
            owner: 'root:root',
            content: '[Service]\nEnvironment="TS_DEBUG_FIREWALL_MODE=iptables"\n',
        },
        {
            path: '/usr/local/sbin/provision-guest',
            permissions: '0755',
            owner: 'root:root',
            content: GUEST_SETUP_SCRIPT,
        },
    ];
    if (usesK3s(args.settings)) {
        files.push({
            path: '/usr/local/sbin/k3s-node-ip-guard',
            permissions: '0755',
            owner: 'root:root',
            content: NODE_IP_GUARD_SCRIPT,
        });
        files.push({
            path: '/etc/sysctl.d/90-inotify.conf',
            permissions: '0644',
            owner: 'root:root',
            content: 'fs.inotify.max_user_instances = 1024\n',
        });
        files.push({
            path: '/etc/systemd/resolved.conf.d/90-no-stub.conf',
            permissions: '0644',
            owner: 'root:root',
            content: '[Resolve]\nDNSStubListener=no\n',
        });
    }
    if (args.settings.ipv6Forwarding) {
        files.push({
            path: '/etc/sysctl.d/90-ipv6-forwarding.conf',
            permissions: '0644',
            owner: 'root:root',
            content: 'net.ipv6.conf.all.forwarding = 1\n',
        });
    }
    if (args.settings.features.includes('longhorn')) {
        files.push({
            path: '/etc/modules-load.d/longhorn.conf',
            permissions: '0644',
            owner: 'root:root',
            content: 'dm_crypt\niscsi_tcp\n',
        });
    }
    return files;
}

function buildGuestEnv(args: CloudInitArgs): string {
    const k3s = usesK3s(args.settings) ? args.config.k3s : undefined;
    const values = [
        `NODE_NAME=${shellQuote(args.name)}`,
        `HEADSCALE_URL=${shellQuote(args.config.headscale.url)}`,
        `HEADSCALE_AUTH_KEY=${shellQuote(args.headscaleAuthKey)}`,
        `CLUSTER_CIDR=${shellQuote(args.config.clusterCidr)}`,
        `SERVICE_CIDR=${shellQuote(args.config.serviceCidr)}`,
        `FEATURE_K3S=${shellQuote(String(args.settings.features.includes('k3s')))}`,
        `FEATURE_K3S_SERVER=${shellQuote(String(args.settings.features.includes('k3s-server')))}`,
        `FEATURE_LONGHORN=${shellQuote(String(args.settings.features.includes('longhorn')))}`,
        `HOST_PCI=${shellQuote(String(args.settings.hostPci))}`,
        `GPU_GTT_SIZE_MB=${shellQuote(
            args.settings.gttSizeMb === undefined ? '' : String(args.settings.gttSizeMb),
        )}`,
        `K3S_SERVER_IP=${shellQuote(k3s?.serverIp ?? '')}`,
        `K3S_SERVER_NAME=${shellQuote(k3s?.serverName ?? '')}`,
        `K3S_AGENT_TOKEN=${shellQuote(k3s ? args.k3sAgentToken : '')}`,
        `KUBELET_LABELS=${shellArray(kubeletLabels(args))}`,
        `NODE_TAINTS=${shellArray(args.settings.taints)}`,
    ];
    return `${values.join('\n')}\n`;
}

function usesK3s(settings: NodeSettings): boolean {
    return settings.features.includes('k3s') || settings.features.includes('k3s-server');
}

function kubeletLabels(args: CloudInitArgs): string[] {
    const labels = new Set<string>();
    if (args.settings.zone) {
        labels.add(`topology.kubernetes.io/zone=${args.settings.zone}`);
    }
    for (const label of args.settings.labels) {
        if (!label.startsWith('node-role.kubernetes.io/')) labels.add(label);
    }
    return [...labels];
}

function shellArray(values: string[]): string {
    return `(${values.map(shellQuote).join(' ')})`;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
