//! Terminal output as plain text for agents: escape sequences removed, carriage-return
//! overwrites resolved per line (progress bars keep their last state).

/// Strips CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ST`), other two-byte escapes and control
/// characters except newline and tab.
pub fn strip(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    // parameters and intermediates, then one final byte in @..~
                    for n in chars.by_ref() {
                        if ('@'..='~').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') | Some('P') | Some('_') | Some('^') => {
                    // OSC / DCS / APC / PM: until BEL or ESC \
                    while let Some(n) = chars.next() {
                        if n == '\x07' {
                            break;
                        }
                        if n == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some('(') | Some(')') | Some('#') => {
                    chars.next();
                }
                _ => {}
            },
            '\n' | '\t' | '\r' => out.push(c),
            '\x08' => {
                out.pop();
            }
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    // A carriage return without a newline overwrites the line: keep what was written last.
    out.split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            line.rsplit('\r').next().unwrap_or(line).trim_end().to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The last `n` lines of `text`, without trailing empty lines.
pub fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.trim_end_matches('\n').lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_escapes_and_resolves_carriage_returns() {
        assert_eq!(strip("\x1b[1;31mred\x1b[0m plain"), "red plain");
        assert_eq!(strip("\x1b]0;title\x07after"), "after");
        assert_eq!(strip("\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\"), "link");
        assert_eq!(strip("10%\r50%\r100%\r\ndone\r\n"), "100%\ndone\n");
        assert_eq!(strip("ab\x08c"), "ac");
        assert_eq!(strip("\x1b(Bx\x1b[?25ly"), "xy");
    }

    #[test]
    fn last_lines_counts_from_the_end() {
        assert_eq!(last_lines("a\nb\nc\n\n", 2), "b\nc");
        assert_eq!(last_lines("a", 5), "a");
    }
}
