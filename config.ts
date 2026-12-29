import * as pulumi from '@pulumi/pulumi';
import assert from 'assert';

const config = new pulumi.Config('proxmox');

export type VmFeature = 'k3s' | 'k3s-server' | 'longhorn';

const VM_FEATURES: readonly VmFeature[] = ['k3s', 'k3s-server', 'longhorn'];

export interface HostPciConfig {
    id: string;
    path: string;
    iommuGroup?: number;
    subsystemId?: string;
    pcie?: boolean;
    rombar?: boolean;
}

export interface UsbConfig {
    id: string;
    path?: string;
}

export interface VmBackupConfig {
    enabled: boolean;
    /** Proxmox storage the backups are written to. */
    location: string;
    /** Proxmox calendar event, `proxmox:backupSchedule` by default. */
    schedule?: string;
    /** Retention, `proxmox:backupKeepDaily` and `proxmox:backupKeepWeekly` by default. */
    pruneBackups?: { keepDaily?: number; keepWeekly?: number };
}

export interface VmConfig {
    vmid: number;
    nodeName: string;
    enabled?: boolean;
    /** Adopt an existing VM: only CPU and memory are managed, and it is protected. */
    imported?: boolean;
    cores?: number;
    memoryMb?: number;
    diskSizeGb?: number;
    dataDiskGb?: number;
    dataStorage?: string;
    ipv4?: string;
    gateway?: string;
    cpuType?: string;
    machine?: string;
    hostPci?: HostPciConfig[];
    usb?: UsbConfig[];
    gttSizeMb?: number;
    ipv6Forwarding?: boolean;
    features?: VmFeature[];
    zone?: string;
    labels?: string[];
    taints?: string[];
    /** Scheduled Proxmox backups of the root disk. */
    backup?: VmBackupConfig;
}

export interface NodeSettings {
    features: VmFeature[];
    hostPci: boolean;
    gttSizeMb?: number;
    ipv6Forwarding: boolean;
    zone?: string;
    labels: string[];
    taints: string[];
}

export interface HeadscaleConfig {
    url: string;
    authKey: pulumi.Output<string>;
}

export interface K3sConfig {
    /** Server outside this stack. Exclusive with `serverName`. */
    serverIp?: string;
    /** VM in this stack with the `k3s-server` feature. */
    serverName?: string;
    agentToken: pulumi.Output<string>;
}

export interface ProxmoxConfig {
    endpoint: string;
    apiToken: pulumi.Output<string>;
    insecure: boolean;
    imageUrl: string;
    imageNode: string;
    imageStorage: string;
    imageFileName?: string;
    cloudInitStorage: string;
    storage: string;
    sshKeys: string[];
    ciUser: string;
    cpuType: string;
    cores: number;
    memoryMb: number;
    diskSizeGb: number;
    bridge: string;
    ipv4: string;
    gateway?: string;
    ipv6Forwarding: boolean;
    clusterCidr: string;
    serviceCidr: string;
    headscale: HeadscaleConfig;
    k3s?: K3sConfig;
    zone?: string;
    labels: string[];
    taints: string[];
    backupSchedule: string;
    backupKeepDaily: number;
    backupKeepWeekly: number;
    vms: Record<string, VmConfig>;
}

export function readConfig(): ProxmoxConfig {
    const vms = parseVms(config.requireObject<unknown>('vms'));
    return {
        ...readApiAndImageConfig(),
        ...readVmDefaults(),
        ...readClusterConfig(vms),
        ...readNodeDefaults(),
        ...readBackupDefaults(),
        vms,
    };
}

export function resolveNodeSettings(vm: VmConfig, config: ProxmoxConfig): NodeSettings {
    return {
        features: vm.features ?? [],
        // Passed-through USB devices need the same guest drivers as PCI ones.
        hostPci: (vm.hostPci?.length ?? 0) + (vm.usb?.length ?? 0) > 0,
        gttSizeMb: vm.gttSizeMb,
        ipv6Forwarding: vm.ipv6Forwarding ?? config.ipv6Forwarding,
        zone: vm.zone ?? config.zone,
        labels: vm.labels ?? config.labels,
        taints: vm.taints ?? config.taints,
    };
}

function readApiAndImageConfig() {
    return {
        endpoint: config.require('endpoint'),
        apiToken: config.requireSecret('apiToken'),
        insecure: config.requireBoolean('insecure'),
        imageUrl: config.require('imageUrl'),
        imageNode: config.require('imageNode'),
        imageStorage: config.require('imageStorage'),
        imageFileName: config.get('imageFileName'),
        cloudInitStorage: config.require('cloudInitStorage'),
    };
}

function readVmDefaults() {
    return {
        storage: config.require('storage'),
        sshKeys: config.requireObject<string[]>('sshKeys'),
        ciUser: config.require('ciUser'),
        cpuType: config.require('cpuType'),
        cores: config.requireNumber('cores'),
        memoryMb: config.requireNumber('memoryMb'),
        diskSizeGb: config.requireNumber('diskSizeGb'),
        bridge: config.require('bridge'),
        ipv4: config.require('ipv4'),
        gateway: config.get('gateway'),
        ipv6Forwarding: config.requireBoolean('ipv6Forwarding'),
    };
}

function readClusterConfig(vms: Record<string, VmConfig>) {
    return {
        clusterCidr: config.require('clusterCidr'),
        serviceCidr: config.require('serviceCidr'),
        headscale: {
            url: config.require('headscaleUrl'),
            authKey: config.requireSecret('headscaleAuthKey'),
        },
        k3s: readK3sConfig(vms),
    };
}

function readK3sConfig(vms: Record<string, VmConfig>): K3sConfig | undefined {
    const enabled = Object.entries(vms).filter(([, vm]) => vm.enabled !== false);
    const servers = enabled.filter(([, vm]) => vm.features?.includes('k3s-server'));
    const hasAgents = enabled.some(([, vm]) => vm.features?.includes('k3s'));
    if (servers.length === 0 && !hasAgents) return undefined;
    assert(servers.length <= 1, "Only one enabled VM can have the 'k3s-server' feature.");
    const agentToken = config.requireSecret('k3sAgentToken');
    if (servers.length === 0) {
        return { serverIp: config.require('k3sServerIp'), agentToken };
    }
    assert(
        config.get('k3sServerIp') === undefined,
        "Remove 'proxmox:k3sServerIp': agents join the 'k3s-server' VM in this stack.",
    );
    return { serverName: servers[0][0], agentToken };
}

function readNodeDefaults() {
    return {
        zone: config.get('zone'),
        labels:
            parseOptionalStringList(
                config.getObject<unknown>('labels'),
                'proxmox:labels',
            ) ?? [],
        taints:
            parseOptionalStringList(
                config.getObject<unknown>('taints'),
                'proxmox:taints',
            ) ?? [],
    };
}

function readBackupDefaults() {
    return {
        backupSchedule: config.require('backupSchedule'),
        backupKeepDaily: config.requireNumber('backupKeepDaily'),
        backupKeepWeekly: config.requireNumber('backupKeepWeekly'),
    };
}

function parseVms(raw: unknown): Record<string, VmConfig> {
    assert(
        raw !== null && typeof raw === 'object' && !Array.isArray(raw),
        "'proxmox:vms' must be a map of VM name to configuration.",
    );
    const vms: Record<string, VmConfig> = {};
    for (const [name, value] of Object.entries(raw)) {
        vms[name] = parseVm(name, value);
    }
    return vms;
}

function parseVm(name: string, value: unknown): VmConfig {
    const path = `proxmox:vms["${name}"]`;
    assert(
        value !== null && typeof value === 'object' && !Array.isArray(value),
        `${path} must be an object.`,
    );
    const vm = value as Partial<VmConfig>;
    validateVmNumbers(vm, path);
    validateVmStrings(vm, path);
    validateVmBooleans(vm, path);
    validateGttSize(vm, path);
    validateImported(vm, path);
    const features = parseFeatures(vm.features, path);
    validateFeatureRequirements(vm, features, path);
    return {
        ...vm,
        features: vm.features === undefined ? undefined : features,
        hostPci: parseHostPci(vm.hostPci, `${path}.hostPci`),
        usb: parseUsb(vm.usb, `${path}.usb`),
        backup: parseBackup(vm.backup, `${path}.backup`),
        labels: parseOptionalStringList(vm.labels, `${path}.labels`),
        taints: parseOptionalStringList(vm.taints, `${path}.taints`),
    } as VmConfig;
}

function validateVmNumbers(vm: Partial<VmConfig>, path: string): void {
    assert(
        typeof vm.vmid === 'number' && Number.isInteger(vm.vmid) && vm.vmid > 0,
        `${path}.vmid must be a positive integer.`,
    );
    for (const key of [
        'cores',
        'memoryMb',
        'diskSizeGb',
        'dataDiskGb',
        'gttSizeMb',
    ] as const) {
        const field = vm[key];
        assert(
            field === undefined ||
                (typeof field === 'number' && Number.isInteger(field) && field > 0),
            `${path}.${key} must be a positive integer.`,
        );
    }
}

function validateVmBooleans(vm: Partial<VmConfig>, path: string): void {
    for (const key of ['enabled', 'imported', 'ipv6Forwarding'] as const) {
        assert(
            vm[key] === undefined || typeof vm[key] === 'boolean',
            `${path}.${key} must be a boolean.`,
        );
    }
}

function validateGttSize(vm: Partial<VmConfig>, path: string): void {
    if (vm.gttSizeMb === undefined) return;
    assert(
        (vm.hostPci?.length ?? 0) > 0,
        `${path}.gttSizeMb requires hostPci (AMD GPU passthrough).`,
    );
}

function validateImported(vm: Partial<VmConfig>, path: string): void {
    if (!vm.imported) return;
    for (const key of ['hostPci', 'usb', 'machine', 'gttSizeMb', 'backup'] as const) {
        assert(
            vm[key] === undefined,
            `${path}.${key} is not managed on an imported VM; set it in Proxmox.`,
        );
    }
}

function parseBackup(raw: unknown, path: string): VmBackupConfig | undefined {
    if (raw === undefined) return undefined;
    assert(
        raw !== null && typeof raw === 'object' && !Array.isArray(raw),
        `${path} must be an object.`,
    );
    const backup = raw as Partial<VmBackupConfig>;
    assert(typeof backup.enabled === 'boolean', `${path}.enabled must be a boolean.`);
    assert(
        typeof backup.location === 'string' && backup.location.length > 0,
        `${path}.location must be a Proxmox storage name.`,
    );
    assert(
        backup.schedule === undefined ||
            (typeof backup.schedule === 'string' && backup.schedule.length > 0),
        `${path}.schedule must be a non-empty string.`,
    );
    validatePruneBackups(backup.pruneBackups, `${path}.pruneBackups`);
    return backup as VmBackupConfig;
}

function validatePruneBackups(raw: unknown, path: string): void {
    if (raw === undefined) return;
    assert(
        raw !== null && typeof raw === 'object' && !Array.isArray(raw),
        `${path} must be an object.`,
    );
    for (const [key, value] of Object.entries(raw)) {
        assert(
            key === 'keepDaily' || key === 'keepWeekly',
            `${path} contains unknown key '${key}'.`,
        );
        assert(
            typeof value === 'number' && Number.isInteger(value) && value > 0,
            `${path}.${key} must be a positive integer.`,
        );
    }
}

function validateVmStrings(vm: Partial<VmConfig>, path: string): void {
    assert(
        typeof vm.nodeName === 'string' && vm.nodeName.length > 0,
        `${path}.nodeName is required.`,
    );
    for (const key of [
        'dataStorage',
        'ipv4',
        'gateway',
        'zone',
        'cpuType',
        'machine',
    ] as const) {
        const field = vm[key];
        assert(
            field === undefined || (typeof field === 'string' && field.length > 0),
            `${path}.${key} must be a non-empty string.`,
        );
    }
}

function parseHostPci(raw: unknown, path: string): HostPciConfig[] | undefined {
    if (raw === undefined) return undefined;
    assert(Array.isArray(raw), `${path} must be a list.`);
    return raw.map((item, index) => {
        const entryPath = `${path}[${index}]`;
        assert(
            item !== null && typeof item === 'object' && !Array.isArray(item),
            `${entryPath} must be an object.`,
        );
        const pci = item as Partial<HostPciConfig>;
        assert(
            typeof pci.id === 'string' && /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}$/.test(pci.id),
            `${entryPath}.id must be a vendor:device ID like 1002:150e.`,
        );
        assert(
            typeof pci.path === 'string' &&
                /^[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]$/.test(pci.path),
            `${entryPath}.path must be a PCI address like 0000:c7:00.0.`,
        );
        assert(
            pci.iommuGroup === undefined ||
                (typeof pci.iommuGroup === 'number' &&
                    Number.isInteger(pci.iommuGroup) &&
                    pci.iommuGroup >= 0),
            `${entryPath}.iommuGroup must be a non-negative integer.`,
        );
        assert(
            pci.subsystemId === undefined ||
                (typeof pci.subsystemId === 'string' && pci.subsystemId.length > 0),
            `${entryPath}.subsystemId must be a non-empty string.`,
        );
        assert(
            pci.pcie === undefined || typeof pci.pcie === 'boolean',
            `${entryPath}.pcie must be a boolean.`,
        );
        assert(
            pci.rombar === undefined || typeof pci.rombar === 'boolean',
            `${entryPath}.rombar must be a boolean.`,
        );
        return pci as HostPciConfig;
    });
}

function parseUsb(raw: unknown, path: string): UsbConfig[] | undefined {
    if (raw === undefined) return undefined;
    assert(Array.isArray(raw), `${path} must be a list.`);
    return raw.map((item, index) => {
        const entryPath = `${path}[${index}]`;
        assert(
            item !== null && typeof item === 'object' && !Array.isArray(item),
            `${entryPath} must be an object.`,
        );
        const usb = item as Partial<UsbConfig>;
        assert(
            typeof usb.id === 'string' && /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}$/.test(usb.id),
            `${entryPath}.id must be a vendor:device ID like 0e8d:7925.`,
        );
        assert(
            usb.path === undefined ||
                (typeof usb.path === 'string' && /^\d+-\d+(\.\d+)*$/.test(usb.path)),
            `${entryPath}.path must be a USB port like 1-2.1.`,
        );
        return usb as UsbConfig;
    });
}

function validateFeatureRequirements(
    vm: Partial<VmConfig>,
    features: VmFeature[],
    path: string,
): void {
    assert(
        !(features.includes('k3s') && features.includes('k3s-server')),
        `${path}.features: use either 'k3s' (agent) or 'k3s-server', not both.`,
    );
    if (!features.includes('longhorn')) return;
    assert(
        features.includes('k3s') || features.includes('k3s-server'),
        `${path}.features: 'longhorn' requires 'k3s' or 'k3s-server'.`,
    );
    assert(
        vm.dataDiskGb !== undefined,
        `${path}.dataDiskGb is required when 'longhorn' is enabled.`,
    );
}

function parseFeatures(raw: unknown, path: string): VmFeature[] {
    if (raw === undefined) return [];
    assert(Array.isArray(raw), `${path}.features must be a list.`);
    const seen = new Set<string>();
    return raw.map(feature => {
        assert(
            typeof feature === 'string' && VM_FEATURES.includes(feature as VmFeature),
            `${path}.features contains unknown feature '${String(feature)}'.`,
        );
        assert(!seen.has(feature), `${path}.features contains duplicate '${feature}'.`);
        seen.add(feature);
        return feature as VmFeature;
    });
}

function parseOptionalStringList(raw: unknown, path: string): string[] | undefined {
    if (raw === undefined) return undefined;
    return parseStringList(raw, path);
}

function parseStringList(raw: unknown, path: string): string[] {
    assert(Array.isArray(raw), `${path} must be a list.`);
    return raw.map((item, index) => {
        assert(
            typeof item === 'string' && item.length > 0,
            `${path}[${index}] must be a non-empty string.`,
        );
        return item;
    });
}
