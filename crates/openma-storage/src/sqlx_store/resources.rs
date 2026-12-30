//! Pure Kernel Skills, Content-Addressed Files, Memory Stores & Versioned Memory CAS/Redaction.

macro_rules! impl_sqlx_resource_methods {
    ($struct_name:ident, $dialect:expr) => {
        impl $struct_name {
            pub(super) async fn r_upsert_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                name: &str,
                blob_key: &str,
                sha256: &str,
                now_ms: i64,
            ) -> Result<(SkillRecord, SkillVersionRecord), StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let sel_sql = format!(
                    "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms \
                     FROM skills WHERE workspace_id = {p1} AND skill_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let existing = sqlx::query(&sel_sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                let (skill, next_version) = match existing {
                    Some(row) => {
                        let cur_ver: i64 = row.try_get("latest_version").map_err(map_db_err)?;
                        let created_at: i64 = row.try_get("created_at_ms").map_err(map_db_err)?;
                        let next_ver = cur_ver + 1;
                        let upd_sql = format!(
                            "UPDATE skills SET name = {p1}, latest_version = {p2}, updated_at_ms = {p3} \
                             WHERE workspace_id = {p4} AND skill_id = {p5} AND latest_version = {p6}",
                            p1 = p(d, 1),
                            p2 = p(d, 2),
                            p3 = p(d, 3),
                            p4 = p(d, 4),
                            p5 = p(d, 5),
                            p6 = p(d, 6),
                        );
                        let r = sqlx::query(&upd_sql)
                            .bind(name)
                            .bind(next_ver)
                            .bind(now_ms)
                            .bind(workspace_id)
                            .bind(skill_id)
                            .bind(cur_ver)
                            .execute(&mut *tx)
                            .await
                            .map_err(map_db_err)?;
                        if r.rows_affected() != 1 {
                            tx.rollback().await.map_err(map_db_err)?;
                            return Err(StorageError::CasConflict {
                                entity: "skills",
                                detail: format!("concurrent skill version bump on {skill_id}"),
                            });
                        }
                        (
                            SkillRecord {
                                workspace_id: workspace_id.to_string(),
                                skill_id: skill_id.to_string(),
                                name: name.to_string(),
                                latest_version: next_ver as u64,
                                created_at_ms: created_at,
                                updated_at_ms: now_ms,
                            },
                            next_ver as u64,
                        )
                    }
                    None => {
                        let ins_sql = format!(
                            "INSERT INTO skills (workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms) \
                             VALUES ({p1}, {p2}, {p3}, 1, {p4}, {p5})",
                            p1 = p(d, 1),
                            p2 = p(d, 2),
                            p3 = p(d, 3),
                            p4 = p(d, 4),
                            p5 = p(d, 5),
                        );
                        sqlx::query(&ins_sql)
                            .bind(workspace_id)
                            .bind(skill_id)
                            .bind(name)
                            .bind(now_ms)
                            .bind(now_ms)
                            .execute(&mut *tx)
                            .await
                            .map_err(map_db_err)?;
                        (
                            SkillRecord {
                                workspace_id: workspace_id.to_string(),
                                skill_id: skill_id.to_string(),
                                name: name.to_string(),
                                latest_version: 1,
                                created_at_ms: now_ms,
                                updated_at_ms: now_ms,
                            },
                            1u64,
                        )
                    }
                };

                let ver_sql = format!(
                    "INSERT INTO skill_versions (workspace_id, skill_id, version, blob_key, sha256, created_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                sqlx::query(&ver_sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .bind(next_version as i64)
                    .bind(blob_key)
                    .bind(sha256)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;

                let ver = SkillVersionRecord {
                    workspace_id: workspace_id.to_string(),
                    skill_id: skill_id.to_string(),
                    version: next_version,
                    blob_key: blob_key.to_string(),
                    sha256: sha256.to_string(),
                    created_at_ms: now_ms,
                };
                Ok((skill, ver))
            }

            pub(super) async fn r_get_skill(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<Option<SkillRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms \
                     FROM skills WHERE workspace_id = {p1} AND skill_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(SkillRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        skill_id: get_text(&row, "skill_id")?,
                        name: get_text(&row, "name")?,
                        latest_version: row.try_get::<i64, _>("latest_version").map_err(map_db_err)? as u64,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn r_list_skills(&self, workspace_id: &str) -> Result<Vec<SkillRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms \
                     FROM skills WHERE workspace_id = {p1} ORDER BY created_at_ms ASC, skill_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(SkillRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        skill_id: get_text(&row, "skill_id")?,
                        name: get_text(&row, "name")?,
                        latest_version: row.try_get::<i64, _>("latest_version").map_err(map_db_err)? as u64,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_delete_skill(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let del_v = format!(
                    "DELETE FROM skill_versions WHERE workspace_id = {p1} AND skill_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                sqlx::query(&del_v)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                let del_s = format!(
                    "DELETE FROM skills WHERE workspace_id = {p1} AND skill_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&del_s)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn r_list_skill_versions(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<Vec<SkillVersionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms \
                     FROM skill_versions WHERE workspace_id = {p1} AND skill_id = {p2} ORDER BY version ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(SkillVersionRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        skill_id: get_text(&row, "skill_id")?,
                        version: row.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        blob_key: get_text(&row, "blob_key")?,
                        sha256: get_text(&row, "sha256")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_get_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                version: u64,
            ) -> Result<Option<SkillVersionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms \
                     FROM skill_versions WHERE workspace_id = {p1} AND skill_id = {p2} AND version = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .bind(version as i64)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(SkillVersionRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        skill_id: get_text(&row, "skill_id")?,
                        version: row.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        blob_key: get_text(&row, "blob_key")?,
                        sha256: get_text(&row, "sha256")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn r_delete_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                version: u64,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM skill_versions WHERE workspace_id = {p1} AND skill_id = {p2} AND version = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let res = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(skill_id)
                    .bind(version as i64)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn r_create_file(&self, file: FileRecord) -> Result<FileRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO files (workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                sqlx::query(&sql)
                    .bind(&file.workspace_id)
                    .bind(&file.file_id)
                    .bind(&file.filename)
                    .bind(&file.mime_type)
                    .bind(file.size_bytes as i64)
                    .bind(&file.blob_key)
                    .bind(&file.sha256)
                    .bind(file.created_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(file)
            }

            pub(super) async fn r_get_file(
                &self,
                workspace_id: &str,
                file_id: &str,
            ) -> Result<Option<FileRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms \
                     FROM files WHERE workspace_id = {p1} AND file_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(file_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(FileRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        file_id: get_text(&row, "file_id")?,
                        filename: get_text(&row, "filename")?,
                        mime_type: get_text(&row, "mime_type")?,
                        size_bytes: row.try_get::<i64, _>("size_bytes").map_err(map_db_err)? as u64,
                        blob_key: get_text(&row, "blob_key")?,
                        sha256: get_text(&row, "sha256")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn r_list_files(&self, workspace_id: &str) -> Result<Vec<FileRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms \
                     FROM files WHERE workspace_id = {p1} ORDER BY created_at_ms ASC, file_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(FileRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        file_id: get_text(&row, "file_id")?,
                        filename: get_text(&row, "filename")?,
                        mime_type: get_text(&row, "mime_type")?,
                        size_bytes: row.try_get::<i64, _>("size_bytes").map_err(map_db_err)? as u64,
                        blob_key: get_text(&row, "blob_key")?,
                        sha256: get_text(&row, "sha256")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_delete_file(
                &self,
                workspace_id: &str,
                file_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM files WHERE workspace_id = {p1} AND file_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(file_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn r_create_memory_store(
                &self,
                store: MemoryStoreRecord,
            ) -> Result<MemoryStoreRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO memory_stores (workspace_id, store_id, name, description, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                sqlx::query(&sql)
                    .bind(&store.workspace_id)
                    .bind(&store.store_id)
                    .bind(&store.name)
                    .bind(&store.description)
                    .bind(store.created_at_ms)
                    .bind(store.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(store)
            }

            pub(super) async fn r_get_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<Option<MemoryStoreRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms \
                     FROM memory_stores WHERE workspace_id = {p1} AND store_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(MemoryStoreRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        store_id: get_text(&row, "store_id")?,
                        name: get_text(&row, "name")?,
                        description: get_opt_text(&row, "description")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn r_list_memory_stores(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<MemoryStoreRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms \
                     FROM memory_stores WHERE workspace_id = {p1} ORDER BY created_at_ms ASC, store_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(MemoryStoreRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        store_id: get_text(&row, "store_id")?,
                        name: get_text(&row, "name")?,
                        description: get_opt_text(&row, "description")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_update_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
                name: Option<&str>,
                description: Option<Option<&str>>,
                now_ms: i64,
            ) -> Result<Option<MemoryStoreRecord>, StorageError> {
                let Some(cur) = self.r_get_memory_store(workspace_id, store_id).await? else {
                    return Ok(None);
                };
                let d = $dialect;
                let next_name = name.unwrap_or(&cur.name).to_string();
                let next_desc = match description {
                    Some(opt) => opt.map(str::to_string),
                    None => cur.description,
                };
                let sql = format!(
                    "UPDATE memory_stores SET name = {p1}, description = {p2}, updated_at_ms = {p3} \
                     WHERE workspace_id = {p4} AND store_id = {p5}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                );
                sqlx::query(&sql)
                    .bind(&next_name)
                    .bind(&next_desc)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(store_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(Some(MemoryStoreRecord {
                    workspace_id: cur.workspace_id,
                    store_id: cur.store_id,
                    name: next_name,
                    description: next_desc,
                    created_at_ms: cur.created_at_ms,
                    updated_at_ms: now_ms,
                }))
            }

            pub(super) async fn r_delete_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                for tbl in ["memory_versions", "memories"] {
                    let sql = format!(
                        "DELETE FROM {tbl} WHERE workspace_id = {p1} AND store_id = {p2}",
                        p1 = p(d, 1),
                        p2 = p(d, 2),
                    );
                    sqlx::query(&sql)
                        .bind(workspace_id)
                        .bind(store_id)
                        .execute(&mut *tx)
                        .await
                        .map_err(map_db_err)?;
                }
                let del_s = format!(
                    "DELETE FROM memory_stores WHERE workspace_id = {p1} AND store_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&del_s)
                    .bind(workspace_id)
                    .bind(store_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            #[allow(clippy::too_many_arguments)]
            pub(super) async fn r_write_memory_cas(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
                path: &str,
                expected_version: Option<u64>,
                version_id: &str,
                inline_content: &str,
                content_sha256: &str,
                now_ms: i64,
            ) -> Result<(MemoryRecord, MemoryVersionRecord), StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let sel_sql = format!(
                    "SELECT memory_id, version FROM memories \
                     WHERE workspace_id = {p1} AND store_id = {p2} AND path = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let existing = sqlx::query(&sel_sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(path)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                let size_bytes = inline_content.len() as i64;
                let (eff_memory_id, next_version) = match existing {
                    None => {
                        if expected_version.is_some_and(|v| v != 0) {
                            tx.rollback().await.map_err(map_db_err)?;
                            return Err(StorageError::CasConflict {
                                entity: "memories",
                                detail: format!(
                                    "memory `{path}` does not exist (expected_version={expected_version:?})"
                                ),
                            });
                        }
                        let ins_sql = format!(
                            "INSERT INTO memories (workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms) \
                             VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, 1, {p7})",
                            p1 = p(d, 1),
                            p2 = p(d, 2),
                            p3 = p(d, 3),
                            p4 = p(d, 4),
                            p5 = p(d, 5),
                            p6 = p(d, 6),
                            p7 = p(d, 7),
                        );
                        if let Err(err) = sqlx::query(&ins_sql)
                            .bind(workspace_id)
                            .bind(store_id)
                            .bind(memory_id)
                            .bind(path)
                            .bind(content_sha256)
                            .bind(size_bytes)
                            .bind(now_ms)
                            .execute(&mut *tx)
                            .await
                        {
                            let _ = tx.rollback().await;
                            let mapped = map_db_err(err);
                            return match mapped {
                                StorageError::Duplicate(detail) => Err(StorageError::CasConflict {
                                    entity: "memories",
                                    detail,
                                }),
                                other => Err(other),
                            };
                        }
                        (memory_id.to_string(), 1u64)
                    }
                    Some(row) => {
                        let existing_id = get_text(&row, "memory_id")?;
                        let cur_ver = row.try_get::<i64, _>("version").map_err(map_db_err)? as u64;
                        let exp = expected_version.unwrap_or(0);
                        if exp != cur_ver {
                            tx.rollback().await.map_err(map_db_err)?;
                            return Err(StorageError::CasConflict {
                                entity: "memories",
                                detail: format!(
                                    "memory `{path}` CAS mismatch: expected_version={exp}, actual={cur_ver}"
                                ),
                            });
                        }
                        let next_ver = cur_ver + 1;
                        let upd_sql = format!(
                            "UPDATE memories SET content_sha256 = {p1}, size_bytes = {p2}, version = {p3}, updated_at_ms = {p4} \
                             WHERE workspace_id = {p5} AND store_id = {p6} AND memory_id = {p7} AND version = {p8}",
                            p1 = p(d, 1),
                            p2 = p(d, 2),
                            p3 = p(d, 3),
                            p4 = p(d, 4),
                            p5 = p(d, 5),
                            p6 = p(d, 6),
                            p7 = p(d, 7),
                            p8 = p(d, 8),
                        );
                        let res = sqlx::query(&upd_sql)
                            .bind(content_sha256)
                            .bind(size_bytes)
                            .bind(next_ver as i64)
                            .bind(now_ms)
                            .bind(workspace_id)
                            .bind(store_id)
                            .bind(&existing_id)
                            .bind(cur_ver as i64)
                            .execute(&mut *tx)
                            .await
                            .map_err(map_db_err)?;
                        if res.rows_affected() != 1 {
                            tx.rollback().await.map_err(map_db_err)?;
                            return Err(StorageError::CasConflict {
                                entity: "memories",
                                detail: format!("concurrent update lost CAS on `{path}`"),
                            });
                        }
                        (existing_id, next_ver)
                    }
                };

                let ver_sql = format!(
                    "INSERT INTO memory_versions \
                     (workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, NULL, {p8})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                sqlx::query(&ver_sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(&eff_memory_id)
                    .bind(version_id)
                    .bind(next_version as i64)
                    .bind(content_sha256)
                    .bind(inline_content)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;

                let mem_rec = MemoryRecord {
                    workspace_id: workspace_id.to_string(),
                    store_id: store_id.to_string(),
                    memory_id: eff_memory_id.clone(),
                    path: path.to_string(),
                    content_sha256: content_sha256.to_string(),
                    size_bytes: size_bytes as u64,
                    version: next_version,
                    updated_at_ms: now_ms,
                };
                let ver_rec = MemoryVersionRecord {
                    workspace_id: workspace_id.to_string(),
                    store_id: store_id.to_string(),
                    memory_id: eff_memory_id,
                    version_id: version_id.to_string(),
                    version: next_version,
                    content_sha256: Some(content_sha256.to_string()),
                    inline_content: Some(inline_content.to_string()),
                    redacted_at_ms: None,
                    created_at_ms: now_ms,
                };
                Ok((mem_rec, ver_rec))
            }

            pub(super) async fn r_get_memory_by_path(
                &self,
                workspace_id: &str,
                store_id: &str,
                path: &str,
            ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms \
                     FROM memories WHERE workspace_id = {p1} AND store_id = {p2} AND path = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let Some(row) = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(path)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?
                else {
                    return Ok(None);
                };
                let mem = MemoryRecord {
                    workspace_id: get_text(&row, "workspace_id")?,
                    store_id: get_text(&row, "store_id")?,
                    memory_id: get_text(&row, "memory_id")?,
                    path: get_text(&row, "path")?,
                    content_sha256: get_text(&row, "content_sha256")?,
                    size_bytes: row.try_get::<i64, _>("size_bytes").map_err(map_db_err)? as u64,
                    version: row.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                    updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                };
                let vsql = format!(
                    "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms \
                     FROM memory_versions \
                     WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3} AND version = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let vopt = sqlx::query(&vsql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(&mem.memory_id)
                    .bind(mem.version as i64)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let head_ver = match vopt {
                    Some(vr) => Some(MemoryVersionRecord {
                        workspace_id: get_text(&vr, "workspace_id")?,
                        store_id: get_text(&vr, "store_id")?,
                        memory_id: get_text(&vr, "memory_id")?,
                        version_id: get_text(&vr, "version_id")?,
                        version: vr.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        content_sha256: get_opt_text(&vr, "content_sha256")?,
                        inline_content: get_opt_text(&vr, "inline_content")?,
                        redacted_at_ms: vr.try_get("redacted_at_ms").map_err(map_db_err)?,
                        created_at_ms: vr.try_get("created_at_ms").map_err(map_db_err)?,
                    }),
                    None => None,
                };
                Ok(Some((mem, head_ver)))
            }

            pub(super) async fn r_get_memory_by_id(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms \
                     FROM memories WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let Some(row) = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(memory_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?
                else {
                    return Ok(None);
                };
                let mem = MemoryRecord {
                    workspace_id: get_text(&row, "workspace_id")?,
                    store_id: get_text(&row, "store_id")?,
                    memory_id: get_text(&row, "memory_id")?,
                    path: get_text(&row, "path")?,
                    content_sha256: get_text(&row, "content_sha256")?,
                    size_bytes: row.try_get::<i64, _>("size_bytes").map_err(map_db_err)? as u64,
                    version: row.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                    updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                };
                let vsql = format!(
                    "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms \
                     FROM memory_versions \
                     WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3} AND version = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let vopt = sqlx::query(&vsql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(&mem.memory_id)
                    .bind(mem.version as i64)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let head_ver = match vopt {
                    Some(vr) => Some(MemoryVersionRecord {
                        workspace_id: get_text(&vr, "workspace_id")?,
                        store_id: get_text(&vr, "store_id")?,
                        memory_id: get_text(&vr, "memory_id")?,
                        version_id: get_text(&vr, "version_id")?,
                        version: vr.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        content_sha256: get_opt_text(&vr, "content_sha256")?,
                        inline_content: get_opt_text(&vr, "inline_content")?,
                        redacted_at_ms: vr.try_get("redacted_at_ms").map_err(map_db_err)?,
                        created_at_ms: vr.try_get("created_at_ms").map_err(map_db_err)?,
                    }),
                    None => None,
                };
                Ok(Some((mem, head_ver)))
            }

            pub(super) async fn r_delete_memory(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let del_v = format!(
                    "DELETE FROM memory_versions WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                sqlx::query(&del_v)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(memory_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                let del_m = format!(
                    "DELETE FROM memories WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let res = sqlx::query(&del_m)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(memory_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn r_list_memories(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<Vec<MemoryRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms \
                     FROM memories WHERE workspace_id = {p1} AND store_id = {p2} ORDER BY path ASC, memory_id ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(MemoryRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        store_id: get_text(&row, "store_id")?,
                        memory_id: get_text(&row, "memory_id")?,
                        path: get_text(&row, "path")?,
                        content_sha256: get_text(&row, "content_sha256")?,
                        size_bytes: row.try_get::<i64, _>("size_bytes").map_err(map_db_err)? as u64,
                        version: row.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_list_memory_versions(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<Vec<MemoryVersionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms \
                     FROM memory_versions \
                     WHERE workspace_id = {p1} AND store_id = {p2} AND memory_id = {p3} \
                     ORDER BY version ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(memory_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for vr in rows {
                    out.push(MemoryVersionRecord {
                        workspace_id: get_text(&vr, "workspace_id")?,
                        store_id: get_text(&vr, "store_id")?,
                        memory_id: get_text(&vr, "memory_id")?,
                        version_id: get_text(&vr, "version_id")?,
                        version: vr.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        content_sha256: get_opt_text(&vr, "content_sha256")?,
                        inline_content: get_opt_text(&vr, "inline_content")?,
                        redacted_at_ms: vr.try_get("redacted_at_ms").map_err(map_db_err)?,
                        created_at_ms: vr.try_get("created_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn r_redact_memory_version(
                &self,
                workspace_id: &str,
                store_id: &str,
                version_id: &str,
                now_ms: i64,
            ) -> Result<Option<MemoryVersionRecord>, StorageError> {
                let d = $dialect;
                let upd_sql = format!(
                    "UPDATE memory_versions \
                     SET inline_content = NULL, content_sha256 = NULL, redacted_at_ms = {p1} \
                     WHERE workspace_id = {p2} AND store_id = {p3} AND version_id = {p4} AND redacted_at_ms IS NULL",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                sqlx::query(&upd_sql)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(version_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;

                let sel_sql = format!(
                    "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms \
                     FROM memory_versions \
                     WHERE workspace_id = {p1} AND store_id = {p2} AND version_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sel_sql)
                    .bind(workspace_id)
                    .bind(store_id)
                    .bind(version_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(vr) => Ok(Some(MemoryVersionRecord {
                        workspace_id: get_text(&vr, "workspace_id")?,
                        store_id: get_text(&vr, "store_id")?,
                        memory_id: get_text(&vr, "memory_id")?,
                        version_id: get_text(&vr, "version_id")?,
                        version: vr.try_get::<i64, _>("version").map_err(map_db_err)? as u64,
                        content_sha256: get_opt_text(&vr, "content_sha256")?,
                        inline_content: get_opt_text(&vr, "inline_content")?,
                        redacted_at_ms: vr.try_get("redacted_at_ms").map_err(map_db_err)?,
                        created_at_ms: vr.try_get("created_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

        }
    };
}
