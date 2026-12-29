import * as proxmox from '@muhlba91/pulumi-proxmoxve';
import * as pulumi from '@pulumi/pulumi';
import assert from 'assert';
import { createBackupJob } from './components/backup';
import { buildCloudInit, buildNetworkConfig } from './components/cloud-init';
import { ProxmoxVm } from './components/vm';
import {
    NodeSettings,
    ProxmoxConfig,
    readConfig,
    resolveNodeSettings,
    VmConfig,
    VmFeature,
} from './config';

const config = readConfig();

const provider = new proxmox.Provider('proxmox', {
    endpoint: config.endpoint,
    apiToken: config.apiToken,
    insecure: config.insecure,
});

// Disks import the image from a datastore on the VM's own node, so every node that
// creates VMs needs a copy. Imported VMs already have their disks.
const imageNodes = new Set([
    config.imageNode,
    ...Object.values(config.vms)
        .filter(vm => vm.enabled !== false && !vm.imported)
        .map(vm => vm.nodeName),
]);
const images = new Map(
    [...imageNodes].map(nodeName => [nodeName, downloadImage(nodeName)]),
);

export interface VmExport {
    vmId: pulumi.Output<number>;
    nodeName: string;
    features: VmFeature[];
    zone?: string;
    labels: string[];
    taints: string[];
}

interface BootstrapArgs {
    name: string;
    vmConfig: VmConfig;
    settings: NodeSettings;
    vm: ProxmoxVm;
    config: ProxmoxConfig;
    provider: proxmox.Provider;
    dependsOn?: pulumi.Resource;
}

export const vms: Record<string, VmExport> = {};

// Agents look up the server's tailnet address while they bootstrap, so the
// server VM goes first and the agents depend on it.
const enabledVms = Object.entries(config.vms)
    .filter(([, vm]) => vm.enabled !== false)
    .sort(([a], [b]) => Number(isServer(b)) - Number(isServer(a)));
let serverBootstrap: pulumi.Resource | undefined;

for (const [name, vmConfig] of enabledVms) {
    const settings = resolveNodeSettings(vmConfig, config);
    const image = images.get(vmConfig.nodeName) ?? images.get(config.imageNode);
    assert(image, `No cloud image for node '${vmConfig.nodeName}'.`);
    const imageId = pulumi.interpolate`${image.datastoreId}:import/${image.fileName}`;
    const vm = new ProxmoxVm({ name, vm: vmConfig, config, provider, imageId });
    // An imported VM is already set up, so it only acts as a dependency.
    const bootstrap = vmConfig.imported
        ? vm
        : createBootstrap({
              name,
              vmConfig,
              settings,
              vm,
              config,
              provider,
              dependsOn: settings.features.includes('k3s') ? serverBootstrap : undefined,
          });
    if (isServer(name)) serverBootstrap = bootstrap;
    if (vmConfig.backup?.enabled) {
        createBackupJob({
            name,
            backup: vmConfig.backup,
            vmId: vm.vm.vmId,
            config,
            provider,
        });
    }
    vms[name] = {
        vmId: vm.vm.vmId,
        nodeName: vmConfig.nodeName,
        features: settings.features,
        zone: settings.zone,
        labels: settings.labels,
        taints: settings.taints,
    };
}

function downloadImage(nodeName: string): proxmox.download.File {
    return new proxmox.download.File(
        nodeName === config.imageNode ? 'cloud-image' : `cloud-image-${nodeName}`,
        {
            contentType: 'import',
            datastoreId: config.imageStorage,
            nodeName,
            url: config.imageUrl,
            fileName: config.imageFileName,
        },
        { provider },
    );
}

function isServer(name: string): boolean {
    return name === config.k3s?.serverName;
}

function createBootstrap(args: BootstrapArgs): pulumi.Resource {
    const { name, vmConfig, settings, vm, config } = args;
    const userData = pulumi
        .all([config.headscale.authKey, config.k3s?.agentToken ?? pulumi.output('')])
        .apply(([headscaleAuthKey, k3sAgentToken]) =>
            buildCloudInit({
                name,
                vm: vmConfig,
                config,
                settings,
                headscaleAuthKey,
                k3sAgentToken,
            }),
        );
    return new proxmox.cloudinit.Bootstrap(
        `${name}-bootstrap`,
        {
            datastoreId: config.cloudInitStorage,
            interface: 'ide0',
            vmId: vm.vm.vmId,
            userData,
            networkConfig: buildNetworkConfig(vmConfig, config),
        },
        {
            provider: args.provider,
            parent: vm,
            dependsOn: args.dependsOn,
            replaceWith: [vm.vm],
            ignoreChanges: ['userData', 'networkConfig', 'metaData', 'vendorData'],
        },
    );
}
