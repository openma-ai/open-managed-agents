//! Control-plane CRUD across Agents, Sessions, Bonds, Ephemeral KV, Vaults, Credentials & Usage.

macro_rules! impl_sqlx_catalog_methods {
    ($struct_name:ident, $dialect:expr) => {
        impl $struct_name {
            pub(super) async fn c_create_agent(&self, agent: AgentRecord) -> Result<AgentRecord, StorageError> {
                let d = $dialect;
                let a_sql = format!(
                    "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, NULL, {p5}, {p6})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                let v_sql = format!(
                    "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) \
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
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                sqlx::query(&a_sql)
                    .bind(&agent.workspace_id)
                    .bind(&agent.agent_id)
                    .bind(&agent.name)
                    .bind(agent.version as i64)
                    .bind(agent.created_at_ms)
                    .bind(agent.updated_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                sqlx::query(&v_sql)
                    .bind(&agent.workspace_id)
                    .bind(&agent.agent_id)
                    .bind(agent.version as i64)
                    .bind(&agent.provider)
                    .bind(&agent.model)
                    .bind(&agent.harness)
                    .bind(agent.spec.to_string())
                    .bind(agent.created_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(agent)
            }

            pub(super) async fn c_get_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
            ) -> Result<Option<AgentRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version, a.archived_at_ms, \
                            v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms \
                     FROM agents a \
                     JOIN agent_versions v ON v.workspace_id = a.workspace_id AND v.agent_id = a.agent_id AND v.version = a.latest_version \
                     WHERE a.workspace_id = {p1} AND a.agent_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                opt.map(|row| {
                    let raw = get_text(&row, "spec_json")?;
                    let spec = serde_json::from_str(&raw)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok(AgentRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        agent_id: get_text(&row, "agent_id")?,
                        name: get_text(&row, "name")?,
                        version: row.get::<i64, _>("latest_version") as u64,
                        provider: get_text(&row, "provider")?,
                        model: get_text(&row, "model")?,
                        harness: get_text(&row, "harness")?,
                        spec,
                        archived_at_ms: row.try_get("archived_at_ms").map_err(map_db_err)?,
                        created_at_ms: row.get("created_at_ms"),
                        updated_at_ms: row.get("updated_at_ms"),
                    })
                })
                .transpose()
            }

            pub(super) async fn c_list_agents(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<AgentRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version, a.archived_at_ms, \
                            v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms \
                     FROM agents a \
                     JOIN agent_versions v ON v.workspace_id = a.workspace_id AND v.agent_id = a.agent_id AND v.version = a.latest_version \
                     WHERE a.workspace_id = {p1} \
                     ORDER BY a.created_at_ms ASC, a.agent_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "spec_json")?;
                        let spec = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(AgentRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            agent_id: get_text(&row, "agent_id")?,
                            name: get_text(&row, "name")?,
                            version: row.get::<i64, _>("latest_version") as u64,
                            provider: get_text(&row, "provider")?,
                            model: get_text(&row, "model")?,
                            harness: get_text(&row, "harness")?,
                            spec,
                            archived_at_ms: row.try_get("archived_at_ms").map_err(map_db_err)?,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            #[allow(clippy::too_many_arguments)]
            pub(super) async fn c_update_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
                name: Option<&str>,
                provider: Option<&str>,
                model: Option<&str>,
                harness: Option<&str>,
                spec: Option<serde_json::Value>,
                now_ms: i64,
            ) -> Result<Option<AgentRecord>, StorageError> {
                let Some(cur) = self.c_get_agent(workspace_id, agent_id).await? else {
                    return Ok(None);
                };
                let d = $dialect;
                let next_ver = cur.version + 1;
                let next_name = name.unwrap_or(&cur.name).to_string();
                let next_provider = provider.unwrap_or(&cur.provider).to_string();
                let next_model = model.unwrap_or(&cur.model).to_string();
                let next_harness = harness.unwrap_or(&cur.harness).to_string();
                let next_spec = spec.unwrap_or(cur.spec);
                let upd_sql = format!(
                    "UPDATE agents SET name = {p1}, latest_version = {p2}, updated_at_ms = {p3} \
                     WHERE workspace_id = {p4} AND agent_id = {p5} AND latest_version = {p6}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                let ins_v_sql = format!(
                    "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) \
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
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let res = sqlx::query(&upd_sql)
                    .bind(&next_name)
                    .bind(next_ver as i64)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .bind(cur.version as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "agents",
                        detail: format!("concurrent agent version update on {agent_id}"),
                    });
                }
                sqlx::query(&ins_v_sql)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .bind(next_ver as i64)
                    .bind(&next_provider)
                    .bind(&next_model)
                    .bind(&next_harness)
                    .bind(next_spec.to_string())
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(Some(AgentRecord {
                    workspace_id: workspace_id.to_string(),
                    agent_id: agent_id.to_string(),
                    name: next_name,
                    version: next_ver,
                    provider: next_provider,
                    model: next_model,
                    harness: next_harness,
                    spec: next_spec,
                    archived_at_ms: cur.archived_at_ms,
                    created_at_ms: cur.created_at_ms,
                    updated_at_ms: now_ms,
                }))
            }

            pub(super) async fn c_list_agent_versions(
                &self,
                workspace_id: &str,
                agent_id: &str,
            ) -> Result<Vec<AgentVersionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms \
                     FROM agent_versions WHERE workspace_id = {p1} AND agent_id = {p2} ORDER BY version ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "spec_json")?;
                        let spec = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(AgentVersionRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            agent_id: get_text(&row, "agent_id")?,
                            version: row.get::<i64, _>("version") as u64,
                            provider: get_text(&row, "provider")?,
                            model: get_text(&row, "model")?,
                            harness: get_text(&row, "harness")?,
                            spec,
                            created_at_ms: row.get("created_at_ms"),
                        })
                    })
                    .collect()
            }

            pub(super) async fn c_archive_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
                now_ms: i64,
            ) -> Result<Option<AgentRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE agents SET archived_at_ms = {p1}, updated_at_ms = {p2} \
                     WHERE workspace_id = {p3} AND agent_id = {p4} AND archived_at_ms IS NULL",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                self.c_get_agent(workspace_id, agent_id).await
            }

            pub(super) async fn c_create_session(
                &self,
                session: SessionRecord,
            ) -> Result<SessionRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) \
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
                    .bind(&session.workspace_id)
                    .bind(&session.session_id)
                    .bind(&session.agent_id)
                    .bind(session.agent_version as i64)
                    .bind(session.config.to_string())
                    .bind(&session.status)
                    .bind(session.created_at_ms)
                    .bind(session.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(session)
            }

            pub(super) async fn c_get_session(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Option<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms \
                     FROM sessions WHERE workspace_id = {p1} AND session_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                opt.map(|row| {
                    let raw = get_text(&row, "config_json")?;
                    let config = serde_json::from_str(&raw)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok(SessionRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        session_id: get_text(&row, "session_id")?,
                        agent_id: get_text(&row, "agent_id")?,
                        agent_version: row.get::<i64, _>("agent_version") as u64,
                        config,
                        status: get_text(&row, "status")?,
                        created_at_ms: row.get("created_at_ms"),
                        updated_at_ms: row.get("updated_at_ms"),
                    })
                })
                .transpose()
            }

            pub(super) async fn c_list_sessions(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms \
                     FROM sessions WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, session_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "config_json")?;
                        let config = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(SessionRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            agent_id: get_text(&row, "agent_id")?,
                            agent_version: row.get::<i64, _>("agent_version") as u64,
                            config,
                            status: get_text(&row, "status")?,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            pub(super) async fn c_update_session(
                &self,
                workspace_id: &str,
                session_id: &str,
                config: serde_json::Value,
                now_ms: i64,
            ) -> Result<Option<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE sessions SET config_json = {p1}, updated_at_ms = {p2} \
                     WHERE workspace_id = {p3} AND session_id = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let res = sqlx::query(&sql)
                    .bind(config.to_string())
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(session_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() == 0 {
                    return Ok(None);
                }
                self.c_get_session(workspace_id, session_id).await
            }

            pub(super) async fn c_archive_session(
                &self,
                workspace_id: &str,
                session_id: &str,
                now_ms: i64,
            ) -> Result<Option<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE sessions SET status = 'archived', updated_at_ms = {p1} \
                     WHERE workspace_id = {p2} AND session_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let res = sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(session_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() == 0 {
                    return Ok(None);
                }
                self.c_get_session(workspace_id, session_id).await
            }

            pub(super) async fn c_delete_session(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                for tbl in ["session_events", "session_thread_leases", "session_threads"] {
                    let sql = format!(
                        "DELETE FROM {tbl} WHERE workspace_id = {p1} AND session_id = {p2}",
                        p1 = p(d, 1),
                        p2 = p(d, 2),
                    );
                    sqlx::query(&sql)
                        .bind(workspace_id)
                        .bind(session_id)
                        .execute(&mut *tx)
                        .await
                        .map_err(map_db_err)?;
                }
                let del_s = format!(
                    "DELETE FROM sessions WHERE workspace_id = {p1} AND session_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&del_s)
                    .bind(workspace_id)
                    .bind(session_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn c_upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError> {
                let sql = upsert_bond_sql($dialect);
                sqlx::query(&sql)
                    .bind(&bond.workspace_id)
                    .bind(&bond.bond_id)
                    .bind(&bond.kind)
                    .bind(&bond.endpoint)
                    .bind(bond.config.to_string())
                    .bind(&bond.status)
                    .bind(bond.created_at_ms)
                    .bind(bond.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(bond)
            }

            pub(super) async fn c_get_bond(
                &self,
                workspace_id: &str,
                bond_id: &str,
            ) -> Result<Option<BondRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms \
                     FROM bonds WHERE workspace_id = {p1} AND bond_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(bond_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                opt.map(|row| {
                    let raw = get_text(&row, "config_json")?;
                    let config = serde_json::from_str(&raw)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok(BondRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        bond_id: get_text(&row, "bond_id")?,
                        kind: get_text(&row, "kind")?,
                        endpoint: get_text(&row, "endpoint")?,
                        config,
                        status: get_text(&row, "status")?,
                        created_at_ms: row.get("created_at_ms"),
                        updated_at_ms: row.get("updated_at_ms"),
                    })
                })
                .transpose()
            }

            pub(super) async fn c_list_bonds(&self, workspace_id: &str) -> Result<Vec<BondRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms \
                     FROM bonds WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, bond_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "config_json")?;
                        let config = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(BondRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            bond_id: get_text(&row, "bond_id")?,
                            kind: get_text(&row, "kind")?,
                            endpoint: get_text(&row, "endpoint")?,
                            config,
                            status: get_text(&row, "status")?,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            pub(super) async fn c_delete_bond(
                &self,
                workspace_id: &str,
                bond_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM bonds WHERE workspace_id = {p1} AND bond_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(bond_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }


            pub(super) async fn c_put_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                value: &serde_json::Value,
                expires_at_ms: i64,
            ) -> Result<(), StorageError> {
                let sql = upsert_kv_sql($dialect);
                sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .bind(value.to_string())
                    .bind(expires_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(())
            }

            pub(super) async fn c_get_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                now_ms: i64,
            ) -> Result<Option<serde_json::Value>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT value_json FROM kv_entries \
                     WHERE namespace = {p1} AND entry_key = {p2} AND expires_at_ms > {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .bind(now_ms)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => {
                        let raw = get_text(&row, "value_json")?;
                        let val = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(Some(val))
                    }
                    None => Ok(None),
                }
            }

            pub(super) async fn c_delete_kv(
                &self,
                namespace: &str,
                entry_key: &str,
            ) -> Result<(), StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM kv_entries WHERE namespace = {p1} AND entry_key = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(())
            }

            pub(super) async fn c_create_vault(&self, vault: VaultRecord) -> Result<VaultRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO vaults (workspace_id, vault_id, name, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                );
                sqlx::query(&sql)
                    .bind(&vault.workspace_id)
                    .bind(&vault.vault_id)
                    .bind(&vault.name)
                    .bind(vault.created_at_ms)
                    .bind(vault.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(vault)
            }

            pub(super) async fn c_get_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Option<VaultRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms \
                     FROM vaults WHERE workspace_id = {p1} AND vault_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(VaultRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        name: get_text(&row, "name")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn c_list_vaults(&self, workspace_id: &str) -> Result<Vec<VaultRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms \
                     FROM vaults WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, vault_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(VaultRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        name: get_text(&row, "name")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn c_update_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
                name: &str,
                now_ms: i64,
            ) -> Result<Option<VaultRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE vaults SET name = {p1}, updated_at_ms = {p2} \
                     WHERE workspace_id = {p3} AND vault_id = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let res = sqlx::query(&sql)
                    .bind(name)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() == 0 {
                    return Ok(None);
                }
                self.c_get_vault(workspace_id, vault_id).await
            }

            pub(super) async fn c_delete_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let del_c = format!(
                    "DELETE FROM credentials WHERE workspace_id = {p1} AND vault_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                sqlx::query(&del_c)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                let del_v = format!(
                    "DELETE FROM vaults WHERE workspace_id = {p1} AND vault_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let res = sqlx::query(&del_v)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }

            pub(super) async fn c_upsert_credential(
                &self,
                credential: CredentialRecord,
            ) -> Result<CredentialRecord, StorageError> {
                let sql = upsert_credential_sql($dialect);
                sqlx::query(&sql)
                    .bind(&credential.workspace_id)
                    .bind(&credential.vault_id)
                    .bind(&credential.credential_id)
                    .bind(&credential.kind)
                    .bind(&credential.display_name)
                    .bind(&credential.ciphertext)
                    .bind(credential.created_at_ms)
                    .bind(credential.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                self.get_credential(
                    &credential.workspace_id,
                    &credential.vault_id,
                    &credential.credential_id,
                )
                .await?
                .ok_or_else(|| {
                    StorageError::Backend("upserted credential disappeared immediately".into())
                })
            }

            pub(super) async fn c_get_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<Option<CredentialRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms \
                     FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} AND credential_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .bind(credential_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(CredentialRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        credential_id: get_text(&row, "credential_id")?,
                        kind: get_text(&row, "kind")?,
                        display_name: get_text(&row, "display_name")?,
                        ciphertext: get_text(&row, "ciphertext")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            pub(super) async fn c_list_credentials(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Vec<CredentialRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms \
                     FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} \
                     ORDER BY created_at_ms ASC, credential_id ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(CredentialRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        credential_id: get_text(&row, "credential_id")?,
                        kind: get_text(&row, "kind")?,
                        display_name: get_text(&row, "display_name")?,
                        ciphertext: get_text(&row, "ciphertext")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            pub(super) async fn c_delete_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} AND credential_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let res = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .bind(credential_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }


            pub(super) async fn c_record_usage_event(
                &self,
                event: UsageEventRecord,
            ) -> Result<UsageEventRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO usage_events \
                     (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8}, {p9}, {p10})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                    p9 = p(d, 9),
                    p10 = p(d, 10),
                );
                sqlx::query(&sql)
                    .bind(&event.workspace_id)
                    .bind(&event.usage_event_id)
                    .bind(&event.session_id)
                    .bind(&event.thread_id)
                    .bind(&event.provider)
                    .bind(&event.model)
                    .bind(event.input_tokens as i64)
                    .bind(event.output_tokens as i64)
                    .bind(event.cost_picodollars as i64)
                    .bind(event.created_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(event)
            }

            pub(super) async fn c_list_usage_events(
                &self,
                workspace_id: &str,
                session_id: Option<&str>,
            ) -> Result<Vec<UsageEventRecord>, StorageError> {
                let d = $dialect;
                let rows = if let Some(sid) = session_id {
                    let sql = format!(
                        "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms \
                         FROM usage_events WHERE workspace_id = {p1} AND session_id = {p2} \
                         ORDER BY created_at_ms ASC, usage_event_id ASC",
                        p1 = p(d, 1),
                        p2 = p(d, 2),
                    );
                    sqlx::query(&sql)
                        .bind(workspace_id)
                        .bind(sid)
                        .fetch_all(&self.pool)
                        .await
                        .map_err(map_db_err)?
                } else {
                    let sql = format!(
                        "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms \
                         FROM usage_events WHERE workspace_id = {p1} \
                         ORDER BY created_at_ms ASC, usage_event_id ASC",
                        p1 = p(d, 1),
                    );
                    sqlx::query(&sql)
                        .bind(workspace_id)
                        .fetch_all(&self.pool)
                        .await
                        .map_err(map_db_err)?
                };
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(UsageEventRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        usage_event_id: get_text(&row, "usage_event_id")?,
                        session_id: get_text(&row, "session_id")?,
                        thread_id: get_text(&row, "thread_id")?,
                        provider: get_text(&row, "provider")?,
                        model: get_text(&row, "model")?,
                        input_tokens: row.try_get::<i64, _>("input_tokens").map_err(map_db_err)? as u64,
                        output_tokens: row.try_get::<i64, _>("output_tokens").map_err(map_db_err)? as u64,
                        cost_picodollars: row.try_get::<i64, _>("cost_picodollars").map_err(map_db_err)? as u64,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }
        }
    };
}
