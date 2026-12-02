//! Whether a Bash command only reads: every segment one of a fixed list of
//! commands, nothing written, no substitution.

const READ_COMMANDS: &[&str] = &[
    "cat", "head", "tail", "sed", "grep", "rg", "ls", "find", "wc", "cd",
];
const FIND_WRITES: &[&str] = &[
    "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls",
];

/// An unquoted `>` is marked in its word, so quoted text is never read as a redirection.
const OUT: char = '\u{0}';

/// Splits a command at `&&`, `||`, `;`, `|` and newlines outside quotes into
/// words per segment; `None` on a command substitution, a subshell, a
/// background job or an unterminated quote.
fn segments(command: &str) -> Option<Vec<Vec<String>>> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut quote: Option<char> = None;
    let mut quoted = false;
    let mut i = 0;
    macro_rules! end_word {
        () => {
            if !word.is_empty() || quoted {
                words.push(std::mem::take(&mut word));
            }
            quoted = false;
        };
    }
    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else if q == '"' && (ch == '`' || (ch == '$' && next == Some('('))) {
                return None;
            } else if let (true, Some(escaped)) = (q == '"' && ch == '\\', next) {
                word.push(escaped);
                i += 1;
            } else {
                word.push(ch);
            }
            i += 1;
            continue;
        }
        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                quoted = true;
            }
            '\\' if next.is_some() => {
                word.extend(next);
                i += 1;
            }
            '`' | '(' | ')' => return None,
            '$' if next == Some('(') => return None,
            '>' => word.push(OUT),
            // `2>&1` and `>&2` keep their `&` inside the word.
            '&' if word.ends_with(OUT) => word.push('&'),
            '&' if next != Some('&') => return None,
            ';' | '\n' | '|' | '&' => {
                end_word!();
                if !words.is_empty() {
                    out.push(std::mem::take(&mut words));
                }
                if (ch == '&' || ch == '|') && next == Some(ch) {
                    i += 1;
                }
            }
            ' ' | '\t' => {
                end_word!();
            }
            _ => word.push(ch),
        }
        i += 1;
    }
    if quote.is_some() {
        return None;
    }
    if !word.is_empty() || quoted {
        words.push(word);
    }
    if !words.is_empty() {
        out.push(words);
    }
    Some(out)
}

/// `>/dev/null`, `2>>/dev/null`, `2>&1`, `>&2`: output only dropped or merged.
fn harmless_redirect(target: &str) -> bool {
    let rest = target.trim_start_matches(|c: char| c.is_ascii_digit());
    let rest = rest.strip_prefix(OUT).unwrap_or(rest);
    let rest = rest.strip_prefix(OUT).unwrap_or(rest);
    if rest == "/dev/null" {
        return true;
    }
    rest.strip_prefix('&')
        .is_some_and(|fd| !fd.is_empty() && fd.chars().all(|c| c.is_ascii_digit()))
}

fn redirects_only_harmlessly(words: &[String]) -> bool {
    let mut i = 0;
    while i < words.len() {
        let w = &words[i];
        if w.contains(OUT) {
            // `2> /dev/null`: the operator alone, its target the next word.
            let bare = w
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .chars()
                .all(|c| c == OUT);
            let joined = if bare {
                i += 1;
                format!("{w}{}", words.get(i).map(String::as_str).unwrap_or(""))
            } else {
                w.clone()
            };
            if !harmless_redirect(&joined) {
                return false;
            }
        }
        i += 1;
    }
    true
}

fn segment_reads_only(words: &[String]) -> bool {
    let Some((name, args)) = words.split_first() else {
        return false;
    };
    if !READ_COMMANDS.contains(&name.as_str()) || !redirects_only_harmlessly(words) {
        return false;
    }
    match name.as_str() {
        "sed" => {
            let short: Vec<&String> = args
                .iter()
                .filter(|a| a.starts_with('-') && !a.starts_with("--"))
                .collect();
            let long: Vec<&String> = args.iter().filter(|a| a.starts_with("--")).collect();
            if short.iter().any(|f| f.contains('i'))
                || long.iter().any(|f| f.starts_with("--in-place"))
            {
                return false;
            }
            short.iter().any(|f| f.contains('n'))
                || long.iter().any(|f| *f == "--quiet" || *f == "--silent")
        }
        "find" => !args.iter().any(|a| FIND_WRITES.contains(&a.as_str())),
        _ => true,
    }
}

/// Whether a Bash command only reads.
pub fn reads_only(command: &str) -> bool {
    match segments(command) {
        Some(parts) if !parts.is_empty() => parts.iter().all(|p| segment_reads_only(p)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::reads_only;

    #[test]
    fn reads() {
        for c in [
            "cat /a.md",
            "head -50 /a.md",
            "tail -n 20 /a.md",
            "sed -n '1,40p' /a.md",
            "sed --quiet 1p /a.md",
            "grep -rn foo /src",
            "rg -n \"a|b\" /src",
            "ls -la /src",
            "find /src -name \"*.ts\"",
            "wc -l /a.md /b.md",
            "cd /repo && cat a.md | head -5",
            "grep -c x /a.md 2>/dev/null; ls /b",
            "cat /a.md 2>&1",
            "cat /a.md 2> /dev/null",
            "grep 'x > y' /a.md",
            "grep \"a;b\" /a.md || ls /",
            "wc -l < /a.md",
        ] {
            assert!(reads_only(c), "{c}");
        }
    }

    #[test]
    fn does_not_read_only() {
        for c in [
            "npm test",
            "cat /a.md > /b.md",
            "head /a.md >> /b.md",
            "cat /a.md > out.txt",
            "sed 's/a/b/' /a.md",
            "sed -i -n 's/a/b/p' /a.md",
            "sed -ni 's/a/b/p' /a.md",
            "find /tmp -name x -delete",
            "find /src -exec rm {} ;",
            "cat $(ls /src)",
            "cat `ls /src`",
            "grep \"$(whoami)\" /a.md",
            "(cat /a.md)",
            "cat /a.md & rm /b",
            "cat /a.md | tee /b.md",
            "grep 'x /a.md",
            "git status",
            "   ",
        ] {
            assert!(!reads_only(c), "{c}");
        }
    }
}
