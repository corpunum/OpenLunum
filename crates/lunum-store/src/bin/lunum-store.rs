//! lunum-store CLI.
//!   lunum-store <db> put [file.jsonl]   (stdin when no file)
//!   lunum-store <db> get <lfp>
//!   lunum-store <db> lang <bcp47>
//!   lunum-store <db> stats
//! JSONL put line: {"sem":{..}|"<json>","text":"..","lang":"en","extractor":"..","timestamp":123,"source_id":".."}

use lunum_store::{NewRecord, Provenance, Record, Store};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Write};

const MAX_JSONL_LINE_BYTES: usize = 48 * 1024 * 1024;

enum LineRead {
    Eof,
    Line(String),
    TooLong,
    InvalidUtf8,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<LineRead> {
    let mut buf = Vec::new();
    let mut too_long = false;
    loop {
        let avail = reader.fill_buf()?;
        if avail.is_empty() {
            if buf.is_empty() && !too_long {
                return Ok(LineRead::Eof);
            }
            break;
        }
        let nl = avail.iter().position(|&b| b == b'\n');
        let take = nl.map_or(avail.len(), |i| i + 1);
        if !too_long {
            if buf.len() + take > max_bytes {
                too_long = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&avail[..take]);
            }
        }
        reader.consume(take);
        if nl.is_some() {
            break;
        }
    }
    if too_long {
        return Ok(LineRead::TooLong);
    }
    match String::from_utf8(buf) {
        Ok(s) => Ok(LineRead::Line(s)),
        Err(_) => Ok(LineRead::InvalidUtf8),
    }
}

fn write_line(out: &mut impl Write, s: &str) -> Result<bool, String> {
    match writeln!(out, "{s}") {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

fn rec_json(r: &Record) -> Value {
    json!({"lfp": r.lfp, "sem": serde_json::from_str::<Value>(&r.sem).unwrap_or(Value::String(r.sem.clone())),
           "text": r.text, "lang": r.language, "extractor": r.provenance.extractor,
           "timestamp": r.provenance.timestamp, "source_id": r.provenance.source_id})
}

fn parse_line(line: &str) -> Result<NewRecord, String> {
    let v: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string).ok_or(format!("missing string field {k}"));
    let sem = match v.get("sem") {
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.to_string(),
        None => return Err("missing field sem".into()),
    };
    Ok(NewRecord {
        sem,
        text: s("text")?,
        language: s("lang")?,
        provenance: Provenance {
            extractor: s("extractor")?,
            timestamp: v.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
            source_id: s("source_id")?,
        },
    })
}

/// Validate each record individually so one rejected line does not drop the chunk.
fn flush(chunk: &mut Vec<NewRecord>, store: &mut Store, tally: &mut [usize; 3]) {
    let mut ok = Vec::new();
    for r in chunk.drain(..) {
        match lunum_store::validate_record(&r) {
            Ok(_) => ok.push(r),
            Err(err) => {
                tally[2] += 1;
                eprintln!("rejected: {err}");
            }
        }
    }
    if ok.is_empty() {
        return;
    }
    let attempted = ok.len();
    match store.put_batch(ok) {
        Ok(o) => {
            tally[0] += o.inserted;
            tally[1] += o.duplicates;
        }
        Err(err) => {
            tally[2] += attempted;
            eprintln!("batch error: {err}");
        }
    }
}

fn run() -> Result<(), String> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() < 2 {
        return Err("usage: lunum-store <db> put [file] | get <lfp> | lang <tag> | stats".into());
    }
    let e = |x: lunum_store::Error| x.to_string();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    match a[1].as_str() {
        "put" => {
            let mut store = Store::open(&a[0]).map_err(e)?;
            let mut input: Box<dyn BufRead> = match a.get(2) {
                Some(p) => Box::new(BufReader::new(std::fs::File::open(p).map_err(|x| x.to_string())?)),
                None => Box::new(BufReader::new(std::io::stdin())),
            };
            let mut tally = [0usize; 3]; // inserted, duplicates, rejected
            let mut chunk = Vec::new();
            loop {
                match read_bounded_line(&mut input, MAX_JSONL_LINE_BYTES).map_err(|x| x.to_string())? {
                    LineRead::Eof => break,
                    LineRead::TooLong => {
                        tally[2] += 1;
                        eprintln!("bad line: exceeds {MAX_JSONL_LINE_BYTES} byte limit");
                        continue;
                    }
                    LineRead::InvalidUtf8 => {
                        tally[2] += 1;
                        eprintln!("bad line: invalid UTF-8");
                        continue;
                    }
                    LineRead::Line(line) => {
                        if line.trim().is_empty() {
                            continue;
                        }
                        match parse_line(&line) {
                            Ok(r) => chunk.push(r),
                            Err(m) => {
                                tally[2] += 1;
                                eprintln!("bad line: {m}");
                            }
                        }
                        if chunk.len() >= 10_000 {
                            flush(&mut chunk, &mut store, &mut tally);
                        }
                    }
                }
            }
            flush(&mut chunk, &mut store, &mut tally);
            let _ = write_line(
                &mut out,
                &json!({"inserted": tally[0], "duplicates": tally[1], "rejected": tally[2]}).to_string(),
            )?;
        }
        "get" => {
            let store = Store::open(&a[0]).map_err(e)?;
            let lfp = a.get(2).ok_or("get needs <lfp>")?;
            for r in store.get_by_lfp(lfp).map_err(e)? {
                if !write_line(&mut out, &rec_json(&r).to_string())? {
                    break;
                }
            }
        }
        "lang" => {
            let store = Store::open(&a[0]).map_err(e)?;
            let l = a.get(2).ok_or("lang needs <tag>")?;
            let res = store
                .try_for_each_by_language(l, |r| -> Result<(), io::Error> { writeln!(out, "{}", rec_json(&r)) })
                .map_err(e)?;
            if let Err(err) = res {
                if err.kind() != io::ErrorKind::BrokenPipe {
                    return Err(err.to_string());
                }
            }
        }
        "stats" => {
            let s = Store::open(&a[0]).map_err(e)?.stats().map_err(e)?;
            let _ = write_line(
                &mut out,
                &json!({"records": s.records, "distinct_lfps": s.distinct_lfps, "db_bytes": s.db_bytes}).to_string(),
            )?;
        }
        other => return Err(format!("unknown command {other}")),
    }
    Ok(())
}

fn main() {
    if let Err(m) = run() {
        eprintln!("{m}");
        std::process::exit(1);
    }
}
