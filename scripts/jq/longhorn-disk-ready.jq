(.status.diskStatus.data.conditions // []) as $conditions
| any($conditions[]; .type == "Ready" and .status == "True")
  and any($conditions[]; .type == "Schedulable" and .status == "True")
