---- MODULE CodemodeChildLifecycleProps ----
\* Properties of the codemode child's lifecycle, over `state` only: the action names of the
\* generated module follow source order and change when a transition is inserted.
EXTENDS codemode_child_lifecycle

\* Node starts only from the state right after the seccomp filter is loaded.
EntersRunningOnlyFromSeccomped == [][state' = "node_running" => state = "seccomped"]_state

\* Each confinement state is entered only from the one before it, so no step is skipped.
ConfinesInOrder ==
    /\ [][state' = "no_new_privs" => state = "spawned"]_state
    /\ [][state' = "landlocked" => state = "no_new_privs"]_state
    /\ [][state' = "seccomped" => state = "landlocked"]_state

\* A refused run never starts Node, now or later.
RefusedNeverRuns == [](state = "refused" => [](state # "node_running"))

\* Every run reaches `done` or `refused`.
EveryRunEnds == <>(state \in Terminal)
====
