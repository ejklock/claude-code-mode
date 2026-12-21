//! The launcher's stages match the states of the codemode child lifecycle view.
//!
//! The view's Mermaid state diagram is the source: its states and edges are parsed from the document and compared
//! with the `Stage` enum and with the order in which the launcher walks the stages.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use codemode_launcher::lifecycle::{LandlockStatus, Stage, Step, Steps, run};

const VIEW: &str = "../docs/architecture/codemode-child-lifecycle.md";

/// The states and edges of a state diagram. `[*]` is the diagram's start and end marker, not a state.
struct Diagram {
    states: BTreeSet<String>,
    edges: Vec<(String, String)>,
}

/// Read the first Mermaid block of the document as a state diagram.
///
/// A state counts when an edge names it, when a `state NAME` line declares it, or when a `NAME : text` line
/// describes it, so a state with no edge is still seen.
fn parse(document: &str) -> Diagram {
    let lines: Vec<&str> = document
        .lines()
        .map(str::trim)
        .skip_while(|line| *line != "```mermaid")
        .skip(1)
        .take_while(|line| *line != "```")
        .collect();
    let edges: Vec<(String, String)> = lines
        .iter()
        .filter_map(|line| line.split_once("-->"))
        .map(|(from, to)| (from.trim().to_string(), to.trim().to_string()))
        .collect();
    let declared = lines
        .iter()
        .filter(|line| is_state_line(line))
        .filter_map(|line| {
            let name = match line.strip_prefix("state ") {
                Some(rest) => rest.split_whitespace().next(),
                None => line.split_once(':').map(|(name, _)| name.trim()),
            };
            name.filter(|name| !name.is_empty()).map(str::to_string)
        });
    let states = edges
        .iter()
        .flat_map(|(from, to)| [from.clone(), to.clone()])
        .chain(declared)
        .filter(|name| name != "[*]")
        .collect();
    Diagram { states, edges }
}

/// Whether a diagram line may declare a state: not an edge, and not a directive that also uses `:` or a name.
fn is_state_line(line: &str) -> bool {
    const DIRECTIVES: [&str; 6] = [
        "stateDiagram",
        "classDef ",
        "class ",
        "note ",
        "direction ",
        "%%",
    ];
    !line.contains("-->")
        && !DIRECTIVES
            .iter()
            .any(|directive| line.starts_with(directive))
}

/// Every stage, matched without a catch-all so that a new variant stops this file from compiling until it is listed.
fn stages() -> Vec<Stage> {
    let listed = [
        Stage::Spawned,
        Stage::NoNewPrivs,
        Stage::Landlocked,
        Stage::Seccomped,
        Stage::NodeRunning,
        Stage::Done,
        Stage::Refused,
    ];
    for stage in listed {
        match stage {
            Stage::Spawned
            | Stage::NoNewPrivs
            | Stage::Landlocked
            | Stage::Seccomped
            | Stage::NodeRunning
            | Stage::Done
            | Stage::Refused => {}
        }
    }
    let mut ordered = listed.to_vec();
    ordered.sort_by_key(|stage| *stage as usize);
    ordered
}

/// `NoNewPrivs` as `no_new_privs`.
fn snake_case(stage: Stage) -> String {
    let mut name = String::new();
    for letter in format!("{stage:?}").chars() {
        if letter.is_uppercase() && !name.is_empty() {
            name.push('_');
        }
        name.extend(letter.to_lowercase());
    }
    name
}

/// The stage the launcher is in when a step fails, as the view draws it: a step ends in the stage named after it, so
/// a failed step leaves the launcher in the stage before.
fn stage_when_failing(step: Step) -> Stage {
    match step {
        Step::RunDir | Step::NoNewPrivs => Stage::Spawned,
        Step::Landlock => Stage::NoNewPrivs,
        Step::Seccomp | Step::Descriptors => Stage::Landlocked,
        Step::Exec => Stage::Seccomped,
    }
}

/// A fake of the effects that fails at one step.
struct FailingAt(Step);

impl FailingAt {
    fn perform(&self, step: Step) -> Result<(), String> {
        if self.0 == step {
            Err("failed".to_string())
        } else {
            Ok(())
        }
    }
}

impl Steps for FailingAt {
    fn create_run_dir(&mut self) -> Result<(), String> {
        self.perform(Step::RunDir)
    }
    fn set_no_new_privs(&mut self) -> Result<(), String> {
        self.perform(Step::NoNewPrivs)
    }
    fn enforce_landlock(&mut self) -> Result<LandlockStatus, String> {
        self.perform(Step::Landlock)
            .map(|()| LandlockStatus::AllRights)
    }
    fn load_seccomp(&mut self) -> Result<(), String> {
        self.perform(Step::Seccomp)
    }
    fn close_inherited_descriptors(&mut self) -> Result<(), String> {
        self.perform(Step::Descriptors)
    }
    fn exec(&mut self) -> Result<(), String> {
        self.perform(Step::Exec)
    }
    fn discard_run_dir(&mut self) {}
}

/// The states from `spawned` to `node_running`, following the one edge out of each state that does not lead to
/// `refused`. The walk stops at a state with no such edge or after as many steps as the diagram has states.
fn drawn_path(view: &Diagram) -> Vec<String> {
    let mut path = vec!["spawned".to_string()];
    for _ in 0..view.states.len() {
        let Some(last) = path.last() else { break };
        if last == "node_running" {
            break;
        }
        let next = view
            .edges
            .iter()
            .find(|(from, to)| from == last && to != "refused")
            .map(|(_, to)| to.clone());
        match next {
            Some(state) => path.push(state),
            None => break,
        }
    }
    path
}

/// Every way the launcher and the view disagree; empty when they match.
fn disagreements(document: &str) -> Vec<String> {
    let view = parse(document);
    let stages = stages();
    let mut found = Vec::new();

    let launcher_states: BTreeSet<String> = stages.iter().copied().map(snake_case).collect();
    for state in view.states.difference(&launcher_states) {
        found.push(format!(
            "the view has the state {state}, the launcher has not"
        ));
    }
    for state in launcher_states.difference(&view.states) {
        found.push(format!(
            "the launcher has the stage {state}, the view has not"
        ));
    }

    let walked: Vec<String> = stages
        .iter()
        .copied()
        .take_while(|stage| *stage != Stage::Done)
        .map(snake_case)
        .collect();
    let drawn = drawn_path(&view);
    if drawn != walked {
        found.push(format!(
            "the view walks {drawn:?}, the launcher walks {walked:?}"
        ));
    }

    let failing_stages: BTreeSet<String> = Step::ALL
        .into_iter()
        .map(|step| snake_case(stage_when_failing(step)))
        .collect();
    for from in failing_stages {
        if !view.edges.contains(&(from.clone(), "refused".to_string())) {
            found.push(format!("the view has no edge from {from} to refused"));
        }
    }
    found
}

fn real_view() -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(VIEW);
    fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

#[test]
fn the_launcher_stages_are_the_states_of_the_view() {
    assert_eq!(disagreements(&real_view()), Vec::<String>::new());
}

#[test]
fn a_state_the_launcher_lacks_is_reported() {
    let document = real_view().replace("done --> [*]", "done --> [*]\n    extra --> refused");

    assert_eq!(
        disagreements(&document),
        ["the view has the state extra, the launcher has not"]
    );
}

#[test]
fn a_state_declared_without_an_edge_is_reported() {
    for declaration in ["state paused", "paused : waits for the owner"] {
        let document =
            real_view().replace("done --> [*]", &format!("done --> [*]\n    {declaration}"));

        assert_eq!(
            disagreements(&document),
            ["the view has the state paused, the launcher has not"],
            "with the line {declaration:?}"
        );
    }
}

#[test]
fn a_class_definition_in_the_view_is_not_a_state() {
    let document = real_view().replace(
        "done --> [*]",
        "done --> [*]\n    classDef changed fill:#fde68a",
    );

    assert_eq!(disagreements(&document), Vec::<String>::new());
}

#[test]
fn a_state_the_view_lacks_is_reported() {
    let document: String = real_view()
        .lines()
        .filter(|line| !line.contains("done"))
        .map(|line| format!("{line}\n"))
        .collect();

    assert_eq!(
        disagreements(&document),
        ["the launcher has the stage done, the view has not"]
    );
}

#[test]
fn a_renamed_state_is_reported_on_both_sides() {
    let document = real_view().replace("seccomped", "filtered");

    let found = disagreements(&document);

    assert!(
        found.contains(&"the view has the state filtered, the launcher has not".to_string()),
        "{found:?}"
    );
    assert!(
        found.contains(&"the launcher has the stage seccomped, the view has not".to_string()),
        "{found:?}"
    );
}

#[test]
fn a_view_that_skips_a_stage_on_the_way_to_the_command_is_reported() {
    let document = real_view()
        .replace("    landlocked --> seccomped\n", "")
        .replace(
            "    seccomped --> node_running\n",
            "    landlocked --> node_running\n",
        );

    let found = disagreements(&document);

    assert!(
        found
            .iter()
            .any(|message| message.starts_with("the view walks")),
        "{found:?}"
    );
}

#[test]
fn a_view_without_the_refusal_edge_of_a_confinement_state_is_reported() {
    for state in ["spawned", "no_new_privs", "landlocked", "seccomped"] {
        let document = real_view().replace(&format!("    {state} --> refused\n"), "");

        assert_eq!(
            disagreements(&document),
            [format!("the view has no edge from {state} to refused")],
            "without the edge from {state}"
        );
    }
}

#[test]
fn a_failed_step_refuses_from_a_stage_the_view_draws_a_refusal_edge_for() {
    let view = parse(&real_view());
    for step in Step::ALL {
        let outcome = run(&mut FailingAt(step));

        assert_eq!(outcome.stage, Stage::Refused, "failing {step}");
        assert_eq!(outcome.refusal.map(|refusal| refusal.step), Some(step));
        let from = snake_case(stage_when_failing(step));
        assert!(
            view.edges.contains(&(from.clone(), "refused".to_string())),
            "no edge from {from} to refused for {step}"
        );
    }
}
