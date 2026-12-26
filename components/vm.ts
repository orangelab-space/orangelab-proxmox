import * as proxmox from '@muhlba91/pulumi-proxmoxve';
import * as pulumi from '@pulumi/pulumi';
import { ProxmoxConfig, VmConfig } from '../config';

export interface ProxmoxVmArgs {
    name: string;
    vm: VmConfig;
    config: ProxmoxConfig;
    provider: proxmox.Provider;
    imageId: pulumi.Input<string>;
}

export class ProxmoxVm extends pulumi.ComponentResource {
    readonly vm: proxmox.VmLegacy;

    constructor(args: ProxmoxVmArgs, opts?: pulumi.ComponentResourceOptions) {
        super('orangelab:proxmox:Vm', args.name, {}, opts);
        const { config, vm } = args;
        const ipv4 = vm.ipv4 ?? config.ipv4;
        const gateway = ipv4 === 'dhcp' ? undefined : (vm.gateway ?? config.gateway);
        const disks: pulumi.Input<proxmox.types.input.VmLegacyDisk>[] = [
            {
                datastoreId: config.storage,
                importFrom: args.imageId,
                interface: 'scsi0',
                size: vm.diskSizeGb ?? config.diskSizeGb,
            },
        ];
        if (vm.dataDiskGb !== undefined) {
            disks.push({
                datastoreId: config.storage,
                interface: 'scsi1',
                size: vm.dataDiskGb,
            });
        }
        const childOpts: pulumi.ComponentResourceOptions = {
            parent: this,
            provider: args.provider,
            // Provider gives disk speed a block of zero defaults while its read
            // path returns null when Proxmox has no limits, so every preview
            // proposes the same update. Ignore speed only; concrete indices are
            // required because the bridge does not match wildcard paths.
            ignoreChanges: disks.map((_, i) => `disks[${i}].speed`),
        };

        this.vm = new proxmox.VmLegacy(
            'vm',
            {
                nodeName: vm.nodeName,
                vmId: vm.vmid,
                name: args.name,
                description: 'Managed by orangelab-proxmox',
                agent: {
                    enabled: true,
                    // Don't block apply on the guest agent; older cloud images
                    // need it installed during guest setup.
                    waitForIp: { disabled: true },
                },
                cpu: {
                    cores: vm.cores ?? config.cores,
                    type: config.cpuType,
                },
                memory: { dedicated: vm.memoryMb ?? config.memoryMb },
                operatingSystem: { type: 'l26' },
                scsiHardware: 'virtio-scsi-single',
                cdrom: { fileId: 'none' },
                disks,
                networkDevices: [
                    { bridge: config.bridge, model: 'virtio', firewall: true },
                ],
                bootOrders: ['scsi0'],
                initialization: {
                    datastoreId: config.storage,
                    userAccount: { username: config.ciUser, keys: config.sshKeys },
                    ipConfigs: [{ ipv4: { address: ipv4, gateway } }],
                },
            },
            childOpts,
        );
        this.registerOutputs({ vmId: this.vm.vmId });
    }
}
