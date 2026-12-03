package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session ごとの MCP サーバー設定（hosted-mcp-settings。どの MCP サーバーを
// 有効／無効／削除済みにしたか）の保存と読み出し（ManagedMcpSettings）を、Spring Boot＋H2 で検証するテスト。
// - 設定は config_install ドメインのレコードとして Session ジャーナルに追記され、ManagedMcpSettings.find() が
//   索引（ma_session_record）と本体（ma_resource）を突き合わせて最新の設定を返す。
// - 読み出し時に本体の改ざん・不整合（長さ・ダイジェスト・スコープ違い）を検出すること、
//   書き込み時にプランモードや実行中 Turn と衝突しないことも確認する。
// ManagedMcpSettingsMySqlIT がこのクラスを継承し、同じテストを MySQL で実行する。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedMcpSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-mcp-settings;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedMcpSettingsStoreTest {
    @Autowired private JdbcManagedSessionStore store;
    @Autowired private AgentStateStore sessions;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Qualifier("managedAgentTransactionManager")
    @Autowired private PlatformTransactionManager transactionManager;

    // 【補足】一連の流れを検証する:
    // 1. 設定（docs サーバー enabled）をコミット → find() で同じ内容が読める。
    // 2. disabled に更新 → 新しく作った JdbcTemplate でも読める（キャッシュに頼らず DB から読む）。他テナントからは null。
    // 3. 診断用の読み出し（diagnosticConfigRef / readRecordResource）も同じ内容を返し、他テナントからは空。
    // 4. hasMcpServers(): 無効化されていても Shell プロファイルの Session は「MCP の後始末義務がある」ので true。
    //    エージェント定義が見つからない場合は例外、READ プロファイルでは false。
    // 5. 古い前提（revision 2 を first から作る）の書き込みは拒否され、設定は disabled のまま。
    // 6. 本体のバイト列を壊すと find() が例外を投げる（壊れたデータを黙って返さない）。
    @Test
    void settingsSurviveReaderRecreationAndDisabledSelectionsRetainTheMcpOwnerObligation() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        journal.commit(request);
        journal.committed(request);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(first.toString()));
        ObjectNode disabled = settings(2, "disabled", first);
        var disable = journal.requestOrdinary(disabled.path("operationId").asText(), "config_install", disabled,
                event -> {}, records -> records, 0);
        journal.commit(disable);
        journal.committed(disable);
        assertThat(ManagedMcpSettings.find(new JdbcTemplate(jdbc.getDataSource()), "tenant", id)).isEqualTo(json.readTree(disabled.toString()));
        assertThat(ManagedMcpSettings.find(jdbc, "other-tenant", id)).isNull();
        var diagnostics = new JdbcManagedExtensionRecordStore(jdbc, sessions);
        JsonNode configRef = diagnostics.diagnosticConfigRef("tenant", id).orElseThrow();
        assertThat(diagnostics.readRecordResource("tenant", id, configRef)).isEqualTo(json.readTree(disabled.toString()));
        assertThat(diagnostics.diagnosticConfigRef("other-tenant", id)).isEmpty();
        SessionRecord session = mock(SessionRecord.class);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn(id);
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        assertThat(sessions.hasMcpServers(session)).isTrue();
        when(session.agentDefinitionDigest()).thenReturn("a".repeat(64));
        when(session.agentId()).thenReturn("missing-definition");
        when(session.agentRevision()).thenReturn("1");
        assertThatThrownBy(() -> sessions.hasMcpServers(session)).isInstanceOf(ManagedAgentException.class);
        when(session.agentDefinitionDigest()).thenReturn(null);
        when(session.toolProfile()).thenReturn("hosted-workspace-read/1");
        assertThat(sessions.hasMcpServers(session)).isFalse();
        ObjectNode stale = settings(2, "removed", first);
        var staleRequest = journal.requestOrdinary(stale.path("operationId").asText(), "config_install", stale,
                event -> {}, records -> records, 0);
        assertThatThrownBy(() -> journal.commit(staleRequest)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(disabled.toString()));
        jdbc.update("UPDATE ma_resource SET inline_bytes=? WHERE tenant_id=? AND session_id=? AND resource_id=?",
                new byte[] {1}, "tenant", id, ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(disabled)));
        assertThatThrownBy(() -> ManagedMcpSettings.find(jdbc, "tenant", id)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】@ValueSource の文字列ごとに 1 回ずつ実行するパラメータ化テスト。
    // 索引行のテナント／Session／ドメイン／レコード ID のどれか 1 つでも正規の値と違えば、find() は null
    // （設定なし）を返すことを確認する。別の行を誤って読まないための厳密なキー一致の検証。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"tenant", "session", "domain", "id"})
    void findRequiresTheCanonicalRecordKeyAndAllRawScopeFields(String mismatch) throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        journal.commit(request);
        journal.committed(request);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(first.toString()));
        String update = switch (mismatch) {
            case "tenant" -> "UPDATE ma_session_record SET tenant_id = ?";
            case "session" -> "UPDATE ma_session_record SET session_id = ?";
            case "domain" -> "UPDATE ma_session_record SET domain = ?";
            case "id" -> "UPDATE ma_session_record SET record_id = ?";
            default -> throw new AssertionError(mismatch);
        };
        jdbc.update(update + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                "c".repeat(36), "tenant", id, ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isNull();
    }

    // 【補足】索引は正しいが、指す本体が欠落・スコープ違い・長さ／ダイジェスト不一致・リビジョン不一致の場合は、
    // null ではなく InvalidRecordException で失敗することを確認する（データ破損を「設定なし」と誤認しないため）。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"missing", "tenant", "session", "workspace", "length", "digest", "revision"})
    void canonicalLookupStillRejectsCorruptOrUnjoinedSettingsResources(String corruption) throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        journal.commit(request);
        journal.committed(request);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(first.toString()));
        String resource = ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(first));
        switch (corruption) {
            case "missing" -> jdbc.update("UPDATE ma_session_record SET record_resource_id = 'missing'"
                    + " WHERE tenant_id = ? AND session_id = ? AND domain = ?", "tenant", id, ManagedMcpSettings.DOMAIN);
            case "tenant" -> jdbc.update("UPDATE ma_resource SET tenant_id = 'other-tenant'"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", "tenant", id, resource);
            case "session" -> jdbc.update("UPDATE ma_resource SET session_id = 'other-session'"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", "tenant", id, resource);
            case "workspace" -> jdbc.update("UPDATE ma_resource SET workspace_id = 'other-workspace'"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", "tenant", id, resource);
            case "length" -> jdbc.update("UPDATE ma_resource SET byte_length = byte_length + 1"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", "tenant", id, resource);
            case "digest" -> jdbc.update("UPDATE ma_resource SET sha256 = ?"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", "c".repeat(64), "tenant", id, resource);
            case "revision" -> jdbc.update("UPDATE ma_session_record SET revision = revision + 1"
                    + " WHERE tenant_id = ? AND session_id = ? AND domain = ?", "tenant", id, ManagedMcpSettings.DOMAIN);
            default -> throw new AssertionError(corruption);
        }
        assertThatThrownBy(() -> ManagedMcpSettings.find(jdbc, "tenant", id))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】MCP 設定（従来経路）では、リビジョンを重ねてもリソース参照行（ma_resource_ref）は 1 行のまま置き換わることを確認する。
    @Test
    void legacySettingsRevisionsReplaceTheirProjectionRowInsteadOfAccumulating() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        journal.commit(request);
        journal.committed(request);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind='SESSION_RECORD' AND session_id=?",
                Integer.class, id)).isEqualTo(1);
        ObjectNode second = settings(2, "disabled", first);
        var disable = journal.requestOrdinary(second.path("operationId").asText(), "config_install", second,
                event -> {}, records -> records, 0);
        journal.commit(disable);
        journal.committed(disable);
        // R2-5: the legacy path needs no closure, so it replaces the superseded
        // projection row — two revisions still leave exactly one row rather than
        // accumulating one per revision for the Session's whole life.
        // R2-5。従来の経路は参照先をすべて保持する必要がなく、古い投影行を置き換える。2 リビジョン後も
        // 残る行はちょうど 1 件で、セッションの存続中にリビジョンごとの行が蓄積することはない。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind='SESSION_RECORD' AND session_id=?",
                Integer.class, id)).isEqualTo(1);
    }

    // 【補足】削除済みサーバーの「墓標（tombstone、state=removed の記録）」の保持数に上限があることを確認する。
    // 有効 32 件＋削除済み 64 件（64KiB 未満）は保存・読み出しでき、そこへ削除済みを 1 件足すと require() が拒否する。
    // 墓標が無制限に増えて設定レコードが肥大化するのを防ぐため。
    @Test
    void boundsRetainedTombstonesAtThePersistenceBoundary() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode settings = settingsWithServers(32, 64);
        assertThat(json.writeValueAsBytes(settings).length).isLessThan(64 * 1024);
        var request = journal.requestOrdinary(settings.path("operationId").asText(), "config_install", settings,
                event -> {}, records -> records, 0);
        journal.commit(request);
        journal.committed(request);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(settings.toString()));

        ObjectNode overfilled = settings.deepCopy();
        overfilled.withArray("servers").addObject()
                .put("serverId", "x".repeat(128))
                .put("serverRevision", 9_007_199_254_740_990L)
                .put("definitionDigest", "a".repeat(64))
                .put("state", "removed");
        assertThatThrownBy(() -> ManagedMcpSettings.require(overfilled))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】(1) サーバー定義に起動コマンド（command。秘匿され得る「レシピ」）を含む設定はコミットできない。
    // (2) previousRecordRef のダイジェストが前のレコードと一致しない（前任が壊れている）設定もコミットできない。
    // どちらの場合も保存済みの設定は変わらない。
    @Test
    void recipesAndBrokenPredecessorsCannotCommitAnOverride() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode invalid = settings(1, "enabled", null);
        ((ObjectNode) invalid.path("servers").get(0)).put("command", "private-recipe");
        var request = journal.requestOrdinary(invalid.path("operationId").asText(), "config_install", invalid,
                event -> {}, records -> records, 0);
        assertThatThrownBy(() -> journal.commit(request)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isNull();
        ObjectNode first = settings(1, "enabled", null);
        var committed = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        journal.commit(committed);
        journal.committed(committed);
        ObjectNode invalidPrevious = settings(2, "disabled", first);
        ((ObjectNode) invalidPrevious.path("previousRecordRef")).put("digest", "c".repeat(64));
        var broken = journal.requestOrdinary(invalidPrevious.path("operationId").asText(), "config_install", invalidPrevious,
                event -> {}, records -> records, 0);
        assertThatThrownBy(() -> journal.commit(broken)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(first.toString()));
    }

    // 【補足】ロック待ちと「勝者の結果を読む」ことの検証:
    // 1. 別トランザクションで ma_session 行を SELECT ... FOR UPDATE でロックし、プランモードを有効にする。
    // 2. そのロック中に仮想スレッド（Java 21 の virtual thread）で設定のコミットを開始 → 100ms では終わらない（ロック待ち）。
    // 3. ロック側がコミットした後、待っていたコミットはプランモード有効を読み取り unsupported_feature で拒否される。
    // 古い値で判定して通してしまう（lost update）ことがないことを確かめている。
    @Test
    void intentWaitsForThePlanAdmissionRowLockAndReadsItsCommittedWinner() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<?>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            new TransactionTemplate(transactionManager).executeWithoutResult(status -> {
                jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=? FOR UPDATE",
                        String.class, "tenant", id);
                jdbc.update("UPDATE ma_session SET is_plan_enabled=TRUE, selected_approval_mode='default', approval_revision=1"
                        + " WHERE tenant_id=? AND session_id=?", "tenant", id);
                pending.set(executor.submit(() -> {
                    started.countDown();
                    return journal.commit(request);
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(error);
                }
                assertThatThrownBy(() -> pending.get().get(100, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
            });
            assertThatThrownBy(() -> pending.get().get(10, TimeUnit.SECONDS)).isInstanceOfSatisfying(ExecutionException.class,
                    error -> assertThat(error.getCause()).isInstanceOfSatisfying(ManagedAgentException.class,
                            refusal -> assertThat(refusal.getCode()).isEqualTo("unsupported_feature")));
        }
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isNull();
    }

    // 【補足】コミット直前に再確認される条件: プランモード有効なら unsupported_feature、
    // 受付済み（ACCEPTED）の Turn があれば turn_active で拒否。Turn が COMPLETED になればコミットできる。
    // Turn 実行中に MCP 設定が変わると、モデルが使えるツールが途中で変わってしまうため。
    @Test
    void settingsIntentRechecksPlanAndTurnAdmissionBeforeItCommits() throws Exception {
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id);
        ObjectNode first = settings(1, "enabled", null);
        var request = journal.requestOrdinary(first.path("operationId").asText(), "config_install", first,
                event -> {}, records -> records, 0);
        jdbc.update("UPDATE ma_session SET is_plan_enabled=TRUE, selected_approval_mode='default', approval_revision=1"
                + " WHERE tenant_id=? AND session_id=?", "tenant", id);
        assertThatThrownBy(() -> journal.commit(request)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("unsupported_feature"));
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isNull();
        jdbc.update("UPDATE ma_session SET is_plan_enabled=FALSE WHERE tenant_id=? AND session_id=?", "tenant", id);
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'turn', ?, '[]', 'digest', 'ACCEPTED', 1, 1)", "tenant", id, UUID.randomUUID().toString());
        assertThatThrownBy(() -> journal.commit(request)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isNull();
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", "tenant", id);
        journal.commit(request);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id)).isEqualTo(json.readTree(first.toString()));
    }

    // 【補足】ジャーナルを開いて Session を作り、公開（PUBLIC）のワークスペース Shell Session の列値に書き換える。
    private ExtensionRecordJournal publicJournal(String id) {
        var journal = new ExtensionRecordJournal(store, "tenant", "workspace", id).open();
        jdbc.update("UPDATE ma_session SET session_kind='PUBLIC', agent_id='qwen-code', workspace_id=?,"
                + " workspace_generation=1, workspace_storage_id='storage', cwd_relative='.', context_config_ref=?,"
                + " context_revision=1, workspace_config_ref=?, workspace_policy_ref=?,"
                + " tool_profile='hosted-workspace-shell/1' WHERE tenant_id=? AND session_id=?",
                "workspace", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF, "tenant", id);
        return journal;
    }

    // 【補足】docs サーバー 1 件の MCP 設定レコードを作る。revision 1 は add コマンド（サーバー定義付き）、
    // それ以外は disable コマンドで、previous があれば previousRecordRef にそのハッシュ参照を入れる。
    private ObjectNode settings(long revision, String state, JsonNode previous) throws Exception {
        String operation = UUID.randomUUID().toString();
        ObjectNode result = json.createObjectNode().put("kind", "hosted-mcp-settings").put("schemaVersion", 1)
                .put("operationId", operation).put("revision", revision);
        result.putArray("servers").addObject().put("serverId", "docs").put("serverRevision", 1)
                .put("definitionDigest", "a".repeat(64)).put("state", state);
        var command = result.putObject("command").put("operationId", operation).put("actorKey", "b".repeat(64))
                .put("action", revision == 1 ? "add" : "disable").put("serverId", "docs").put("expectedRevision", revision - 1);
        if (revision == 1) {
            command.putObject("server").put("serverId", "docs").put("serverRevision", 1).put("definitionDigest", "a".repeat(64));
        }
        if (previous == null) {
            result.putNull("previousRecordRef");
        } else {
            byte[] bytes = json.writeValueAsBytes(previous);
            result.putObject("previousRecordRef").put("resourceId", ExtensionRecordJournal.resourceId(bytes))
                    .put("kind", "managed-config_install").put("schemaVersion", 1).put("byteLength", bytes.length)
                    .put("digest", DigestUtils.sha256Hex(bytes));
        }
        return result;
    }

    // 【補足】有効系 live 件＋削除済み removed 件のサーバーを持つ設定を作る（上限検証用）。
    // serverRevision の 9_007_199_254_740_990 は JavaScript の安全な整数上限（2^53-1）付近の値で、ID も最大長 128 文字にして最大サイズを作る。
    private ObjectNode settingsWithServers(int live, int removed) {
        String operation = UUID.randomUUID().toString();
        ObjectNode result = json.createObjectNode().put("kind", "hosted-mcp-settings").put("schemaVersion", 1)
                .put("operationId", operation).put("revision", 1);
        var servers = result.putArray("servers");
        for (int index = 0; index < live + removed; index++) {
            servers.addObject()
                    .put("serverId", serverId(index < live ? "live-" : "removed-", index))
                    .put("serverRevision", 9_007_199_254_740_990L)
                    .put("definitionDigest", "a".repeat(64))
                    .put("state", index == 0 ? "enabled" : index < live ? "disabled" : "removed");
        }
        var command = result.putObject("command").put("operationId", operation).put("actorKey", "b".repeat(64))
                .put("action", "add").put("serverId", serverId("live-", 0)).put("expectedRevision", 0);
        command.putObject("server").put("serverId", serverId("live-", 0))
                .put("serverRevision", 9_007_199_254_740_990L).put("definitionDigest", "a".repeat(64));
        result.putNull("previousRecordRef");
        return result;
    }

    private static String serverId(String prefix, int index) {
        String id = prefix + index;
        return id + "x".repeat(128 - id.length());
    }
}
