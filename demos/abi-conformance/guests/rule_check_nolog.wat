(module
  (import "vudo_world_v1" "host_rule_check" (func $check (param i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "dol_rule.traps") (result i32) unreachable)
  (func (export "check") (param i32) (result i32) (call $check (local.get 0))))
