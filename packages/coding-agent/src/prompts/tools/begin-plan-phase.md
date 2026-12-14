Bind one phase of a tracked implementation plan before implementing it. Delegated work in this session is routed by the owner's routing policy; this binds the phase's assignment rows so `task` items can claim them.

- Call it once per phase, before any implementation, with the plan's repository-relative path and the phase number.
- Then give each implementation `task` item the `rows` it implements (one-based, in order: the next outstanding rows). Adjacent rows may share one item. Leave `model` unset; the routing policy assigns it.
- Reviews, scouts and other auxiliary agents take no `rows`.
- Commits and row work of a plan-execution skill are refused until a phase is bound. A refusal names one corrective action: follow it instead of working around it.
