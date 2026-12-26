import * as pulumi from '@pulumi/pulumi';
import assert from 'assert';

const config = new pulumi.Config('proxmox');

export type VmFeature = 'k3s' | 'longhorn';

const VM_FEATURES: readonly VmFeature[] = ['k3s', 'longhorn'];

export interface VmConfig {
    vmid: number;
    nodeName: string;
    cores?: number;
    memoryMb?: number;
    diskSizeGb?: number;
    dataDiskGb?: number;
    ipv4?: string;
    gateway?: string;
    features?: VmFeature[];
    zone?: string;
    labels?: string[];
    taints?: string[];
}

export interface NodeSettings {
    features: VmFeature[];
    zone?: string;
    labels: string[];
    taints: string[];
}

export interface HeadscaleConfig {
    url: string;
    authKey: pulumi.Output<string>;
}

export interface K3sConfig {
    serverIp: string;
    agentToken: pulumi.Output<string>;
}

export interface ProxmoxConfig {
    endpoint: string;
    apiToken: pulumi.Output<string>;
    insecure: boolean;
    imageUrl: string;
    imageNode: string;
    imageStorage: string;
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
    clusterCidr: string;
    serviceCidr: string;
    headscale: HeadscaleConfig;
    k3s?: K3sConfig;
    zone?: string;
    labels: string[];
    taints: string[];
    vms: Record<string, VmConfig>;
}

export function readConfig(): ProxmoxConfig {
    const vms = parseVms(config.requireObject<unknown>('vms'));
    return {
        ...readApiAndImageConfig(),
        ...readVmDefaults(),
        ...readClusterConfig(vms),
        ...readNodeDefaults(),
        vms,
    };
}

export function resolveNodeSettings(vm: VmConfig, config: ProxmoxConfig): NodeSettings {
    return {
        features: vm.features ?? [],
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
    };
}

function readClusterConfig(vms: Record<string, VmConfig>) {
    const usesK3s = Object.values(vms).some(vm => vm.features?.includes('k3s'));
    return {
        clusterCidr: config.require('clusterCidr'),
        serviceCidr: config.require('serviceCidr'),
        headscale: {
            url: config.require('headscaleUrl'),
            authKey: config.requireSecret('headscaleAuthKey'),
        },
        k3s: usesK3s
            ? {
                  serverIp: config.require('k3sServerIp'),
                  agentToken: config.requireSecret('k3sAgentToken'),
              }
            : undefined,
    };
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
    const features = parseFeatures(vm.features, path);
    validateFeatureRequirements(vm, features, path);
    return {
        ...vm,
        features: vm.features === undefined ? undefined : features,
        labels: parseOptionalStringList(vm.labels, `${path}.labels`),
        taints: parseOptionalStringList(vm.taints, `${path}.taints`),
    } as VmConfig;
}

function validateVmNumbers(vm: Partial<VmConfig>, path: string): void {
    assert(
        typeof vm.vmid === 'number' && Number.isInteger(vm.vmid) && vm.vmid > 0,
        `${path}.vmid must be a positive integer.`,
    );
    for (const key of ['cores', 'memoryMb', 'diskSizeGb', 'dataDiskGb'] as const) {
        const field = vm[key];
        assert(
            field === undefined ||
                (typeof field === 'number' && Number.isInteger(field) && field > 0),
            `${path}.${key} must be a positive integer.`,
        );
    }
}

function validateVmStrings(vm: Partial<VmConfig>, path: string): void {
    assert(
        typeof vm.nodeName === 'string' && vm.nodeName.length > 0,
        `${path}.nodeName is required.`,
    );
    for (const key of ['ipv4', 'gateway', 'zone'] as const) {
        const field = vm[key];
        assert(
            field === undefined || (typeof field === 'string' && field.length > 0),
            `${path}.${key} must be a non-empty string.`,
        );
    }
}

function validateFeatureRequirements(
    vm: Partial<VmConfig>,
    features: VmFeature[],
    path: string,
): void {
    if (!features.includes('longhorn')) return;
    assert(features.includes('k3s'), `${path}.features: 'longhorn' requires 'k3s'.`);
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
