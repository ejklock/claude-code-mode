//! The run of separate read-only calls in one loop and one prompt.

/// How many separate read-only calls in a row make a run.
pub const RUN_LENGTH: u32 = 2;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Run {
    /// The prompt the run belongs to; another prompt starts over.
    pub prompt: String,
    pub count: u32,
    pub told: bool,
}

impl Run {
    /// Starts over when the prompt changed.
    pub fn for_prompt(self, prompt: &str) -> Run {
        if self.prompt == prompt {
            self
        } else {
            Run {
                prompt: prompt.to_owned(),
                ..Run::default()
            }
        }
    }

    /// Records one call; true when it completes a run not yet told in this prompt.
    pub fn record(&mut self, reads_only: bool) -> bool {
        if !reads_only {
            self.count = 0;
            return false;
        }
        self.count += 1;
        if self.told || self.count < RUN_LENGTH {
            return false;
        }
        self.told = true;
        true
    }

    /// `<count> <told> <prompt>`.
    pub fn encode(&self) -> String {
        format!("{} {} {}", self.count, u8::from(self.told), self.prompt)
    }

    pub fn decode(text: &str) -> Run {
        let mut parts = text.trim_end_matches('\n').splitn(3, ' ');
        let count = parts.next().and_then(|c| c.parse().ok());
        let told = parts.next().map(|t| t == "1");
        let prompt = parts.next();
        match (count, told, prompt) {
            (Some(count), Some(told), Some(prompt)) => Run {
                prompt: prompt.to_owned(),
                count,
                told,
            },
            _ => Run::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(run: &mut Run, calls: &[bool]) -> Vec<bool> {
        calls.iter().map(|&r| run.record(r)).collect()
    }

    #[test]
    fn one_read_is_no_run() {
        assert_eq!(feed(&mut Run::default(), &[true]), [false]);
    }

    #[test]
    fn the_second_read_tells_once_per_prompt() {
        assert_eq!(
            feed(&mut Run::default(), &[true, true, true, true]),
            [false, true, false, false]
        );
    }

    #[test]
    fn a_call_that_does_not_only_read_resets() {
        assert_eq!(
            feed(&mut Run::default(), &[true, false, true, true]),
            [false, false, false, true]
        );
    }

    #[test]
    fn a_new_prompt_tells_again() {
        let mut run = Run::default().for_prompt("p1");
        feed(&mut run, &[true, true]);
        let mut run = run.for_prompt("p2");
        assert_eq!(feed(&mut run, &[true, true]), [false, true]);
    }

    #[test]
    fn round_trips_and_tolerates_garbage() {
        let run = Run {
            prompt: "p 1".into(),
            count: 3,
            told: true,
        };
        assert_eq!(Run::decode(&run.encode()), run);
        assert_eq!(Run::decode("garbage"), Run::default());
    }
}
