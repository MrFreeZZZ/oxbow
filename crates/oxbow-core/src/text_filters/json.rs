use super::*;
use serde_json::value::RawValue;
use std::collections::BTreeMap;

// Deserialize only the keys. In particular, never route number tokens through a float.
struct Object<'a>(BTreeMap<String, &'a RawValue>);
impl<'de> Deserialize<'de> for Object<'de> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Object<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> std::result::Result<Self::Value, M::Error> {
                let mut keys = BTreeMap::new();
                while let Some((key, value)) = map.next_entry()? {
                    if keys.insert(key, value).is_some() {
                        return Err(serde::de::Error::custom("Duplicate JSON key"));
                    }
                    if keys.len() > MAX_LINES {
                        return Err(serde::de::Error::custom("Too many JSON keys"));
                    }
                }
                Ok(Object(keys))
            }
        }
        d.deserialize_map(Visitor)
    }
}

fn json_error(e: serde_json::Error) -> Error {
    Error::Git(format!("Invalid JSON: {e}"))
}

fn format_json(value: &RawValue, depth: usize, pretty: bool, out: &mut String, stop: &AtomicBool) -> Result<()> {
    check(stop)?;
    if depth > 64 {
        return Err(Error::Git("JSON nesting exceeds 64 levels.".into()));
    }
    let raw = value.get();
    let indent = "  ".repeat(if pretty { depth } else { 0 });
    let closing = match raw.as_bytes()[0] {
        b'{' => {
            let Object(entries) = serde_json::from_str(raw).map_err(json_error)?;
            append(out, "{")?;
            for (i, (key, child)) in entries.iter().enumerate() {
                if i > 0 {
                    append(out, ",")?;
                }
                if pretty {
                    append(out, "\n")?;
                    append(out, &indent)?;
                    append(out, "  ")?;
                }
                append(out, &serde_json::to_string(key).map_err(json_error)?)?;
                append(out, if pretty { ": " } else { ":" })?;
                format_json(child, depth + 1, pretty, out, stop)?;
            }
            if entries.is_empty() {
                return append(out, "}");
            }
            "}"
        }
        b'[' => {
            let entries: Vec<&RawValue> = serde_json::from_str(raw).map_err(json_error)?;
            append(out, "[")?;
            for (i, child) in entries.iter().enumerate() {
                if i > 0 {
                    append(out, ",")?;
                }
                if pretty {
                    append(out, "\n")?;
                    append(out, &indent)?;
                    append(out, "  ")?;
                }
                format_json(child, depth + 1, pretty, out, stop)?;
            }
            if entries.is_empty() {
                return append(out, "]");
            }
            "]"
        }
        b'"' => {
            let decoded: String = serde_json::from_str(raw).map_err(json_error)?;
            return append(out, &serde_json::to_string(&decoded).map_err(json_error)?);
        }
        _ => return append(out, raw),
    };
    if pretty {
        append(out, "\n")?;
    }
    append(out, &indent)?;
    append(out, closing)
}

// Both sides must parse in the same mode. A log prefix, suffix or line ending is never
// part of an embedded value. JSON Lines stays one record per line.
pub(super) fn normalize(pair: &mut [String; 2], f: &Filters, stop: &AtomicBool) -> Result<bool> {
    if f.original || !(f.json || f.embedded) {
        return Ok(false);
    }
    let document = |s: &String| serde_json::from_str::<&RawValue>(s).is_ok();
    let records = |s: &String| !s.is_empty() && s.lines().all(|l| serde_json::from_str::<&RawValue>(l).is_ok());
    if pair.iter().all(document) {
        if !f.json {
            return Ok(false);
        }
        for text in pair {
            let mut out = String::new();
            format_json(serde_json::from_str(text).map_err(json_error)?, 0, true, &mut out, stop)?;
            *text = out;
        }
        return Ok(true);
    }
    let lines = pair.iter().all(records);
    if lines && !f.json {
        return Ok(false);
    }
    if !lines && f.json && (f.expect_json || pair.iter().any(document)) {
        return Err(Error::Git(
            "Expected complete JSON documents or JSON Lines on both sides.".into(),
        ));
    }
    if !lines && !f.embedded {
        return Ok(false);
    }
    let mut matched = false;
    for text in pair {
        let mut out = String::new();
        for line in text.split_inclusive('\n') {
            check(stop)?;
            let body = line
                .trim_end_matches('\n')
                .strip_suffix('\r')
                .unwrap_or(line.trim_end_matches('\n'));
            if lines {
                format_json(
                    serde_json::from_str(body).map_err(json_error)?,
                    0,
                    false,
                    &mut out,
                    stop,
                )?;
                matched = true;
            } else {
                matched |= embedded(body, &mut out, stop)?;
            }
            append(&mut out, &line[body.len()..])?;
        }
        *text = out;
    }
    Ok(matched)
}

// One pass over unquoted inline containers. Never resume inside a malformed candidate.
// Only accept object/array payloads with surrounding text, not bare JSON records.
fn embedded(mut line: &str, out: &mut String, stop: &AtomicBool) -> Result<bool> {
    let mut found = false;
    let mut quoted = false;
    let mut escaped = false;
    let mut start = None;
    let mut depth = 0;
    let mut offset = 0;
    while let Some(&c) = line.as_bytes().get(offset) {
        let at = offset;
        offset += 1;
        if quoted {
            if escaped {
                escaped = false
            } else if c == b'\\' {
                escaped = true
            } else if c == b'"' {
                quoted = false
            }
            continue;
        }
        match c {
            b'"' => quoted = true,
            b'{' | b'[' => {
                if depth == 0 {
                    start = Some(at)
                }
                depth += 1;
            }
            b'}' | b']' if depth > 0 => {
                depth -= 1;
                if depth != 0 {
                    continue;
                }
                let from = start.take().unwrap();
                let raw = &line[from..offset];
                if !found && line[..from].trim().is_empty() && line[offset..].trim().is_empty() {
                    break;
                }
                if let Ok(value) = serde_json::from_str::<&RawValue>(raw) {
                    append(out, &line[..from])?;
                    format_json(value, 0, false, out, stop)?;
                    found = true;
                    line = &line[offset..];
                    offset = 0;
                }
            }
            _ => {}
        }
    }
    append(out, line)?;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(a: &str, b: &str, json: bool, embedded: bool) -> Result<[String; 2]> {
        let mut texts = [a.to_owned(), b.to_owned()];
        normalize(
            &mut texts,
            &Filters {
                json,
                embedded,
                ..Default::default()
            },
            &AtomicBool::new(false),
        )?;
        Ok(texts)
    }

    #[test]
    fn inline_keeps_surroundings_escapes_arrays_and_number_tokens() {
        let log = r#"INFO payload={ "z":"a  \"}b", "a":[9007199254740993,1e400] } tags=[ {"z":0,"a":1} ] ok"#;
        let expected = r#"INFO payload={"a":[9007199254740993,1e400],"z":"a  \"}b"} tags=[{"a":1,"z":0}] ok"#;
        assert_eq!(pair(log, expected, false, true).unwrap(), [expected, expected]);
        assert_eq!(pair(log, expected, true, false).unwrap(), [log, expected]);
        let changed = log.replace("993", "992").replace(" ok", " failed");
        assert_eq!(
            pair(log, &changed, true, true).unwrap()[1],
            expected.replace("993", "992").replace(" ok", " failed")
        );
        for raw in [
            r#"msg="{\"b\":0,\"a\":1}""#,
            "x {\"broken\":",
            "let x = { z: 1, a: 2 };",
        ] {
            assert_eq!(pair(raw, raw, false, true).unwrap()[0], raw);
        }
        assert!(pair("x {\"a\":1,\"a\":2}", log, false, true).is_err());
    }

    #[test]
    fn records_keep_order_and_do_not_mix_modes() {
        let a = "{\"b\":1,\"a\":2}\r\n[3, 4]\r\n";
        let b = "{\"a\":2,\"b\":1}\r\n[3,4]\r\n";
        assert_eq!(pair(a, b, true, true).unwrap(), [b, b]);
        assert_eq!(pair(a, b, false, true).unwrap(), [a, b]);
        assert_eq!(pair(a, "[3,4]\n{}", true, false).unwrap()[1], "[3,4]\n{}");
        assert!(pair("{}", "{\"b\":1", true, true).is_err());
        assert!(pair(a, "{}\n{\"a\":1,\"a\":2}", true, true).is_err());
    }
}
