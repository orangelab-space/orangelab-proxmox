(.spec.disks // {}) as $disks
| ($disks | to_entries
    | map(
        if .key == "data" then empty
        elif (.value.path | sub("/+$"; "")) == "/var/lib/longhorn" then .value.allowScheduling = false
        else . end
      )
    | from_entries) as $others
| {spec: {disks: ($others + {
    data: (($disks.data // {}) + {
        path: "/mnt/data/longhorn",
        allowScheduling: true,
        diskType: "filesystem"
    })
})}}
