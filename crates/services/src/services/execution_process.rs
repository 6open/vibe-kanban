use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{IsTerminal, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result};
use db::{
    DBService,
    models::{
        coding_agent_turn::CodingAgentTurn, execution_process::ExecutionProcess,
        execution_process_logs::ExecutionProcessLogs,
    },
};
use futures::{StreamExt, TryStreamExt};
use indicatif::{ProgressBar, ProgressStyle};
use sqlx::SqlitePool;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::RwLock,
    task::JoinHandle,
};
use utils::{
    assets::prod_asset_dir_path,
    execution_logs::{
        ExecutionLogWriter, process_log_file_path, process_log_file_path_in_root,
        read_execution_log_file,
    },
    log_msg::LogMsg,
    msg_store::MsgStore,
    text::truncate_to_char_boundary,
};
use uuid::Uuid;

const MIB: u64 = 1024 * 1024;
const DEFAULT_SESSION_COMPRESSION_MAX_FILE_MB: u64 = 64;
const DEFAULT_SESSION_COMPRESSION_KEEP_RECENT_MB: u64 = 12;
const DEFAULT_SESSION_COMPRESSION_MAX_KEY_EVENTS: usize = 120;
const MAX_KEY_EVENT_CHARS: usize = 320;
const MAX_SUMMARY_HINT_CHARS: usize = 1200;
const MAX_TEXT_PARTS: usize = 2;
const KEYWORDS: [&str; 18] = [
    "error",
    "failed",
    "failure",
    "panic",
    "exception",
    "warning",
    "warn",
    "timeout",
    "killed",
    "success",
    "completed",
    "done",
    "commit",
    "merge",
    "build",
    "test",
    "lint",
    "summary",
];

#[derive(Debug, Clone, Copy)]
struct SessionLogCompressionConfig {
    enabled: bool,
    max_file_bytes: u64,
    keep_recent_bytes: u64,
    max_key_events: usize,
}

impl SessionLogCompressionConfig {
    fn from_env() -> Self {
        let enabled = env_bool_with_default("VK_SESSION_COMPRESSION_ENABLED", true);
        let max_file_mb = env_u64_with_default(
            "VK_SESSION_COMPRESSION_MAX_FILE_MB",
            DEFAULT_SESSION_COMPRESSION_MAX_FILE_MB,
        )
        .max(1);
        let keep_recent_mb = env_u64_with_default(
            "VK_SESSION_COMPRESSION_KEEP_TAIL_MB",
            DEFAULT_SESSION_COMPRESSION_KEEP_RECENT_MB,
        )
        .max(1);
        let max_key_events = env_usize_with_default(
            "VK_SESSION_COMPRESSION_MAX_KEY_EVENTS",
            DEFAULT_SESSION_COMPRESSION_MAX_KEY_EVENTS,
        )
        .max(10);

        let max_file_bytes = max_file_mb.saturating_mul(MIB);
        let keep_recent_bytes = keep_recent_mb.saturating_mul(MIB).min(max_file_bytes);

        Self {
            enabled,
            max_file_bytes,
            keep_recent_bytes,
            max_key_events,
        }
    }
}

pub async fn migrate_execution_logs_to_files() -> Result<()> {
    let pool = DBService::new_migration_pool()
        .await
        .map_err(|e| anyhow::anyhow!("Migration DB pool error: {}", e))?;

    if !ExecutionProcessLogs::has_any(&pool).await? {
        return Ok(());
    }

    let is_tty = std::io::stderr().is_terminal();
    if is_tty {
        let _ = writeln!(
            std::io::stderr(),
            "Performing one time database migration to move logs from SQLite to flat file to improve performance, data remains local, may take a few minutes, please don't exit while this process is running..."
        );
    }

    let pb = if is_tty {
        Some(new_spinner("Migrating"))
    } else {
        None
    };

    let total_processes = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let count_task = {
        let pool = pool.clone();
        let pb = pb.clone();
        let total_processes = total_processes.clone();
        tokio::spawn(async move {
            if let Ok(count) = ExecutionProcessLogs::count_distinct_processes(&pool).await {
                total_processes.store(count as usize, std::sync::atomic::Ordering::Relaxed);
                if let Some(pb) = pb {
                    pb.set_length(count as u64);
                    pb.set_style(
                        ProgressStyle::default_bar()
                            .template("{bar:36.yellow} {percent:>3}% {msg:<12.dim}")
                            .unwrap_or_else(|_| ProgressStyle::default_bar())
                            .progress_chars("■⬝"),
                    );
                }
            }
        })
    };

    let completed = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    ExecutionProcessLogs::stream_distinct_processes(&pool)
        .map_err(anyhow::Error::from)
        .map(|res| {
            let pool = pool.clone();
            let pb = pb.clone();
            let completed = completed.clone();
            let total_processes = total_processes.clone();
            async move {
                let p = res?;

                let path = process_log_file_path(p.session_id, p.execution_id);
                if path.exists() {
                    if let Some(pb) = &pb {
                        pb.inc(1);
                    }
                    return Ok::<(), anyhow::Error>(());
                }

                if let Some(parent) = path.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }

                let temp_path = path.with_extension("jsonl.tmp");
                let mut file = tokio::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&temp_path)
                    .await?;

                let mut logs_stream =
                    ExecutionProcessLogs::stream_log_lines_by_execution_id(&pool, &p.execution_id);
                let mut has_logs = false;
                while let Some(log_res) = logs_stream.next().await {
                    let log = log_res?;
                    has_logs = true;
                    let mut line = log;
                    if !line.ends_with('\n') {
                        line.push('\n');
                    }
                    file.write_all(line.as_bytes()).await?;
                }

                if !has_logs {
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    if let Some(pb) = &pb {
                        pb.inc(1);
                    }
                    return Ok::<(), anyhow::Error>(());
                }

                file.sync_all().await?;
                tokio::fs::rename(temp_path, path).await?;

                let c = completed.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;

                if let Some(pb) = &pb {
                    pb.inc(1);
                } else if c.is_multiple_of(100) {
                    let t = total_processes.load(std::sync::atomic::Ordering::Relaxed);
                    let _ = writeln!(
                        std::io::stderr(),
                        "sqlite-migration:{}",
                        if t > 0 {
                            (c * 100 / t).to_string()
                        } else {
                            "?".to_string()
                        }
                    );
                }

                Ok::<(), anyhow::Error>(())
            }
        })
        .buffer_unordered(64)
        .try_collect::<Vec<_>>()
        .await?;

    let _ = count_task.await;

    if let Some(pb) = pb {
        pb.finish_and_clear();
    } else {
        let _ = writeln!(std::io::stderr(), "sqlite-migration:done");
    }

    let vacuum_pb = if is_tty {
        Some(new_spinner("Compacting"))
    } else {
        let _ = writeln!(std::io::stderr(), "Compacting database...");
        None
    };

    ExecutionProcessLogs::delete_all(&pool).await?;
    sqlx::query("VACUUM").execute(&pool).await?;

    if let Some(pb) = vacuum_pb {
        pb.finish_and_clear();
    }

    let _ = writeln!(std::io::stderr(), "Database migration complete.");

    pool.close().await;

    Ok(())
}

pub async fn remove_session_process_logs(session_id: Uuid) -> Result<()> {
    let dir = utils::execution_logs::process_logs_session_dir(session_id);
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            Err(e).with_context(|| format!("remove session process logs at {}", dir.display()))
        }
    }
}

pub async fn load_raw_log_messages(pool: &SqlitePool, execution_id: Uuid) -> Option<Vec<LogMsg>> {
    if let Some(jsonl) = read_execution_logs_for_execution(pool, execution_id)
        .await
        .inspect_err(|e| {
            tracing::warn!(
                "Failed to read execution log file for execution {}: {:#}",
                execution_id,
                e
            );
        })
        .ok()
        .flatten()
    {
        let messages = utils::execution_logs::parse_log_jsonl_lossy(execution_id, &jsonl);
        if !messages.is_empty() {
            return Some(messages);
        }
    }

    let db_log_records = match ExecutionProcessLogs::find_by_execution_id(pool, execution_id).await
    {
        Ok(records) if !records.is_empty() => records,
        Ok(_) => return None,
        Err(e) => {
            tracing::error!(
                "Failed to fetch DB logs for execution {}: {}",
                execution_id,
                e
            );
            return None;
        }
    };

    match ExecutionProcessLogs::parse_logs(&db_log_records) {
        Ok(msgs) => Some(msgs),
        Err(e) => {
            tracing::error!(
                "Failed to parse DB logs for execution {}: {}",
                execution_id,
                e
            );
            None
        }
    }
}

pub async fn append_log_message(session_id: Uuid, execution_id: Uuid, msg: &LogMsg) -> Result<()> {
    let mut log_writer = ExecutionLogWriter::new_for_execution(session_id, execution_id)
        .await
        .with_context(|| format!("create log writer for execution {}", execution_id))?;
    let json_line = serde_json::to_string(msg)
        .with_context(|| format!("serialize log message for execution {}", execution_id))?;
    let mut json_line_with_newline = json_line;
    json_line_with_newline.push('\n');
    log_writer
        .append_jsonl_line(&json_line_with_newline)
        .await
        .with_context(|| format!("append log message for execution {}", execution_id))?;
    Ok(())
}

pub fn spawn_stream_raw_logs_to_storage(
    msg_stores: Arc<RwLock<HashMap<Uuid, Arc<MsgStore>>>>,
    db: DBService,
    execution_id: Uuid,
    session_id: Uuid,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let compression_config = SessionLogCompressionConfig::from_env();
        let mut log_writer =
            match ExecutionLogWriter::new_for_execution(session_id, execution_id).await {
                Ok(w) => w,
                Err(e) => {
                    tracing::error!(
                        "Failed to create log file writer for execution {}: {}",
                        execution_id,
                        e
                    );
                    return;
                }
            };

        let store = {
            let map = msg_stores.read().await;
            map.get(&execution_id).cloned()
        };

        if let Some(store) = store {
            let mut stream = store.history_plus_stream();

            while let Some(Ok(msg)) = stream.next().await {
                match &msg {
                    LogMsg::Stdout(_) | LogMsg::Stderr(_) => match serde_json::to_string(&msg) {
                        Ok(jsonl_line) => {
                            let mut jsonl_line_with_newline = jsonl_line;
                            jsonl_line_with_newline.push('\n');

                            if let Err(e) =
                                log_writer.append_jsonl_line(&jsonl_line_with_newline).await
                            {
                                tracing::error!(
                                    "Failed to append log line for execution {}: {}",
                                    execution_id,
                                    e
                                );
                            }
                        }
                        Err(e) => {
                            tracing::error!(
                                "Failed to serialize log message for execution {}: {}",
                                execution_id,
                                e
                            );
                        }
                    },
                    LogMsg::SessionId(agent_session_id) => {
                        if let Err(e) = CodingAgentTurn::update_agent_session_id(
                            &db.pool,
                            execution_id,
                            agent_session_id,
                        )
                        .await
                        {
                            tracing::error!(
                                "Failed to update agent_session_id {} for execution process {}: {}",
                                agent_session_id,
                                execution_id,
                                e
                            );
                        }
                    }
                    LogMsg::MessageId(agent_message_id) => {
                        if let Err(e) = CodingAgentTurn::update_agent_message_id(
                            &db.pool,
                            execution_id,
                            agent_message_id,
                        )
                        .await
                        {
                            tracing::error!(
                                "Failed to update agent_message_id {} for execution process {}: {}",
                                agent_message_id,
                                execution_id,
                                e
                            );
                        }
                    }
                    LogMsg::Finished => {
                        break;
                    }
                    LogMsg::JsonPatch(_) | LogMsg::Ready => continue,
                }
            }
        }

        if compression_config.enabled {
            let path = process_log_file_path(session_id, execution_id);
            let summary_hint = fetch_execution_summary(&db.pool, execution_id).await;
            match maybe_auto_compact_log_file(&path, compression_config, summary_hint.as_deref())
                .await
            {
                Ok(Some((original_size, compacted_size))) => {
                    tracing::info!(
                        execution_id = %execution_id,
                        original_size_bytes = original_size,
                        compacted_size_bytes = compacted_size,
                        "Auto-compacted execution log file"
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(
                        execution_id = %execution_id,
                        error = %error,
                        "Failed to auto-compact execution log file"
                    );
                }
            }
        }
    })
}

async fn read_execution_logs_for_execution(
    pool: &SqlitePool,
    execution_id: Uuid,
) -> Result<Option<String>> {
    let session_id = if let Some(process) = ExecutionProcess::find_by_id(pool, execution_id).await?
    {
        process.session_id
    } else {
        return Ok(None);
    };
    let path = process_log_file_path(session_id, execution_id);

    match tokio::fs::metadata(&path).await {
        Ok(_) => Ok(Some(
            read_execution_log_file_with_auto_compression(&path)
                .await
                .with_context(|| format!("read execution log file for execution {execution_id}"))?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if cfg!(debug_assertions) {
                // Convenience for local development with a clone of a prod db. Read only access to prod logs.
                let prod_path =
                    process_log_file_path_in_root(&prod_asset_dir_path(), session_id, execution_id);
                match read_execution_log_file(&prod_path).await {
                    Ok(contents) => return Ok(Some(contents)),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        return Err(err).with_context(|| {
                            format!(
                                "read execution log file for execution {execution_id} from {}",
                                prod_path.display()
                            )
                        });
                    }
                }
            }
            Ok(None)
        }
        Err(e) => Err(e).with_context(|| {
            format!(
                "check execution log file exists for execution {execution_id} at {}",
                path.display()
            )
        }),
    }
}

async fn read_execution_log_file_with_auto_compression(path: &Path) -> Result<String> {
    let config = SessionLogCompressionConfig::from_env();
    if !config.enabled {
        return Ok(read_execution_log_file(path).await?);
    }

    match maybe_auto_compact_log_file(path, config, None).await {
        Ok(Some((original_size, compacted_size))) => {
            tracing::info!(
                path = %path.display(),
                original_size_bytes = original_size,
                compacted_size_bytes = compacted_size,
                "Auto-compacted oversized execution log before loading"
            );
        }
        Ok(None) => {}
        Err(error) => {
            tracing::warn!(
                path = %path.display(),
                error = %error,
                "Auto-compaction failed, falling back to direct read"
            );
        }
    }

    Ok(read_execution_log_file(path).await?)
}

async fn maybe_auto_compact_log_file(
    path: &Path,
    config: SessionLogCompressionConfig,
    summary_hint: Option<&str>,
) -> Result<Option<(u64, u64)>> {
    if !config.enabled {
        return Ok(None);
    }

    let metadata = match tokio::fs::metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("read metadata {}", path.display()));
        }
    };

    let original_size = metadata.len();
    if original_size <= config.max_file_bytes {
        return Ok(None);
    }

    let compacted_bytes =
        build_compacted_log_bytes(path, original_size, config, summary_hint).await?;
    let compacted_size = compacted_bytes.len() as u64;

    write_file_atomically(path, &compacted_bytes).await?;

    Ok(Some((original_size, compacted_size)))
}

async fn build_compacted_log_bytes(
    path: &Path,
    original_size: u64,
    config: SessionLogCompressionConfig,
    summary_hint: Option<&str>,
) -> Result<Vec<u8>> {
    let file = tokio::fs::File::open(path)
        .await
        .with_context(|| format!("open {}", path.display()))?;
    let mut reader = BufReader::new(file).lines();

    let mut total_lines = 0_usize;
    let mut stdout_lines = 0_usize;
    let mut stderr_lines = 0_usize;
    let mut parse_failures = 0_usize;
    let mut recent_lines = VecDeque::<String>::new();
    let mut recent_bytes = 0_usize;
    let mut key_events = Vec::<String>::new();
    let mut key_seen = HashSet::<String>::new();

    while let Some(mut line) = reader
        .next_line()
        .await
        .with_context(|| format!("read line {}", path.display()))?
    {
        total_lines = total_lines.saturating_add(1);
        line.push('\n');

        match serde_json::from_str::<LogMsg>(line.trim_end()) {
            Ok(LogMsg::Stdout(text)) => {
                stdout_lines = stdout_lines.saturating_add(1);
                maybe_collect_key_event(
                    &text,
                    "stdout",
                    false,
                    &mut key_events,
                    &mut key_seen,
                    config.max_key_events,
                );
            }
            Ok(LogMsg::Stderr(text)) => {
                stderr_lines = stderr_lines.saturating_add(1);
                maybe_collect_key_event(
                    &text,
                    "stderr",
                    true,
                    &mut key_events,
                    &mut key_seen,
                    config.max_key_events,
                );
            }
            Ok(_) => {}
            Err(_) => {
                parse_failures = parse_failures.saturating_add(1);
                maybe_collect_key_event(
                    line.trim_end(),
                    "raw",
                    false,
                    &mut key_events,
                    &mut key_seen,
                    config.max_key_events,
                );
            }
        }

        recent_bytes = recent_bytes.saturating_add(line.len());
        recent_lines.push_back(line);
        while recent_bytes > config.keep_recent_bytes as usize {
            if let Some(front) = recent_lines.pop_front() {
                recent_bytes = recent_bytes.saturating_sub(front.len());
            } else {
                break;
            }
        }
    }

    let removed_bytes = original_size.saturating_sub(recent_bytes as u64);
    let mut compacted = Vec::<u8>::new();

    append_compaction_line(
        &mut compacted,
        LogMsg::Stderr(format!(
            "[vibe-kanban] Auto session compression reduced logs by {removed_bytes} bytes. \
             Preserved {} recent chunks and extracted {} key events.",
            recent_lines.len(),
            key_events.len()
        )),
    )?;

    append_compaction_line(
        &mut compacted,
        LogMsg::Stderr(format!(
            "[vibe-kanban] Source stats: total_chunks={total_lines}, stdout_chunks={stdout_lines}, \
             stderr_chunks={stderr_lines}, parse_failures={parse_failures}."
        )),
    )?;

    if let Some(summary_hint) = summary_hint.and_then(clean_and_truncate_text) {
        append_compaction_line(
            &mut compacted,
            LogMsg::Stdout(format!("[vibe-kanban] Assistant summary: {summary_hint}")),
        )?;
    }

    if !key_events.is_empty() {
        append_compaction_line(
            &mut compacted,
            LogMsg::Stdout("[vibe-kanban] Key events from earlier logs:".to_string()),
        )?;
        for event in &key_events {
            append_compaction_line(&mut compacted, LogMsg::Stdout(format!("• {event}")))?;
        }
    }

    append_compaction_line(
        &mut compacted,
        LogMsg::Stdout(
            "[vibe-kanban] Recent raw logs preserved below (most recent context).".to_string(),
        ),
    )?;

    for recent in recent_lines {
        compacted.extend_from_slice(recent.as_bytes());
    }

    Ok(compacted)
}

async fn write_file_atomically(path: &Path, content: &[u8]) -> Result<()> {
    let tmp_path = compact_temp_path(path);
    tokio::fs::write(&tmp_path, content)
        .await
        .with_context(|| format!("write temp file {}", tmp_path.display()))?;

    if let Err(error) = tokio::fs::rename(&tmp_path, path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(error)
            .with_context(|| format!("replace {} with compacted content", path.display()));
    }

    Ok(())
}

fn compact_temp_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("execution-log.jsonl");
    let tmp_name = format!("{file_name}.compact.tmp");
    path.with_file_name(tmp_name)
}

fn maybe_collect_key_event(
    text: &str,
    source: &str,
    is_stderr: bool,
    key_events: &mut Vec<String>,
    key_seen: &mut HashSet<String>,
    max_key_events: usize,
) {
    let Some(snippet) = clean_and_truncate_text(text) else {
        return;
    };

    let lowered = snippet.to_ascii_lowercase();
    let has_keyword = KEYWORDS.iter().any(|keyword| lowered.contains(keyword))
        || lowered.starts_with("$ ")
        || lowered.starts_with("> ");

    if !is_stderr && !has_keyword {
        return;
    }

    let event = format!("[{source}] {snippet}");
    if !key_seen.insert(event.clone()) {
        return;
    }

    key_events.push(event);
    if key_events.len() > max_key_events
        && let Some(removed) = key_events.first().cloned()
    {
        key_events.remove(0);
        key_seen.remove(&removed);
    }
}

fn clean_and_truncate_text(text: &str) -> Option<String> {
    let mut parts = Vec::with_capacity(MAX_TEXT_PARTS);
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            parts.push(collapsed);
        }
        if parts.len() >= MAX_TEXT_PARTS {
            break;
        }
    }

    if parts.is_empty() {
        return None;
    }

    let joined = parts.join(" | ");
    let max_chars = MAX_KEY_EVENT_CHARS.max(1);
    if joined.len() > max_chars {
        let truncated = truncate_to_char_boundary(&joined, max_chars);
        return Some(format!("{truncated}..."));
    }

    Some(joined)
}

fn append_compaction_line(compacted: &mut Vec<u8>, msg: LogMsg) -> Result<()> {
    let mut line = serde_json::to_string(&msg).context("serialize semantic compression message")?;
    line.push('\n');
    compacted.extend_from_slice(line.as_bytes());
    Ok(())
}

async fn fetch_execution_summary(pool: &SqlitePool, execution_id: Uuid) -> Option<String> {
    let turn = CodingAgentTurn::find_by_execution_process_id(pool, execution_id)
        .await
        .ok()
        .flatten()?;
    let summary = turn.summary?;
    if summary.trim().is_empty() {
        return None;
    }

    if summary.len() > MAX_SUMMARY_HINT_CHARS {
        let truncated = truncate_to_char_boundary(&summary, MAX_SUMMARY_HINT_CHARS);
        return Some(format!("{truncated}..."));
    }

    Some(summary)
}

fn env_bool_with_default(key: &str, default: bool) -> bool {
    std::env::var(key)
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(default)
}

fn env_u64_with_default(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

fn env_usize_with_default(key: &str, default: usize) -> usize {
    std::env::var(key)
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(default)
}

fn new_spinner(message: &'static str) -> ProgressBar {
    let pb = ProgressBar::new_spinner();
    pb.set_style(
        ProgressStyle::default_spinner()
            .template("{spinner:.yellow} {msg:<12.dim}")
            .unwrap_or_else(|_| ProgressStyle::default_spinner())
            .tick_chars("⠁⠂⠄⡀⢀⠠⠐⠈ "),
    );
    pb.set_message(message);
    pb.enable_steady_tick(std::time::Duration::from_millis(100));
    pb
}
