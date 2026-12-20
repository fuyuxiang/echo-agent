use std::{fs, io, path::Path, time::Duration};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};

use super::ChatUpdate;

fn error(cause: impl std::fmt::Display) -> String {
    format!("Echo 消息历史暂不可用：{cause}")
}

pub(super) fn open(path: &Path, create: bool) -> Result<Option<Connection>, String> {
    let parent = path.parent().ok_or_else(|| error("历史记录目录无效"))?;
    let name = path
        .file_name()
        .ok_or_else(|| error("历史记录文件名无效"))?;
    let path = parent.canonicalize().map_err(error)?.join(name);
    match fs::symlink_metadata(&path) {
        Err(cause) if cause.kind() == io::ErrorKind::NotFound && !create => return Ok(None),
        Err(cause) if cause.kind() != io::ErrorKind::NotFound => return Err(error(cause)),
        Ok(metadata)
            if !metadata.is_file() || crate::paths::is_link_or_reparse_point(&metadata) =>
        {
            return Err(error("历史记录路径无效"));
        }
        _ => {}
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let connection = Connection::open_with_flags(&path, flags).map_err(error)?;
    connection
        .busy_timeout(Duration::from_secs(3))
        .map_err(error)?;
    if create {
        crate::paths::harden_private_file(&path)?;
    }
    connection
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS chat_updates (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL,
                at TEXT NOT NULL,
                is_read INTEGER NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS chat_updates_session_time ON chat_updates(session_id, at);",
        )
        .map_err(error)?;
    Ok(Some(connection))
}

pub(super) fn save(connection: &mut Connection, entries: &[ChatUpdate]) -> Result<(), String> {
    let tx = connection.transaction().map_err(error)?;
    for entry in entries {
        let payload = serde_json::to_string(entry).map_err(error)?;
        tx.execute(
            "INSERT INTO chat_updates (id, session_id, at, is_read, payload) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET is_read = MAX(chat_updates.is_read, excluded.is_read)",
            params![entry.id, entry.session_id, entry.at, entry.read, payload],
        ).map_err(error)?;
    }
    tx.commit().map_err(error)
}

fn decode(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatUpdate> {
    let payload: String = row.get(0)?;
    let mut entry: ChatUpdate = serde_json::from_str(&payload).map_err(|cause| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(cause))
    })?;
    entry.read = row.get(1)?;
    Ok(entry)
}

pub(super) fn find(connection: &Connection, id: &str) -> Result<Option<ChatUpdate>, String> {
    connection
        .query_row(
            "SELECT payload, is_read FROM chat_updates WHERE id = ?1",
            [id],
            decode,
        )
        .optional()
        .map_err(error)
}

pub(super) fn list(
    connection: &Connection,
    session_id: &str,
    limit: i64,
) -> Result<Vec<ChatUpdate>, String> {
    let mut query = connection.prepare(
        "SELECT payload, is_read FROM chat_updates WHERE session_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2",
    ).map_err(error)?;
    let entries = query
        .query_map(params![session_id, limit], decode)
        .map_err(error)?;
    let mut entries = entries.collect::<Result<Vec<_>, _>>().map_err(error)?;
    entries.reverse();
    Ok(entries)
}

pub(super) fn mark_read(connection: &Connection, session_id: &str) -> Result<(), String> {
    connection
        .execute(
            "UPDATE chat_updates SET is_read = 1 WHERE session_id = ?1 AND is_read = 0",
            [session_id],
        )
        .map_err(error)?;
    Ok(())
}

pub(super) fn unread_ids(connection: &Connection, session_id: &str) -> Result<Vec<String>, String> {
    let mut query = connection
        .prepare("SELECT id FROM chat_updates WHERE session_id = ?1 AND is_read = 0")
        .map_err(error)?;
    let ids = query
        .query_map([session_id], |row| row.get(0))
        .map_err(error)?;
    ids.collect::<Result<Vec<_>, _>>().map_err(error)
}
