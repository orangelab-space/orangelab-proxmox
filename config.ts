import * as pulumi from '@pulumi/pulumi';
import assert from 'assert';

const config = new pulumi.Config('proxmox');

export interface VmConfig {
    vmid: number;
    nodeName: string;
    cores?: number;
    memoryMb?: number;
    diskSizeGb?: number;
    dataDiskGb?: number;
    ipv4?: string;
    gateway?: string;
}

export interface ProxmoxConfig {
    endpoint: string;
    apiToken: pulumi.Output<string>;
    insecure: boolean;
    imageUrl: string;
    imageNode: string;
    imageStorage: string;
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
    vms: Record<string, VmConfig>;
}

export function readConfig(): ProxmoxConfig {
    return {
        endpoint: config.require('endpoint'),
        apiToken: config.requireSecret('apiToken'),
        insecure: config.requireBoolean('insecure'),
        imageUrl: config.require('imageUrl'),
        imageNode: config.require('imageNode'),
        imageStorage: config.require('imageStorage'),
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
        vms: parseVms(config.requireObject<unknown>('vms')),
    };
}

function parseVms(raw: unknown): Record<string, VmConfig> {
    assert(
        raw !== null && typeof raw === 'object' && !Array.isArray(raw),
        "'proxmox:vms' must be a map of VM name to configuration.",
    );
    const vms: Record<string, VmConfig> = {};
    for (const [name, value] of Object.entries(raw)) {
        const path = `proxmox:vms["${name}"]`;
        assert(
            value !== null && typeof value === 'object' && !Array.isArray(value),
            `${path} must be an object.`,
        );
        const vm = value as Partial<VmConfig>;
        assert(
            typeof vm.vmid === 'number' && Number.isInteger(vm.vmid) && vm.vmid > 0,
            `${path}.vmid must be a positive integer.`,
        );
        assert(
            typeof vm.nodeName === 'string' && vm.nodeName.length > 0,
            `${path}.nodeName is required.`,
        );
        for (const key of ['cores', 'memoryMb', 'diskSizeGb', 'dataDiskGb'] as const) {
            const field = vm[key];
            assert(
                field === undefined ||
                    (typeof field === 'number' && Number.isInteger(field) && field > 0),
                `${path}.${key} must be a positive integer.`,
            );
        }
        for (const key of ['ipv4', 'gateway'] as const) {
            const field = vm[key];
            assert(
                field === undefined || (typeof field === 'string' && field.length > 0),
                `${path}.${key} must be a non-empty string.`,
            );
        }
        vms[name] = vm as VmConfig;
    }
    return vms;
}
