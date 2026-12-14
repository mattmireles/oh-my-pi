End managed plan execution in this session: after the final phase, or to cancel. It disarms plan execution and releases every hold of the phase's outstanding managed children (a child that never spent is released, one that did is abandoned).

- Takes no arguments. Call it once when the plan is finished or when you stop.
- A phase commit consumes its rows by itself; this tool is not needed between phases.
- Afterwards no phase is bound: row work and phase commits are refused until `begin_plan_phase` binds a phase again.
