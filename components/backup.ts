import * as proxmox from '@muhlba91/pulumi-proxmoxve';
import * as pulumi from '@pulumi/pulumi';
import { ProxmoxConfig, VmBackupConfig } from '../config';

export interface BackupJobArgs {
    name: string;
    backup: VmBackupConfig;
    vmId: pulumi.Input<number>;
    config: ProxmoxConfig;
    provider: proxmox.Provider;
}

/** Schedules a Proxmox backup of the VM's root disk to `backup.location`. */
export function createBackupJob(args: BackupJobArgs): proxmox.backup.Job {
    const { backup, config, name } = args;
    return new proxmox.backup.Job(
        `${name}-backup`,
        {
            resourceId: `${name}-backup`,
            comment: 'Managed by orangelab-proxmox',
            vmids: [pulumi.output(args.vmId).apply(String)],
            storage: backup.location,
            schedule: backup.schedule ?? config.backupSchedule,
            mode: 'snapshot',
            compress: 'zstd',
            // Buffer guest writes on local storage, so slow or lost backup
            // storage can't stall the VM.
            fleecing: { enabled: true, storage: config.storage },
            pruneBackups: {
                'keep-daily': String(
                    backup.pruneBackups?.keepDaily ?? config.backupKeepDaily,
                ),
                'keep-weekly': String(
                    backup.pruneBackups?.keepWeekly ?? config.backupKeepWeekly,
                ),
            },
            repeatMissed: true,
        },
        { provider: args.provider },
    );
}
