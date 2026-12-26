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
        const disks = buildDisks(args);
        const childOpts: pulumi.ComponentResourceOptions = {
            parent: this,
            provider: args.provider,
            // Provider gives disk speed a block of zero defaults while its read
            // path returns null when Proxmox has no limits, so every preview
            // proposes the same update. Ignore speed only; concrete indices are
            // required because the bridge does not match wildcard paths.
            ignoreChanges: [...disks.map((_, i) => `disks[${i}].speed`), 'started'],
        };
        this.vm = new proxmox.VmLegacy('vm', buildVmArgs(args, disks), childOpts);
        this.registerOutputs({ vmId: this.vm.vmId });
    }
}

function buildDisks(
    args: ProxmoxVmArgs,
): pulumi.Input<proxmox.types.input.VmLegacyDisk>[] {
    const { config, vm } = args;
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
    return disks;
}

function buildVmArgs(
    args: ProxmoxVmArgs,
    disks: pulumi.Input<proxmox.types.input.VmLegacyDisk>[],
) {
    const { config, vm } = args;
    return {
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
        cdrom: { interface: 'ide0', fileId: 'none' },
        disks,
        networkDevices: [{ bridge: config.bridge, model: 'virtio', firewall: true }],
        bootOrders: ['scsi0'],
        started: false,
        stopOnDestroy: true,
    };
}
