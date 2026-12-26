import * as proxmox from '@muhlba91/pulumi-proxmoxve';
import * as pulumi from '@pulumi/pulumi';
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

const image = new proxmox.download.File(
    'cloud-image',
    {
        contentType: 'import',
        datastoreId: config.imageStorage,
        nodeName: config.imageNode,
        url: config.imageUrl,
    },
    { provider },
);

const imageId = pulumi.interpolate`${image.datastoreId}:import/${image.fileName}`;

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
}

export const vms: Record<string, VmExport> = {};

for (const [name, vmConfig] of Object.entries(config.vms)) {
    if (vmConfig.enabled === false) continue;
    const settings = resolveNodeSettings(vmConfig, config);
    const vm = new ProxmoxVm({ name, vm: vmConfig, config, provider, imageId });
    createBootstrap({ name, vmConfig, settings, vm, config, provider });
    vms[name] = {
        vmId: vm.vm.vmId,
        nodeName: vmConfig.nodeName,
        features: settings.features,
        zone: settings.zone,
        labels: settings.labels,
        taints: settings.taints,
    };
}

function createBootstrap(args: BootstrapArgs): void {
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
                k3sAgentToken: settings.features.includes('k3s')
                    ? k3sAgentToken
                    : undefined,
            }),
        );
    new proxmox.cloudinit.Bootstrap(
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
            replaceWith: [vm.vm],
            ignoreChanges: ['userData', 'networkConfig', 'metaData', 'vendorData'],
        },
    );
}
