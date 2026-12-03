package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Managed データベースのスキーマ初期化・検証（ManagedSchema）と、
// 正本 DDL（db/managed-schema/V1__managed_schema.sql）に定義された制約の中身を、H2（MySQL 互換モード）で総合的に検証する。
// ManagedSchema は server 起動時などに呼ばれ、
// - 空の DB なら DDL を実行してテーブルを作り（initialize）、
// - 既存のテーブルがあれば作り直さずに正本 DDL と一致するかだけを検証し、違えば起動を拒否する（validate）。
// このファイルのテストは大きく 3 種類:
// 1. 初期化・検証の振る舞い（冪等性、他システムのテーブルや部分的なスキーマを壊さず拒否、ドリフトを修復せず拒否）
// 2. DDL の CHECK 制約・一意制約が業務ルールを守っているか（実際に INSERT/UPDATE して違反が SQLException になるか）
// 3. 行読み取り（ManagedSchemaRows）や複合キー生成（ManagedSchemaKeys）の補助処理
class ManagedSchemaTest {
    // Pin the original business identities independently of the mutable DDL.
    // 変更可能な DDL とは独立して、本来の業務上の識別情報を検証する。
    // 【補足】テーブル名 → 業務キー（一意であるべき列の組、順序も意味を持つ）。DDL を書き換えてもここは手で固定しておき、
    // generatesRowIdentitiesWithoutWeakeningBusinessUniqueness() で DDL と突き合わせる（一意制約の弱体化を検出する）。
    private static final Map<String, List<String>> BUSINESS_KEYS = Map.ofEntries(
            Map.entry("ma_session", List.of("tenant_id", "session_id")),
            Map.entry("ma_user_message_queue", List.of("tenant_id", "session_id")),
            Map.entry("ma_user_message", List.of("tenant_id", "session_id", "message_id")),
            Map.entry("ma_user_message_command", List.of("tenant_id", "session_id", "actor_id", "idempotency_key")),
            Map.entry("ma_turn", List.of("tenant_id", "session_id", "turn_id")),
            Map.entry("ma_session_head", List.of("tenant_id", "harness_session_id")),
            Map.entry("ma_session_journal_tx", List.of("tenant_id", "session_id", "journal_revision")),
            Map.entry("ma_event_stream", List.of("tenant_id", "session_id", "stream_kind", "stream_id")),
            Map.entry("ma_public_event", List.of("tenant_id", "session_id", "stream_kind", "stream_id", "sequence_id")),
            Map.entry("ma_message", List.of("tenant_id", "session_id", "item_id")),
            Map.entry("ma_session_record", List.of("tenant_id", "session_id", "domain", "record_id")),
            Map.entry("ma_agent_definition", List.of("tenant_id", "agent_id", "revision")),
            Map.entry("ma_resource", List.of("tenant_id", "session_id", "resource_id")),
            Map.entry("ma_resource_ref", List.of("tenant_id", "session_id", "owner_kind", "owner_ref", "owner_revision", "resource_id")),
            Map.entry("ma_output_capture", List.of("scope_ref", "publication_id")),
            Map.entry("ma_artifact", List.of("artifact_id")),
            Map.entry("ma_request_receipt", List.of("receipt_key")),
            Map.entry("ma_memory_store", List.of("tenant_id", "memory_store_id")),
            Map.entry("ma_memory_entry", List.of("tenant_id", "memory_store_id", "memory_id")),
            Map.entry("ma_side_query", List.of("tenant_id", "query_id")),
            Map.entry("ma_operation", List.of("operation_ref")),
            Map.entry("ma_operation_work", List.of("operation_ref", "work_kind", "target_id")),
            Map.entry("ma_workspace", List.of("tenant_id", "workspace_id")),
            Map.entry("ma_workspace_access", List.of("tenant_id", "workspace_id", "actor_id")),
            Map.entry("ma_extension_package", List.of("tenant_id", "workspace_id", "extension_id", "package_revision")),
            Map.entry("ma_extension_source_import", List.of("tenant_id", "workspace_id", "operation_id")),
            Map.entry("ma_extension_settings", List.of("tenant_id", "workspace_id", "extension_id", "settings_revision")),
            Map.entry("ma_extension_operation", List.of("tenant_id", "workspace_id", "operation_id")),
            Map.entry("ma_storage", List.of("tenant_id", "storage_id")),
            Map.entry("ma_runtime_slot", List.of("request_id")),
            Map.entry("ma_runtime_binding", List.of("binding_id")),
            Map.entry("ma_runtime_session", List.of("scope_id", "runtime_session_id")),
            Map.entry("ma_tool_execution", List.of("execution_call_id")),
            Map.entry("ma_runtime_stage", List.of("execution_call_id_hash", "delivery_seq")),
            Map.entry("ma_storage_owner", List.of("physical_id")),
            Map.entry("ma_tenant_guard", List.of("tenant_id", "guard_domain")),
            Map.entry("ma_read_lease", List.of("lease_id")),
            Map.entry("ma_channel_instance", List.of("tenant_id", "channel_id")),
            Map.entry("ma_channel_binding", List.of("tenant_id", "channel_id", "route_id")),
            Map.entry("ma_pr_watch_binding", List.of("tenant_id", "channel_id", "owner", "repo", "pr_number")),
            Map.entry("ma_delivery", List.of("delivery_kind", "tenant_id", "source_scope_id", "delivery_id")),
            Map.entry("ma_channel_segment", List.of("tenant_id", "channel_id", "delivery_id", "segment_id")),
            Map.entry("ma_schedule", List.of("tenant_id", "schedule_id")),
            Map.entry("ma_schedule_occurrence", List.of("tenant_id", "schedule_id", "occurrence_key")),
            Map.entry("ma_session_worktree", List.of("tenant_id", "session_id")),
            Map.entry("ma_client_files_binding", List.of("tenant_id", "session_id")),
            Map.entry("ma_client_files_request", List.of("tenant_id", "session_id", "binding_generation", "request_id")),
            Map.entry("ma_terminal_ticket", List.of("ticket_hash")),
            Map.entry("ma_harness_request", List.of("tenant_id", "request_id")),
            Map.entry("ma_journal_pack", List.of("pack_id")));

    // 【補足】ma_journal_pack（ジャーナルの区間をまとめたパック）の一意性ルールを確認する。
    // 1. 同じセッション・同じ区間（from/through_revision）の有効なパックは 1 つだけ（"replacement" の追加は失敗）
    // 2. "old" を RETIRED（引退）にすると、同じ区間で "replacement" を追加できる
    // 3. PUBLISHED にするには is_put_closed=1（オブジェクトストレージへの書き込み完了）が必要
    // 4. 引退したパックは active_from_revision が NULL になり（一意制約の対象外）、2 件存在する
    // 5. pack_id 自体の重複（"old" の再追加）は引退後も拒否される
    @Test
    void journalPackRangesRemainUniqueUntilRetired() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var insert = connection.prepareStatement("INSERT INTO ma_journal_pack"
                        + " (pack_id, tenant_id, workspace_id, session_id, from_revision, through_revision,"
                        + " manifest_resource_ref, object_key, state, byte_length, sha256, builder_id, gmt_create, gmt_modified)"
                        + " VALUES (?, 'tenant', 'workspace', 'session', 1, 1, '"
                        + ManagedIdentityRefs.resourceRef("tenant", "session", "manifest")
                        + "', 'object', 'BUILDING', 1, ?, 'builder', 1, 1)");
                var statement = connection.createStatement()) {
            insert.setString(1, "old");
            insert.setString(2, "b".repeat(64));
            insert.executeUpdate();
            insert.setString(1, "replacement");
            assertThrows(SQLException.class, insert::executeUpdate);
            statement.executeUpdate("UPDATE ma_journal_pack SET state = 'RETIRED' WHERE pack_id = 'old'");
            insert.executeUpdate();
            assertThrows(SQLException.class, () -> statement.executeUpdate(
                    "UPDATE ma_journal_pack SET state = 'PUBLISHED' WHERE pack_id = 'replacement'"));
            statement.executeUpdate("UPDATE ma_journal_pack SET is_put_closed = 1, state = 'PUBLISHED' WHERE pack_id = 'replacement'");
            statement.executeUpdate("UPDATE ma_journal_pack SET state = 'RETIRED' WHERE pack_id = 'replacement'");
            insert.setString(1, "next");
            insert.executeUpdate();
            try (var rows = statement.executeQuery("SELECT COUNT(*) FROM ma_journal_pack WHERE active_from_revision IS NULL")) {
                assertTrue(rows.next());
                assertEquals(2, rows.getInt(1));
            }
            insert.setString(1, "old");
            assertThrows(SQLException.class, insert::executeUpdate);
        }
        ManagedSchema.validate(source);
    }

    // 【補足】全テーブルについて、行 ID と業務キーの構成を確認する。
    // - テーブル一覧が BUSINESS_KEYS と一致する（テーブル追加時に業務キーの定義漏れを検出）
    // - 各テーブルに自動採番（AUTO_INCREMENT）の id 列がある
    // - 主キーは原則 id。例外は ma_session と ma_tenant_guard で、業務キーそのものが主キー
    // - 外部キー（getImportedKeys）は 1 つも無い（DB の外部キーに頼らずアプリ側で整合性を管理する設計）
    // - id 単独の一意インデックスと、業務キーと完全一致する一意インデックスの両方がある
    // - 業務キーの列はすべて NOT NULL（NULL があると一意制約をすり抜けるため）
    // 最後に ma_session で重複 INSERT の拒否、真偽値列への 2 の拒否、id の自動採番を実際に確認する。
    @Test
    void generatesRowIdentitiesWithoutWeakeningBusinessUniqueness() throws Exception {
        DataSource source = initialized();
        assertEquals(ManagedSchemaContract.TABLES, BUSINESS_KEYS.keySet());
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            for (String table : ManagedSchemaContract.TABLES) {
                try (var columns = connection.getMetaData().getColumns(null, null, table, "id")) {
                    assertTrue(columns.next(), table);
                    assertEquals("YES", columns.getString("IS_AUTOINCREMENT"), table);
                }
                Map<Integer, String> primaryKey = new TreeMap<>();
                try (var keys = connection.getMetaData().getPrimaryKeys(null, null, table)) {
                    while (keys.next()) {
                        primaryKey.put(keys.getInt("KEY_SEQ"), keys.getString("COLUMN_NAME"));
                    }
                }
                List<String> expectedPrimary = switch (table) {
                    case "ma_session", "ma_tenant_guard" -> BUSINESS_KEYS.get(table);
                    default -> List.of("id");
                };
                assertEquals(expectedPrimary, List.copyOf(primaryKey.values()), table + " primary key");
                try (var keys = connection.getMetaData().getImportedKeys(null, null, table)) {
                    assertTrue(!keys.next(), table);
                }
                Map<String, Map<Integer, String>> uniqueKeys = new HashMap<>();
                try (var keys = connection.getMetaData().getIndexInfo(null, null, table, true, false)) {
                    while (keys.next()) {
                        String column = keys.getString("COLUMN_NAME");
                        if (column != null) {
                            uniqueKeys.computeIfAbsent(keys.getString("INDEX_NAME"), ignored -> new TreeMap<>())
                                    .put(keys.getInt("ORDINAL_POSITION"), column);
                        }
                    }
                }
                assertTrue(uniqueKeys.values().stream()
                        .anyMatch(columns -> List.copyOf(columns.values()).equals(List.of("id"))),
                        table + " row identity");
                assertTrue(uniqueKeys.values().stream()
                        .anyMatch(columns -> List.copyOf(columns.values()).equals(BUSINESS_KEYS.get(table))),
                        table + " business key " + BUSINESS_KEYS.get(table));
                for (String column : BUSINESS_KEYS.get(table)) {
                    try (var columns = connection.getMetaData().getColumns(null, null, table, column)) {
                        assertTrue(columns.next(), table + "." + column);
                        assertEquals(DatabaseMetaData.columnNoNulls, columns.getInt("NULLABLE"), table + "." + column);
                    }
                }
            }
            statement.execute("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                    + " VALUES ('tenant','session','qwen-code',1,1)");
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('tenant','session','qwen-code',1,1)"));
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET is_recovery_protected=2"));
            statement.execute("UPDATE ma_session SET is_recovery_protected=1");
            try (var row = statement.executeQuery("SELECT id,is_recovery_protected FROM ma_session")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 0);
                assertTrue(row.getBoolean(2));
            }
        }
        ManagedSchema.validate(source);
    }

    // 【補足】validate() が、id 列の自動採番の削除や、DDL に無い外部キーの追加を検出して拒否することを確認する。
    @Test
    void rejectsMissingIdentityGenerationAndUnexpectedForeignKeys() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_read_lease ALTER COLUMN id DROP IDENTITY");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
        DataSource foreignKey = initialized();
        try (var connection = foreignKey.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_resource_ref ADD CONSTRAINT fk_unexpected"
                    + " FOREIGN KEY (tenant_id, session_id) REFERENCES ma_session(tenant_id, session_id)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(foreignKey));
    }

    // 【補足】再起動（initialize の再実行）で既存データが消えないこと、およびモデル指定列の制約を確認する。
    // - ma_session: model_id は NULL、model_revision は既定値 0。model_id だけを設定するのは不可（revision と組で設定）
    // - ma_turn: model_id / model_revision は両方 NULL か両方非 NULL でなければならない
    // - model_revision は 2^53（9007199254740992）以上を拒否（JavaScript の Number で正確に扱える範囲に制限）
    @Test
    void preservesSessionAndTurnModelsAcrossRestart() throws Exception {
        DataSource source = source();
        ManagedSchema.initialize(source);
        assertEquals(1, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                    + " VALUES ('tenant','session','qwen-code',1,1)");
            statement.execute("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,"
                    + "payload_digest,status,gmt_create,gmt_modified) VALUES ('tenant','session','turn',"
                    + "'prompt','[]','digest','COMPLETED',1,1)");
        }
        ManagedSchema.initialize(source);
        assertEquals(1, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT model_id,model_revision FROM ma_session")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertEquals(0, row.getLong(2));
            }
            try (var row = statement.executeQuery("SELECT model_id,model_revision FROM ma_turn")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertNull(row.getObject(2));
            }
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_id='m'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_id='m'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_revision=1"));
            statement.execute("UPDATE ma_session SET model_id='m',model_revision=1");
            statement.execute("UPDATE ma_turn SET model_id='m',model_revision=1");
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_revision=9007199254740992"));
        }
        ManagedSchema.validate(source);
    }

    // 【補足】initialize() を 2 回呼んでも安全（冪等）で、作られるテーブルが ManagedSchemaContract.TABLES と過不足なく一致することを確認する。
    @Test
    void initializesExactlyTheTargetTablesAndValidatesWithoutRewriting() throws Exception {
        DataSource source = source();
        ManagedSchema.initialize(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
        assertEquals(1, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection()) {
            assertEquals(
                    ManagedSchemaContract.TABLES, ManagedSchemaCatalog.tables(connection).keySet());
            assertEquals(ManagedSchemaContract.TABLES.size(), ManagedSchemaCatalog.tables(connection).size());
        }
    }

    // 【補足】冪等性のための受領記録（ma_request_receipt）が再起動後も残ること、
    // namespace 列の CHECK 制約が、末尾スペース・小文字・未定義の名前空間を拒否することを確認する。
    @Test
    void preservesReceiptsAndNamespaceConstraintsAcrossRestart() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection()) {
            receipt(connection, "session", "SESSION_COMMAND");
            receipt(connection, "workspace", "WORKSPACE_CREATE");
        }
        ManagedSchema.initialize(source);
        assertEquals(1, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT COUNT(*) FROM ma_request_receipt")) {
                assertTrue(row.next());
                assertEquals(2, row.getInt(1));
            }
            for (String invalid : Set.of("WORKSPACE_CREATE ", "workspace_create", "OTHER")) {
                assertThrows(SQLException.class, () -> receipt(connection, invalid, invalid));
            }
        }
    }

    // 【補足】制約名は同じ ck_ma_request_namespace のまま、中身の許可値だけを 'WORKSPACE_ATTACK' に書き換えた場合も、
    // 名前ではなく定義内容で比較して拒否することを確認する（名前だけ見ていると改ざんを見逃す）。
    @Test
    void rejectsSameNameNamespaceConstraintWithAnUnpublishedDefinition() throws Exception {
        DataSource source = initialized();
        String declaration =
                ManagedSchema.ddl()
                        .lines()
                        .filter(line -> line.contains("CONSTRAINT ck_ma_request_namespace CHECK"))
                        .findFirst()
                        .orElseThrow()
                        .trim()
                        .replaceFirst(",$", "");
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_request_receipt DROP CONSTRAINT ck_ma_request_namespace");
            statement.execute(
                    "ALTER TABLE ma_request_receipt ADD "
                            + declaration.replace("'WORKSPACE_CREATE'", "'WORKSPACE_ATTACK'"));
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.schemaVersion(source));
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    // 【補足】DATABASE_TO_LOWER を付けない H2 はテーブル名・列名を大文字で報告する。
    // メタデータの大文字・小文字の違いがあっても初期化と検証が成功することを確認する。
    @Test
    void supportsDriversThatReportUppercaseMetadata() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-upper-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
    }

    // 【補足】生成列 is_projection_pending が「生成列でない普通の BOOLEAN」になっている場合と、
    // 式が違う（>= と >）場合の両方を、どの列が異なるかを含むメッセージのスキーマエラーとして報告することを確認する。
    @Test
    void reportsMissingAndChangedProjectionExpressionsAsSchemaErrors() throws Exception {
        DataSource source = source();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            int variant = 0;
            for (String declaration : Set.of("BOOLEAN",
                    "BOOLEAN GENERATED ALWAYS AS (last_sequence >= covered_sequence)")) {
                String table = "ma_generated_drift_" + variant++;
                statement.execute("CREATE TABLE " + table
                        + " (last_sequence BIGINT, covered_sequence BIGINT, is_projection_pending "
                        + declaration + ")");
                var error = assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateGeneratedColumns(connection, table,
                                "    is_projection_pending BOOLEAN GENERATED ALWAYS AS"
                                        + " (last_sequence > covered_sequence)"));
                assertTrue(error.getMessage().contains(
                        "Managed schema generated column differs: " + table + ".is_projection_pending"));
            }
        }
    }

    // 【補足】DB に旧システムのテーブル（managed_agent_session）、無関係な業務テーブル、一部の Managed テーブルだけ
    // が存在する場合、initialize() は何も作らずに拒否し、既存テーブルとデータ（witness=42）を一切変更しないことを確認する。
    // 誤った DB に接続したときに他システムのデータを壊さないための安全装置。
    @Test
    void rejectsForeignLegacyAndPartialSchemasBeforeCreatingAnything() throws Exception {
        for (String table : Set.of("managed_agent_session", "business_data", "ma_session")) {
            DataSource source = source();
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE " + table + " (witness INT NOT NULL)");
                statement.execute("INSERT INTO " + table + " VALUES (42)");
            }
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                assertEquals(Set.of(table), ManagedSchemaCatalog.tables(connection).keySet());
                try (var row = statement.executeQuery("SELECT witness FROM " + table)) {
                    assertTrue(row.next());
                    assertEquals(42, row.getInt(1));
                }
            }
        }
    }

    // 【補足】Flyway のマイグレーション履歴表（flyway_schema_history）だけがある DB は「新規 DB」ではないので、
    // テーブルを作らずに拒否し、履歴表も変更しないことを確認する。
    @Test
    void rejectsHistoryOnlyDatabaseBeforeCreatingTargetTables() throws Exception {
        DataSource source = source();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("CREATE TABLE flyway_schema_history (witness INT NOT NULL)");
            statement.execute("INSERT INTO flyway_schema_history VALUES (42)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            assertTrue(ManagedSchemaCatalog.tables(connection).isEmpty());
            try (var row = statement.executeQuery("SELECT witness FROM flyway_schema_history")) {
                assertTrue(row.next());
                assertEquals(42, row.getInt(1));
            }
        }
    }

    // 【補足】既存スキーマから列・インデックス・CHECK 制約が消えている場合、initialize() は自動修復せず拒否することを確認する。
    // 勝手に ALTER すると、原因不明の変更を隠したり、運用中のデータに予期せぬ影響を与えたりするため。
    @Test
    void rejectsColumnAndConstraintDriftWithoutRepairingIt() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("DROP INDEX idx_ma_read_session");
            statement.execute("ALTER TABLE ma_read_lease DROP COLUMN expires_at");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        DataSource missingConstraint = initialized();
        try (var connection = missingConstraint.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_operation DROP CONSTRAINT ck_ma_operation_kind");
        }
        assertThrows(
                IllegalStateException.class, () -> ManagedSchema.initialize(missingConstraint));
    }

    // 【補足】物理ストレージの範囲検索に必要なインデックスを 1 つずつ削除したそれぞれの DB、
    // NULL 許可列を NOT NULL に変えた DB、リソース GC 完了の CHECK 制約を消した DB のいずれも拒否されることを確認する。
    @Test
    void requiresIndexedPhysicalStorageScopesWithoutRepairingDrift() throws Exception {
        for (String index :
                Set.of(
                        "idx_ma_runtime_storage_alias_state",
                        "idx_ma_session_storage_scope",
                        "idx_ma_head_workspace",
                        "idx_ma_work_evidence",
                        "idx_ma_storage_owner_binding")) {
            DataSource source = initialized();
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                statement.execute("DROP INDEX " + index);
            }
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        }
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_runtime_binding ALTER COLUMN storage_id SET NOT NULL");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        DataSource missingCompletionCheck = initialized();
        try (var connection = missingCompletionCheck.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_session DROP CONSTRAINT ck_ma_session_resource_gc");
        }
        assertThrows(
                IllegalStateException.class,
                () -> ManagedSchema.initialize(missingCompletionCheck));
    }

    // 【補足】制約を「厳しくする」方向の変更（NULL 許可 → NOT NULL）もドリフトとして拒否することを確認する。
    // journal_revision は HARNESS 種別のヘッドでは NULL であるべき列なので、NOT NULL にすると正規の書き込みが失敗する。
    @Test
    void rejectsTightenedNullableControlHeadFields() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_session_head ALTER COLUMN journal_revision SET NOT NULL");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    // 【補足】時刻列（writer_lease_until）を BIGINT から DATETIME に変えた DB を拒否することを確認する（時刻はエポックミリ秒の契約）。
    @Test
    void rejectsDatetimeLeaseColumns() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_session_head ALTER COLUMN writer_lease_until DATETIME(0)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    // 【補足】同名の CHECK 制約を全く別の条件（claim_generation >= 0）で作り直した場合も拒否することを確認する。
    @Test
    void rejectsSameNameConstraintsWithDifferentRules() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_operation DROP CONSTRAINT ck_ma_operation_kind");
            statement.execute(
                    "ALTER TABLE ma_operation ADD CONSTRAINT ck_ma_operation_kind CHECK"
                            + " (claim_generation >= 0)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    // 【補足】MySQL では _utf8mb4'abc' のように「_文字セット名」を文字列の前に付ける表記があり、カタログ比較ではこれを無視する。
    // 'SESSION_RECORD' のようにアンダースコアを含む値を、その文字セット指定と誤認して読み飛ばさず、
    // 'SESSION_ATTACK' への変更をきちんと検出して拒否することを確認する。
    @Test
    void rejectsChangedUnderscoredOwnerKindInsteadOfTreatingItAsCharsetMetadata() throws Exception {
        DataSource source = initialized();
        String declaration =
                ManagedSchema.ddl()
                        .lines()
                        .filter(line -> line.contains("CONSTRAINT ck_ma_ref_owner CHECK"))
                        .findFirst()
                        .orElseThrow()
                        .trim()
                        .replaceFirst(",$", "");
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_resource_ref DROP CONSTRAINT ck_ma_ref_owner");
            statement.execute(
                    "ALTER TABLE ma_resource_ref ADD "
                            + declaration.replace("'SESSION_RECORD'", "'SESSION_ATTACK'"));
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    // 【補足】セッション ID はバイト単位で厳密に区別されることを確認する。
    // "session"・"session "（末尾スペース）・"SESSION" は別のセッションとして共存でき（照合順序による同一視が無い）、
    // テナントが違えば同じ "session" も別物として登録できる。CONTROL 種別のセッションは creator_actor_key が NULL。
    @Test
    void retainsBytePreciseTenantScopedSessionIdentities() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection()) {
            session(connection, "tenant", "session", "PUBLIC");
            session(connection, "tenant", "session ", "PUBLIC");
            session(connection, "tenant", "SESSION", "PUBLIC");
            session(connection, "another", "session", "CONTROL");
            session(connection, "third", "session", "PUBLIC");
            try (var statement = connection.createStatement();
                    var result =
                            statement.executeQuery(
                                    "SELECT tenant_id, session_id, creator_actor_key FROM"
                                            + " ma_session WHERE session_kind = 'CONTROL'")) {
                assertTrue(result.next());
                Map<String, Object> row = ManagedSchemaRows.read(result);
                assertEquals("another", row.get("tenant_id"));
                assertEquals("session", row.get("session_id"));
                assertNull(row.get("creator_actor_key"));
            }
        }
    }

    // 【補足】PUBLIC セッションを Workspace に結び付けるときは、workspace_id だけでなく世代・ストレージ・作業ディレクトリ・
    // 設定・ポリシーなど関連列をすべて同時に設定する必要がある（部分的な設定や context_revision の NULL 化、世代 0 は拒否）。
    // 一方、CONTROL セッションは workspace_id だけの設定が許される。
    @Test
    void requiresCompletePublicBindingsWhileAllowingControlOnlyBindings() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            session(connection, "tenant", "public", "PUBLIC");
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET workspace_id = 'workspace'"));
            statement.execute(
                    "UPDATE ma_session SET workspace_id = 'workspace',workspace_generation ="
                            + " 1,workspace_storage_id = 'storage',cwd_relative ="
                            + " '.',context_config_ref = 'config',context_revision ="
                            + " 1,workspace_config_ref = 'config',workspace_policy_ref = 'policy'");
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET context_revision = NULL"));
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET workspace_generation = 0"));
            session(connection, "tenant", "control", "CONTROL");
            statement.execute(
                    "UPDATE ma_session SET workspace_id = 'control-workspace'"
                            + " WHERE session_kind = 'CONTROL'");
        }
        ManagedSchema.validate(source);
    }

    // 【補足】「架空の値を作らない」ことを確認する。
    // - HARNESS 種別のセッションヘッドはジャーナルを持たないので、journal_revision 等は NULL のまま（0 を入れるのも拒否）
    // - ma_storage を ID だけで登録すると FENCE_ONLY（排他用の目印だけ）状態になり、physical_id は NULL。
    //   物理的な所有者情報なしに REGISTERED へ変えることは拒否される
    @Test
    void harnessBarrierHasNoInventedJournalAndStorageFenceHasNoInventedPhysicalOwner()
            throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "INSERT INTO ma_session_head"
                        + " (tenant_id,session_id,harness_session_id,head_kind,gmt_create,gmt_modified)"
                        + " VALUES ("
                        + "'tenant','harness','harness','HARNESS'," + ManagedSchemaTime.SQL_NOW + "," + ManagedSchemaTime.SQL_NOW + ")");
            try (var row =
                    statement.executeQuery(
                            "SELECT journal_revision,writer_generation,activation_epoch FROM"
                                    + " ma_session_head")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertNull(row.getObject(2));
                assertNull(row.getObject(3));
            }
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session_head SET journal_revision = 0"));
            statement.execute(
                    "INSERT INTO ma_storage (tenant_id,storage_id)"
                            + " VALUES ('tenant','storage')");
            try (var row =
                    statement.executeQuery(
                            "SELECT registration_state,physical_id FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals("FENCE_ONLY", row.getString(1));
                assertNull(row.getObject(2));
            }
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "UPDATE ma_storage SET registration_state = 'REGISTERED'"));
        }
    }

    // 【補足】テナントごとに既定（is_default=true）の Workspace は 1 つだけであること、
    // Workspace のアクセス権（ACL）の role は定義済みの値に完全一致する必要があり、末尾スペース付き 'READER ' は拒否されることを確認する。
    @Test
    void enforcesWorkspaceDefaultAndStrictAclRoles() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            workspace(statement, "first", true);
            assertThrows(SQLException.class, () -> workspace(statement, "second", true));
            workspace(statement, "second", false);
            statement.execute(
                    "INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role)"
                            + " VALUES ('tenant','first','actor','READER')");
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "INSERT INTO ma_workspace_access"
                                            + " (tenant_id,workspace_id,actor_id,role) VALUES"
                                            + " ('tenant','first','another','READER ' )"));
        }
    }

    // 【補足】ma_operation（非同期操作の台帳）の CHECK 制約を確認する。
    // - 出力公開系（OUTPUT_UPLOAD/VERIFY/FINISH）では生成列 publication_command_id に operation_id が入り、
    //   一意制約 uk_ma_publication_operation（スコープ＋publication_id＋publication_command_id）の対象になる。
    //   そのため同じキャプチャ・同じ operation_id "same" の OUTPUT_FINISH は OUTPUT_UPLOAD と衝突して拒否される。
    //   OBJECT_PUT / CAPTURE_GC は対象外なので同じ値でも登録できる
    // - 未定義の種別（ARBITRARY_WORKFLOW）や末尾スペース付き（"CLOSE "）は拒否
    // - claim_generation（取得世代）は負の値を拒否
    @Test
    void operationKindsCannotBypassCaptureRequestIdentityOrGenerationChecks() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            operation(statement, "one", "OUTPUT_UPLOAD", "same", "capture");
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "two", "OUTPUT_FINISH", "same", "capture"));
            operation(statement, "three", "OBJECT_PUT", "same", "capture");
            operation(statement, "four", "CAPTURE_GC", "same", "capture");
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "unknown", "ARBITRARY_WORKFLOW", "unknown", null));
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "padded", "CLOSE ", "padded", null));
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_operation SET claim_generation = -1"));
        }
    }

    // Server and Broker must admit every operation kind their routes write.
    // Server と Broker は、それぞれのルートが書き込むすべての操作種別を受け付ける必要がある。
    // 【補足】ManagedSchema.initialize() で作った DB と、Flyway マイグレーションで作った DB の両方で、
    // Java の列挙型 OperationKind の全値（＋文字列で書かれる WORKSPACE_CREATE）が CHECK 制約を通ることを確認する。
    // 列挙値を追加したのに DDL の CHECK を更新し忘れると、本番で INSERT が失敗するのをここで検出できる。
    @Test
    void theCurrentOperationKindCheckAdmitsEveryShippedKind() throws Exception {
        DataSource migrated = source();
        Flyway.configure()
                .dataSource(migrated)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        for (DataSource source : new DataSource[] {initialized(), migrated}) {
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                for (var kind : ManagedSchemaContract.OperationKind.values()) {
                    operation(statement, kind.name(), kind.name(), kind.name(), null);
                }
                // SshWorkspaceStore writes this kind as a plain string.
                // SshWorkspaceStore はこの種別を通常の文字列として書き込む。
                operation(statement, "WORKSPACE_CREATE", "WORKSPACE_CREATE",
                        "WORKSPACE_CREATE", null);
                assertThrows(SQLException.class,
                        () -> operation(statement, "unknown", "INPUT", "unknown", null));
            }
        }
    }

    // Every shipped receipt namespace must satisfy the length CHECK, including the
    // RESOURCE_ALLOCATE namespace used by session resource allocation.
    // 現行のすべての受領記録の名前空間が長さの CHECK 制約を満たす必要がある。セッションリソースの
    // 割り当てで使う RESOURCE_ALLOCATE も含む。
    // 【補足】上のテストと同じ考え方で、ReceiptNamespace 列挙型の全値が 2 種類の DB で受け付けられ、
    // 未定義の名前空間（RESOURCE_ALLOCATE_EXTRA）は拒否されることを確認する。
    @Test
    void theCurrentReceiptNamespaceCheckAdmitsEveryShippedNamespace() throws Exception {
        DataSource migrated = source();
        Flyway.configure()
                .dataSource(migrated)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        for (DataSource source : new DataSource[] {initialized(), migrated}) {
            try (var connection = source.getConnection()) {
                for (var namespace : ManagedSchemaContract.ReceiptNamespace.values()) {
                    receipt(connection, namespace.name(), namespace.name());
                }
                assertThrows(SQLException.class,
                        () -> receipt(connection, "unknown", "RESOURCE_ALLOCATE_EXTRA"));
            }
        }
    }

    // 【補足】フックの「1 回だけ実行」キー（hook_once_key）がセッション内で一意であること（2 件目は拒否）、
    // および外部キーが無いため、存在しないリソース 'missing' を参照する ma_resource_ref も挿入できる（整合性はアプリ側の責務）ことを確認する。
    @Test
    void hookOnceRemainsUniqueWithoutDatabaseForeignKeys() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            String prefix =
                    "INSERT INTO ma_session_record"
                        + " (tenant_id,workspace_id,session_id,domain,record_id,revision,gmt_create,record_resource_id,hook_once_key)"
                        + " VALUES ";
            statement.execute(
                    prefix
                            + "('tenant','workspace','session','hook','record1',1,0,'body','once')");
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    prefix
                                            + "('tenant','workspace','session','hook','record2',1,0,'body','once')"));
            statement.execute(
                    "INSERT INTO ma_resource_ref"
                        + " (owner_kind,owner_ref,owner_revision,resource_id,tenant_id,session_id,gmt_create)"
                        + " VALUES"
                        + " ('JOURNAL','scope',1,'missing','tenant','session'," + ManagedSchemaTime.SQL_NOW + ")");
            ManagedSchema.validate(source);
        }
    }

    // 【補足】ManagedSchemaRows.read() が BLOB/VARBINARY をバイト列のまま、CLOB を文字列に、識別子列 tenant_id を
    // 末尾スペースを保ったまま文字列に、TIMESTAMP を java.sql.Timestamp に変換することを確認する。
    @Test
    void jdbcRowAdapterPreservesBodiesAndAuthBytesAndNormalizesTemporalValues() throws Exception {
        try (var connection = source().getConnection();
                var statement = connection.createStatement();
                var row =
                        statement.executeQuery(
                                "SELECT CAST(X'0102' AS BLOB) AS inline_bytes, CAST('record' AS CLOB) AS record_json, CAST('tenant ' AS VARBINARY) AS tenant_id, CAST(X'0304' AS VARBINARY) AS record_bytes, CAST(CURRENT_TIMESTAMP(6) AS TIMESTAMP) AS observed_at")) {
            assertTrue(row.next());
            var values = ManagedSchemaRows.read(row);
            org.junit.jupiter.api.Assertions.assertArrayEquals(
                    new byte[] {1, 2}, (byte[]) values.get("inline_bytes"));
            org.junit.jupiter.api.Assertions.assertArrayEquals(
                    new byte[] {3, 4}, (byte[]) values.get("record_bytes"));
            assertEquals("record", values.get("record_json"));
            assertEquals("tenant ", values.get("tenant_id"));
            assertTrue(values.get("observed_at") instanceof java.sql.Timestamp);
        }
    }

    // 【補足】ManagedSchemaKeys.key(...) は複数の要素から 64 文字のハッシュキーを作る。次を確認する:
    // - ("ab","c") と ("a","bc") のように単純連結すると同じになる組でも別のキーになる（区切りの曖昧さが無い）
    // - 末尾スペース・大文字小文字・Unicode の合成文字（é）と分解文字（e + 結合アクセント）を正規化せず区別する
    // - 不正な UTF-16（対になっていないサロゲート \ud800）や要素 0 個は IllegalArgumentException
    @Test
    void tupleKeysDoNotNormalizeIdentityOrAmbiguouslyConcatenateComponents() {
        assertNotEquals(ManagedSchemaKeys.key("ab", "c"), ManagedSchemaKeys.key("a", "bc"));
        assertNotEquals(
                ManagedSchemaKeys.key("tenant", "session"),
                ManagedSchemaKeys.key("tenant", "session "));
        assertNotEquals(
                ManagedSchemaKeys.key("tenant", "SESSION"),
                ManagedSchemaKeys.key("tenant", "session"));
        assertNotEquals(ManagedSchemaKeys.key("é"), ManagedSchemaKeys.key("e\u0301"));
        assertEquals(64, ManagedSchemaKeys.key("identity").length());
        assertThrows(IllegalArgumentException.class, () -> ManagedSchemaKeys.key("\ud800"));
        assertThrows(IllegalArgumentException.class, ManagedSchemaKeys::key);
    }

    // 【補足】以下はテストデータ投入用の補助メソッド。session(): 指定テナント・ID・種別（PUBLIC/CONTROL）のセッションを 1 行追加する。
    private static void session(Connection connection, String tenant, String session, String kind)
            throws SQLException {
        try (var statement =
                connection.prepareStatement(
                        "INSERT INTO ma_session"
                            + " (tenant_id,session_id,agent_id,session_kind,gmt_create,gmt_modified)"
                            + " VALUES (?,?,?,?,0,0)")) {
            statement.setString(1, tenant);
            statement.setString(2, session);
            statement.setString(3, "agent");
            statement.setString(4, kind);
            statement.executeUpdate();
        }
    }

    private static void workspace(java.sql.Statement statement, String id, boolean isDefault)
            throws SQLException {
        statement.execute(
                "INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                        + "display_name,config_ref,policy_ref,state,is_default) VALUES ('tenant','"
                        + id
                        + "',1,'storage','Workspace','config','policy','ACTIVE',"
                        + isDefault
                        + ")");
    }

    // 【補足】ma_operation に 1 行追加する。key は operation_ref、kind は操作種別、id は operation_id、
    // capture は publication_id（null なら NULL）。値を SQL 文字列に直接埋め込むのはテスト専用だから。
    private static void operation(
            java.sql.Statement statement, String key, String kind, String id, String capture)
            throws SQLException {
        statement.execute(
                "INSERT INTO ma_operation"
                    + " (operation_ref,scope_kind,scope_id,operation_id,operation_kind,tenant_id,"
                    + "target_kind,target_id,request_digest,request_json,state,phase,publication_id,gmt_create,gmt_modified)"
                    + " VALUES ('"
                        + key
                        + "','SESSION','scope','"
                        + id
                        + "','"
                        + kind
                        + "','tenant','CAPTURE','target','digest','{}','PENDING','ADMITTED',"
                        + (capture == null ? "NULL" : "'" + capture + "'")
                        + ",0,0)");
    }

    private static DataSource initialized() {
        DataSource source = source();
        ManagedSchema.initialize(source);
        return source;
    }

    private static void receipt(Connection connection, String key, String namespace)
            throws SQLException {
        try (var statement =
                connection.prepareStatement(
                        "INSERT INTO ma_request_receipt (receipt_key, namespace,"
                            + " tenant_id, scope_kind, scope_ref, scope_id, idempotency_key,"
                            + " idempotency_digest, request_digest, state, gmt_create, gmt_modified)"
                            + " VALUES (?, ?, 'tenant', 'ACTOR', '"
                            + ManagedIdentityRefs.receiptScopeRef("tenant", "actor")
                            + "', 'actor', ?, ?, 'digest', 'PENDING', 1, 1)")) {
            statement.setString(1, ManagedSchemaKeys.key(key));
            statement.setString(2, namespace);
            statement.setString(3, key);
            statement.setString(4, ManagedSchemaKeys.key(key));
            statement.executeUpdate();
        }
    }

    // 【補足】テストごとに独立した空の H2 インメモリ DB（MySQL 互換モード・識別子は小文字）を返す。
    // initialized() はこれに ManagedSchema.initialize() を適用したもの。
    private static DataSource source() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }
}
