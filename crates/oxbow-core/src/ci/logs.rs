use super::{
    transport::{Client, Result, numeric},
    *,
};
use std::{io::Read, path::Path};

const WINDOW: usize = 16 * 1024 * 1024;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogWindow {
    pub text: String,
    pub skipped_lines: usize,
    pub truncated: bool,
}

fn read_window(reader: impl Read, limit: usize, active: impl Fn() -> Result<()>) -> Result<LogWindow> {
    let mut reader = reader;
    let mut data = Vec::new();
    let mut buf = vec![0; 64 * 1024];
    let mut skipped_lines = 0;
    let mut truncated = false;
    loop {
        active()?;
        let n = reader.read(&mut buf).map_err(|_| CiError::Offline)?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
        if data.len() > limit {
            let start = (data.len() - limit).max(limit / 8);
            let discard = data[start..]
                .iter()
                .position(|c| *c == b'\n')
                .map_or(start, |i| start + i + 1);
            let discard = if discard == data.len() { start } else { discard };
            skipped_lines += data.drain(..discard).filter(|c| *c == b'\n').count();
            truncated = true;
        }
    }
    Ok(LogWindow {
        text: String::from_utf8_lossy(&data).into_owned(),
        skipped_lines,
        truncated,
    })
}

impl Client {
    fn log_path(&self, key: &JobKey) -> Result<String> {
        if self.target != key.run.target {
            return Err(CiError::Stale);
        }
        let id = numeric(&key.id)?;
        Ok(if self.lab() {
            format!("/jobs/{id}/trace")
        } else {
            format!("/actions/jobs/{id}/logs")
        })
    }
    pub fn log(&self, key: &JobKey) -> Result<LogWindow> {
        let reader = self.download(&self.log_path(key)?)?.into_body().into_reader();
        read_window(reader, WINDOW, || self.active())
    }
    pub fn save_log(&self, key: &JobKey, to: &Path) -> Result<()> {
        self.save(&self.log_path(key)?, to)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tail_preserves_line_numbers() {
        let window = read_window("1\n2\n3\n4\n5\n6\n".as_bytes(), 8, || Ok(())).unwrap();
        assert!(window.truncated);
        assert!(window.text.len() <= 8);
        assert_eq!(window.skipped_lines + window.text.lines().count(), 6);
    }
}
