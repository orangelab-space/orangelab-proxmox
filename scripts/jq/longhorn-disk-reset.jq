[
    .status.diskStatus // {}
    | to_entries[]
    | select(
        .value.diskUUID != ""
        and any(.value.conditions[]?;
            (.type == "Ready"
             and .status != "True"
             and (
                 .reason == "DiskFilesystemChanged"
                 or ((.message // "") | contains("failed to find the disk config file"))
             ))
            or ((.lastTransitionTime // "") != "" and .lastTransitionTime < $nodeCreated)
        )
      )
    | {key: .key, value: {diskUUID: ""}}
] | from_entries as $stale
| if ($stale | length) > 0 then {status: {diskStatus: $stale}} else {} end
