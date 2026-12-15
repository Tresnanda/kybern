//! `${NAME}` and `${NAME:-default}` as in Claude Code's `.mcp.json`, and `${env:NAME}` as in Cursor's
//! (T3's `mcpEnvironmentReferences`). Resolved when a session starts, from the environment Kybern runs in.

/// One reference found in a value: where it is, the variable, and its default.
struct Reference<'a> {
    start: usize,
    end: usize,
    name: &'a str,
    fallback: Option<&'a str>,
}

/// The references in `value`, in order. Text that only looks like the start of one is left as it is.
fn references(value: &str) -> Vec<Reference<'_>> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(offset) = value[from..].find("${") {
        let start = from + offset;
        let rest = &value[start + 2..];
        let body = rest.strip_prefix("env:").unwrap_or(rest);
        let name_len = body
            .char_indices()
            .take_while(
                |(index, ch)| if *index == 0 { ch.is_ascii_alphabetic() || *ch == '_' } else { ch.is_ascii_alphanumeric() || *ch == '_' },
            )
            .count();
        if name_len == 0 {
            from = start + 2;
            continue;
        }
        let name = &body[..name_len];
        let after = &body[name_len..];
        let (fallback, tail) = match after.strip_prefix(":-") {
            Some(default) => match default.find('}') {
                Some(close) => (Some(&default[..close]), &default[close..]),
                None => {
                    from = start + 2;
                    continue;
                }
            },
            None => (None, after),
        };
        if !tail.starts_with('}') {
            from = start + 2;
            continue;
        }
        let end = value.len() - tail.len() + 1;
        found.push(Reference { start, end, name, fallback });
        from = end;
    }
    found
}

/// `value` with each reference replaced by its variable. A variable that isn't set, without a default,
/// goes into `missing` and expands to nothing; the caller leaves the server out. As in a shell, a
/// default also stands in for an empty variable.
pub fn expand(value: &str, lookup: &dyn Fn(&str) -> Option<String>, missing: &mut Vec<String>) -> String {
    let found = references(value);
    if found.is_empty() {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    let mut last = 0;
    for reference in found {
        out.push_str(&value[last..reference.start]);
        let variable = lookup(reference.name);
        match reference.fallback {
            Some(fallback) => out.push_str(variable.as_deref().filter(|value| !value.is_empty()).unwrap_or(fallback)),
            None => match variable {
                Some(variable) => out.push_str(&variable),
                None => {
                    if !missing.iter().any(|name| name == reference.name) {
                        missing.push(reference.name.to_string());
                    }
                }
            },
        }
        last = reference.end;
    }
    out.push_str(&value[last..]);
    out
}

/// The variables `value` names, in order, each once.
pub fn reference_names(value: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for reference in references(value) {
        if !names.iter().any(|name| name == reference.name) {
            names.push(reference.name.to_string());
        }
    }
    names
}

/// `value` with every reference to `name` replaced by `with`, or `None` when it names no such variable. A value
/// the user typed for a proposed server's `${NAME}` takes the reference's place; other references stay.
pub fn fill(value: &str, name: &str, with: &str) -> Option<String> {
    let found: Vec<Reference> = references(value).into_iter().filter(|reference| reference.name == name).collect();
    if found.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(value.len() + with.len());
    let mut last = 0;
    for reference in found {
        out.push_str(&value[last..reference.start]);
        out.push_str(with);
        last = reference.end;
    }
    out.push_str(&value[last..]);
    Some(out)
}

/// Whether `value` is only a reference, alone or after an auth scheme (`Bearer ${TOKEN}`). An import keeps
/// such a value; anything else (a written key, or a default that could hold one) is asked for again.
pub fn is_plain_reference(value: &str) -> bool {
    let rest = ["Bearer ", "Basic ", "Token "].iter().find_map(|scheme| value.strip_prefix(scheme)).unwrap_or(value);
    let found = references(rest);
    matches!(found.as_slice(), [only] if only.start == 0 && only.end == rest.len() && only.fallback.is_none())
}

/// Whether `value` is `template` with each reference filled in, one name always the same text (T3's
/// `fillsTemplate`): settings keep references, routes keep what a session expanded.
pub fn fills_template(template: &str, value: &str) -> bool {
    let found = references(template);
    if found.is_empty() {
        return template == value;
    }
    // Literal pieces between references, then a backtracking match where a repeated name must repeat its text.
    let mut pieces: Vec<&str> = Vec::new();
    let mut names: Vec<&str> = Vec::new();
    let mut last = 0;
    for reference in &found {
        pieces.push(&template[last..reference.start]);
        names.push(reference.name);
        last = reference.end;
    }
    pieces.push(&template[last..]);
    fn matches<'a>(pieces: &[&str], names: &[&'a str], value: &str, bound: &mut Vec<(&'a str, String)>) -> bool {
        let Some(rest) = value.strip_prefix(pieces[0]) else { return false };
        if names.is_empty() {
            return rest.is_empty();
        }
        let name = names[0];
        if let Some((_, text)) = bound.iter().find(|(bound_name, _)| *bound_name == name) {
            let text = text.clone();
            return rest.strip_prefix(text.as_str()).is_some_and(|after| matches(&pieces[1..], &names[1..], after, bound));
        }
        let mut ends: Vec<usize> = rest.char_indices().map(|(index, _)| index).collect();
        ends.push(rest.len());
        for end in ends {
            bound.push((name, rest[..end].to_string()));
            if matches(&pieces[1..], &names[1..], &rest[end..], bound) {
                return true;
            }
            bound.pop();
        }
        false
    }
    matches(&pieces, &names, value, &mut Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str) -> Option<String> {
        match name {
            "TOKEN" => Some("t0k".into()),
            "EMPTY" => Some(String::new()),
            _ => None,
        }
    }

    #[test]
    fn expands_every_form_and_names_the_missing() {
        let mut missing = Vec::new();
        assert_eq!(expand("Bearer ${TOKEN}", &env, &mut missing), "Bearer t0k");
        assert_eq!(expand("${env:TOKEN}/${UNSET:-fallback}/${EMPTY:-d}", &env, &mut missing), "t0k/fallback/d");
        assert!(missing.is_empty());
        assert_eq!(expand("a ${UNSET} b ${UNSET}", &env, &mut missing), "a  b ");
        assert_eq!(missing, vec!["UNSET".to_string()]);
        assert_eq!(expand("$TOKEN ${ not one } ${1X}", &env, &mut Vec::new()), "$TOKEN ${ not one } ${1X}");
    }

    #[test]
    fn plain_references_are_kept_on_import() {
        assert!(is_plain_reference("${GITHUB_TOKEN}"));
        assert!(is_plain_reference("Bearer ${env:GITHUB_TOKEN}"));
        assert!(!is_plain_reference("${TOKEN:-sk-live-123}"));
        assert!(!is_plain_reference("sk-live-123"));
        assert!(!is_plain_reference("Bearer ${A}${B}"));
    }

    #[test]
    fn fill_replaces_only_the_named_variable() {
        assert_eq!(fill("Bearer ${TOKEN}", "TOKEN", "abc").as_deref(), Some("Bearer abc"));
        assert_eq!(fill("${env:TOKEN}:${OTHER}:${TOKEN}", "TOKEN", "abc").as_deref(), Some("abc:${OTHER}:abc"));
        assert_eq!(fill("Bearer ${OTHER}", "TOKEN", "abc"), None);
        assert_eq!(fill("plain", "TOKEN", "abc"), None);
    }

    #[test]
    fn a_route_matches_its_template_only_with_consistent_values() {
        assert!(fills_template("Bearer ${TOKEN}", "Bearer abc"));
        assert!(fills_template("https://x/${A}/${A}", "https://x/1/1"));
        assert!(!fills_template("https://x/${A}/${A}", "https://x/1/2"));
        assert!(!fills_template("Bearer ${TOKEN}", "Basic abc"));
        assert!(fills_template("plain", "plain"));
    }
}
