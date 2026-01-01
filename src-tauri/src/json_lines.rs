use serde::Serialize;

pub(crate) fn json_line(value: &impl Serialize) -> String {
    // Strings, integers, unit enums and string-keyed maps: serialising them cannot fail.
    let mut line = serde_json::to_string(value).expect("a usage line serialises");
    line.push('\n');
    line
}
