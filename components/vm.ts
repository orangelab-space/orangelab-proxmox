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
        const hostPcis = createHostPciMappings(args, this);
        const usbs = createUsbMappings(args, this);
        const childOpts: pulumi.ComponentResourceOptions = {
            parent: this,
            provider: args.provider,
            // Provider gives disk speed a block of zero defaults while its read
            // path returns null when Proxmox has no limits, so every preview
            // proposes the same update. Ignore speed only; concrete indices are
            // required because the bridge does not match wildcard paths.
            // Bootstrap leaves its CD-ROM slot in the boot order.
            ignoreChanges: [
                ...disks.map((_, i) => `disks[${i}].speed`),
                'bootOrders',
                'started',
            ],
            ...(args.vm.imported ? importOptions(args.vm) : {}),
        };
        this.vm = new proxmox.VmLegacy(
            `${args.name}-vm`,
            buildVmArgs(args, disks, hostPcis, usbs),
            childOpts,
        );
        this.registerOutputs({ vmId: this.vm.vmId });
    }
}

function createHostPciMappings(
    args: ProxmoxVmArgs,
    parent: pulumi.ComponentResource,
): pulumi.Input<proxmox.types.input.VmLegacyHostpci>[] {
    return (args.vm.hostPci ?? []).map((pci, index) => {
        const mappingName = `${args.name}-pci${index}`;
        const mapping = new proxmox.hardware.mapping.Pci(
            mappingName,
            {
                name: mappingName,
                maps: [
                    {
                        id: pci.id,
                        node: args.vm.nodeName,
                        path: pci.path,
                        ...(pci.iommuGroup !== undefined
                            ? { iommuGroup: pci.iommuGroup }
                            : {}),
                        ...(pci.subsystemId !== undefined
                            ? { subsystemId: pci.subsystemId }
                            : {}),
                    },
                ],
            },
            { parent, provider: args.provider },
        );
        return {
            device: `hostpci${index}`,
            mapping: mapping.name,
            ...(pci.pcie !== undefined ? { pcie: pci.pcie } : {}),
            ...(pci.rombar !== undefined ? { rombar: pci.rombar } : {}),
        };
    });
}

function createUsbMappings(
    args: ProxmoxVmArgs,
    parent: pulumi.ComponentResource,
): pulumi.Input<proxmox.types.input.VmLegacyUsb>[] {
    return (args.vm.usb ?? []).map((usb, index) => {
        const mappingName = `${args.name}-usb${index}`;
        const mapping = new proxmox.hardware.mapping.Usb(
            mappingName,
            {
                name: mappingName,
                maps: [
                    {
                        id: usb.id,
                        node: args.vm.nodeName,
                        ...(usb.path !== undefined ? { path: usb.path } : {}),
                    },
                ],
            },
            { parent, provider: args.provider },
        );
        return { mapping: mapping.name };
    });
}

// The VM was not built from this template, so anything but CPU and memory would
// show up as a change, and some of those changes replace the VM and its disks.
function importOptions(vm: VmConfig): pulumi.CustomResourceOptions {
    return {
        import: `${vm.nodeName}/${vm.vmid}`,
        protect: true,
        ignoreChanges: [
            'agent',
            'bootOrders',
            'cdrom',
            'description',
            'disks',
            'initialization',
            'machine',
            'networkDevices',
            'onBoot',
            'operatingSystem',
            'scsiHardware',
            // Adding the provider's default serial port restarts the VM.
            'serialDevices',
            'started',
            'stopOnDestroy',
            'usbs',
            'watchdog',
        ],
    };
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
            datastoreId: vm.dataStorage ?? config.storage,
            interface: 'scsi1',
            size: vm.dataDiskGb,
            // Longhorn replicates and backs up its own data.
            ...(vm.backup?.enabled ? { backup: false } : {}),
        });
    }
    return disks;
}

function buildVmArgs(
    args: ProxmoxVmArgs,
    disks: pulumi.Input<proxmox.types.input.VmLegacyDisk>[],
    hostPcis: pulumi.Input<proxmox.types.input.VmLegacyHostpci>[],
    usbs: pulumi.Input<proxmox.types.input.VmLegacyUsb>[],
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
            type: vm.cpuType ?? config.cpuType,
        },
        memory: { dedicated: vm.memoryMb ?? config.memoryMb },
        machine: vm.machine,
        operatingSystem: { type: 'l26' },
        scsiHardware: 'virtio-scsi-single',
        cdrom: { interface: 'ide0', fileId: 'none' },
        disks,
        ...(hostPcis.length > 0 ? { hostpcis: hostPcis } : {}),
        ...(usbs.length > 0 ? { usbs } : {}),
        networkDevices: [{ bridge: config.bridge, model: 'virtio', firewall: true }],
        bootOrders: ['scsi0'],
        started: false,
        stopOnDestroy: true,
    };
}
