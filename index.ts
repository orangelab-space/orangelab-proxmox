import * as proxmox from '@muhlba91/pulumi-proxmoxve';
import * as pulumi from '@pulumi/pulumi';
import { ProxmoxVm } from './components/vm';
import { readConfig } from './config';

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

export const vms: Record<string, { vmId: pulumi.Output<number>; nodeName: string }> = {};

for (const [name, vmConfig] of Object.entries(config.vms)) {
    const vm = new ProxmoxVm({
        name,
        vm: vmConfig,
        config,
        provider,
        imageId,
    });
    vms[name] = { vmId: vm.vm.vmId, nodeName: vmConfig.nodeName };
}
