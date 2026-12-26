.[$node] as $vm
| (
    (if any(($vm.features // [])[]; . == "longhorn")
     then ["node-role.kubernetes.io/longhorn=true"]
     else [] end)
    + (($vm.labels // []) | map(select(startswith("node-role.kubernetes.io/"))))
  )
| unique
| .[]
