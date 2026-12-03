package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: JdbcManagedSessionStore の「物理フェンス（physical fence）」を検証する。
// 用語:
// - ワークスペースの実体（ディスク上のストレージ）は ma_storage_owner の physical_id で表され、
//   mount_state が 'FENCED' になると「物理的に凍結」された状態（例: 移行・退役作業中）。
// - ライター（writer）は 1 セッションにつき 1 つだけ書き込み権を持つプロセス。acquireWriter() で取得し、
//   writerGeneration（世代番号）とトークンで本人確認する。
// 検証したいこと: 凍結中は新しい書き込み（ジャーナル commit・ツール結果の公開・新セッション作成）を拒否するが、
// すでにコミット済みの要求の再送（replay、冪等性のため）や封印（seal）は許可すること。
// 既定は H2（MySQL 互換モード）で動き、ManagedSessionPhysicalFenceMySqlIT が dataSource() を差し替えて MySQL で再実行する。
// そのため jdbc / transactions などは protected で子クラスからも使えるようにしている。
class ManagedSessionPhysicalFenceTest {
    private static final String TOKEN = "physical-fence-writer-token-0123456789";
    private static final String TENANT = "physical-tenant";
    private static final String SESSION = "physical-session";
    private static final String STORAGE = "second-alias";
    protected ManagedSchemaJdbcTemplate jdbc;
    protected TransactionTemplate transactions;
    protected JdbcManagedSessionStore sessions;
    protected long generation;
    protected final String physical = WorkspaceTestStorage.key(TENANT, STORAGE);

    // 【補足】テストごとにランダム名の H2 インメモリ DB を返す。MySQL 版の子クラスがオーバーライドする。
    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:physical-fence-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】各テスト前の共通準備:
    // 1. スキーマを作成し、セッション "physical-session" のライターを取得して世代番号を保存する。
    // 2. セッションをストレージ別名 "second-alias" に紐付け、ma_storage に登録済み（REGISTERED）として登録する。
    // 3. 同じ物理ストレージの所有者（ma_storage_owner）を別テナント "first-tenant" の別名として READY で作る。
    //    → 1 つの物理ストレージを複数の論理別名が共有する状況。フェンスは物理側（owner）の mount_state で判定される。
    @BeforeEach
    void setup() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        generation =
                transactions
                        .execute(
                                status ->
                                        sessions.acquireWriter(
                                                TENANT,
                                                SESSION,
                                                TOKEN,
                                                new ManagedSessionStoreModels.AcquireWriterRequest(
                                                        "workspace", "writer", 60_000L)))
                        .writerGeneration();
        jdbc.update(
                "UPDATE ma_session SET workspace_storage_id = ? WHERE tenant_id = ? AND session_id"
                        + " = ?",
                STORAGE,
                TENANT,
                SESSION);
        jdbc.update(
                "INSERT INTO ma_storage (tenant_id, storage_id,"
                        + " physical_id, storage_kind, registration_state, registration_revision,"
                        + " registration_json) VALUES (?, ?, ?, 'LOCAL', 'REGISTERED', 1,"
                        + " '{}')",
                TENANT,
                STORAGE,
                physical);
        jdbc.update(
                "INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id,"
                        + " storage_id, mount_state) VALUES (?, 'LOCAL', 'first-tenant',"
                        + " 'first-alias', 'READY')",
                physical);
    }

    // 【補足】ManagedSchemaJdbcTemplate が、DB エンジン（H2/MySQL）に関係なく、不正な Unicode
    // （孤立サロゲート "\ud800"）を SQL パラメータとして渡す前に IllegalArgumentException で拒否することを確認する。
    // DB 側の暗黙変換で別の文字列に化けて ID が衝突するのを、アプリ側の境界で防ぐため。
    @Test
    void jdbcStringBoundaryRejectsMalformedUnicodeOnEveryEngine() {
        assertThatThrownBy(
                        () ->
                                jdbc.update(
                                        "UPDATE ma_session SET workspace_id = ? WHERE tenant_id = ?"
                                            + " AND session_id = ?",
                                        "\ud800",
                                        TENANT,
                                        SESSION))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT workspace_id FROM ma_session WHERE tenant_id = ? AND"
                                    + " session_id = ?",
                                String.class,
                                TENANT,
                                SESSION))
                .isNull();
    }

    // 【補足】物理ストレージを FENCED にした後、既にライター権を持っていても
    // commit / lockPublicationWriter / publishToolResult はすべて "Workspace" を含むエラーで拒否され、
    // ジャーナル・リソース・トランザクション記録が一切増えないこと。一方で sealWriter（ライターを封印して
    // 書き込みを締め切る操作）は許可され SEALED になること。凍結中でも安全に後片付けできるようにするため。
    @Test
    void physicalFreezeRejectsExistingWriterMutationsButAllowsSealing() throws Exception {
        jdbc.update(
                "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = ?",
                physical);
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.commit(TENANT, SESSION, TOKEN, genesis())))
                .hasMessageContaining("Workspace");
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.lockPublicationWriter(
                                                        TENANT,
                                                        "workspace",
                                                        SESSION,
                                                        "writer",
                                                        generation,
                                                        TOKEN)))
                .hasMessageContaining("Workspace");
        var result = result();
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.publishToolResult(
                                                        TENANT, SESSION, TOKEN, result)))
                .hasMessageContaining("Workspace");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT journal_revision FROM ma_session_head WHERE tenant_id = ?"
                                        + " AND session_id = ?",
                                Long.class,
                                TENANT,
                                SESSION))
                .isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class))
                .isZero();
        assertThat(
                        transactions
                                .execute(
                                        status ->
                                                sessions.sealWriter(
                                                        TENANT,
                                                        SESSION,
                                                        TOKEN,
                                                        new ManagedSessionStoreModels
                                                                .SealWriterRequest(
                                                                "workspace", "writer", generation)))
                                .state())
                .isEqualTo("SEALED");
    }

    // 【補足】凍結前にコミット済みの要求を凍結後に同じ内容で再送すると、新規書き込みではなく
    // 「再送（replayed=true）」として同じ journalRevision が返ること（クライアントのリトライが凍結で失敗扱いに
    // ならないようにするため）。一方、新しい commandId の要求は拒否され、記録は 1 件のまま。
    @Test
    void committedJournalReplayRemainsAvailableDuringPhysicalFreeze() {
        var request = genesis();
        var committed =
                transactions.execute(status -> sessions.commit(TENANT, SESSION, TOKEN, request));
        jdbc.update(
                "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = ?",
                physical);
        var replay =
                transactions.execute(status -> sessions.commit(TENANT, SESSION, TOKEN, request));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.journalRevision()).isEqualTo(committed.journalRevision());
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.commit(
                                                        TENANT,
                                                        SESSION,
                                                        TOKEN,
                                                        genesis("new-command"))))
                .hasMessageContaining("Workspace");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ? AND"
                                        + " session_id = ?",
                                Integer.class,
                                TENANT,
                                SESSION))
                .isEqualTo(1);
    }

    // 【補足】論理側の退役（ma_storage.registration_state = 'RETIRING'）と物理フェンスの違いを確認する。
    // 退役中は新しいライターの取得（acquireWriter）は拒否されるが、物理所有者はまだ READY なので、
    // 既に許可済みのライターによる commit・公開ロック・最終ツール結果の公開は引き続き成功する。
    // 退役を始めても実行中のターンの最終結果を失わないための仕様。
    @Test
    void logicalRetirementAllowsAdmittedFinalResultsWhilePhysicalOwnerIsOpen() throws Exception {
        jdbc.update(
                "UPDATE ma_storage SET registration_state = 'RETIRING', fence_operation_id ="
                        + " 'retirement' WHERE tenant_id = ? AND storage_id = ?",
                TENANT, STORAGE);
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.acquireWriter(
                                                        TENANT,
                                                        SESSION,
                                                        TOKEN,
                                                        new ManagedSessionStoreModels
                                                                .AcquireWriterRequest(
                                                                "workspace", "writer", 60_000L))))
                .hasMessageContaining("Workspace");
        assertThat(
                        transactions
                                .execute(
                                        status ->
                                                sessions.commit(TENANT, SESSION, TOKEN, genesis()))
                                .journalRevision())
                .isEqualTo(1);
        var publicationWriter =
                transactions.execute(
                        status ->
                                sessions.lockPublicationWriter(
                                        TENANT, "workspace", SESSION, "writer", generation, TOKEN));
        assertThat(publicationWriter).isNotNull();
        var result = result();
        assertThat(
                        transactions
                                .execute(
                                        status ->
                                                sessions.publishToolResult(
                                                        TENANT, SESSION, TOKEN, result))
                                .resourceId())
                .isEqualTo("final-result");
    }

    // 【補足】セッション側に workspace_storage_id が無い「コントロール（control）ライター」の場合でも、
    // ma_workspace に登録されたワークスペースのストレージを辿って同じ物理フェンスが効くことを確認する。
    // 中身は physicalFreezeRejectsExistingWriterMutationsButAllowsSealing() を再利用している。
    @Test
    void controlWriterUsesItsRegisteredWorkspacePhysicalFence() throws Exception {
        jdbc.update(
                "UPDATE ma_session SET workspace_storage_id = NULL WHERE tenant_id = ? AND"
                        + " session_id = ?",
                TENANT,
                SESSION);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?,"
                        + " 'workspace', 1, ?, 'Control workspace', 'config', 'policy', 'ACTIVE')",
                TENANT,
                STORAGE);
        physicalFreezeRejectsExistingWriterMutationsButAllowsSealing();
    }

    // 【補足】登録済みワークスペースに対してライターを取得すると、許可を出す前に ma_session へ
    // workspace_id と検証済みの workspace_storage_id が保存されること。さらに物理フェンス後は
    // 新しいセッションのライター取得が拒否され、セッション行も作られない（"not-created" が 0 件）こと。
    @Test
    void registeredControlWriterPersistsItsVerifiedStorageBindingBeforeGrant() {
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?,"
                        + " 'workspace', 1, ?, 'Control workspace', 'config', 'policy', 'ACTIVE')",
                TENANT,
                STORAGE);
        transactions.execute(
                status ->
                        sessions.acquireWriter(
                                TENANT,
                                "registered-control",
                                TOKEN,
                                new ManagedSessionStoreModels.AcquireWriterRequest(
                                        "workspace", "writer", 60_000L)));
        var control =
                jdbc.queryForMap(
                        "SELECT workspace_id, workspace_storage_id FROM ma_session WHERE tenant_id"
                                + " = ? AND session_id = ?",
                        TENANT,
                        "registered-control");
        assertThat(control.get("workspace_id")).isEqualTo("workspace");
        assertThat(control.get("workspace_storage_id")).isEqualTo(STORAGE);
        jdbc.update(
                "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = ?",
                physical);
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.acquireWriter(
                                                        TENANT,
                                                        "not-created",
                                                        TOKEN,
                                                        new ManagedSessionStoreModels
                                                                .AcquireWriterRequest(
                                                                "workspace", "writer", 60_000L))))
                .hasMessageContaining("Workspace");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id"
                                        + " = ?",
                                Integer.class,
                                TENANT,
                                "not-created"))
                .isZero();
    }

    // 【補足】ManagedAgentStore（公開 API 側のストア）経由のセッション作成にもフェンスが効くことを確認する。
    // 1. ワークスペースとアクセス権（OPERATOR）を用意し、親セッションと子セッションを作る。
    // 2. 物理ストレージを FENCED にする。
    // 3. 同じ冪等キーでの子セッション作成の再送は、同じ sessionId を replayed=true で返す（成功扱い）。
    // 4. 新しい子セッション・新しい親セッションの作成は "Workspace" エラーで拒否される。
    // 5. 親の子セッションは 1 件のまま。
    @Test
    void physicalFreezeBlocksNewPublicAndChildSessionsButPreservesChildReplay() {
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?,"
                        + " 'workspace', 1, ?, 'Parent workspace', ?, ?, 'ACTIVE')",
                TENANT,
                STORAGE,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES"
                        + " (?, 'workspace', ?, 'OPERATOR')",
                TENANT,
                ManagedWorkspaceRegistry.actorKey(TENANT, "actor"));
        var publicStore =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new com.fasterxml.jackson.databind.ObjectMapper(),
                        java.time.Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var selection =
                new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection("workspace", ".");
        var parent =
                transactions
                        .execute(
                                status ->
                                        publicStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                                .tenantId(TENANT)
                                                .actorId("actor")
                                                .idempotencyKey("parent")
                                                .requestDigest("digest")
                                                .agentId("qwen-code")
                                                .title("parent")
                                                .selection(selection)
                                                .build()))
                        .sessionId();
        var lineage = new StoreModels.SessionLineage(parent, parent, "run", 1);
        var child =
                transactions
                        .execute(
                                status ->
                                        publicStore.insertChildSessionCommand(
                                                TENANT, parent, "child", "digest", "child",
                                                List.of(), null, lineage))
                        .sessionId();
        jdbc.update(
                "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = ?",
                physical);
        var replay =
                transactions.execute(
                        status ->
                                publicStore.insertChildSessionCommand(
                                        TENANT, parent, "child", "digest", "child", List.of(), null,
                                        lineage));
        assertThat(replay.sessionId()).isEqualTo(child);
        assertThat(replay.replayed()).isTrue();
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                publicStore.insertChildSessionCommand(
                                                        TENANT,
                                                        parent,
                                                        "second-child",
                                                        "digest",
                                                        "child",
                                                        List.of(),
                                                        null,
                                                        new StoreModels.SessionLineage(
                                                                parent, parent, "second-run", 1))))
                .hasMessageContaining("Workspace");
        assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                publicStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                                        .tenantId(TENANT)
                                                        .actorId("actor")
                                                        .idempotencyKey("second-parent")
                                                        .requestDigest("digest")
                                                        .agentId("qwen-code")
                                                        .title("parent")
                                                        .selection(selection)
                                                        .build())))
                .hasMessageContaining("Workspace");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND"
                                        + " parent_session_id = ?",
                                Integer.class,
                                TENANT,
                                parent))
                .isEqualTo(1);
    }

    // 【補足】MySQL 版（ManagedSessionPhysicalFenceMySqlIT）から呼ばれるシナリオ本体（@Test が無いので
    // H2 では単独実行されない）。手順:
    // 1. トランザクション内で mount_state を読み READY を確認（ここで REPEATABLE READ のスナップショットが確定）。
    // 2. 別コネクション（= 別トランザクション）で FENCED に更新してコミットする。
    // 3. 元のトランザクションで lockPublicationWriter を呼ぶと、古いスナップショットの READY を信じずに
    //    最新状態（ロック付き読み取り、SELECT ... FOR UPDATE 等【推測】）を見て拒否されること。
    protected void rejectsAConcurrentFenceAfterRepeatableReadSnapshot() {
        transactions.executeWithoutResult(
                status -> {
                    assertThat(
                                    jdbc.queryForObject(
                                            "SELECT mount_state FROM ma_storage_owner WHERE"
                                                    + " physical_id = ?",
                                            String.class,
                                            physical))
                            .isEqualTo("READY");
                    try (var independent = jdbc.getDataSource().getConnection();
                            var freeze =
                                    independent.prepareStatement(
                                            "UPDATE ma_storage_owner SET mount_state = 'FENCED'"
                                                    + " WHERE physical_id = ?")) {
                        freeze.setString(1, physical);
                        assertThat(freeze.executeUpdate()).isEqualTo(1);
                    } catch (java.sql.SQLException error) {
                        throw new IllegalStateException(error);
                    }
                    assertThatThrownBy(
                                    () ->
                                            sessions.lockPublicationWriter(
                                                    TENANT,
                                                    "workspace",
                                                    SESSION,
                                                    "writer",
                                                    generation,
                                                    TOKEN))
                            .hasMessageContaining("Workspace");
                });
    }

    // 【補足】セッション作成直後の最初のジャーナル commit（genesis）要求を作るヘルパー。
    private ManagedSessionStoreModels.CommitTransactionRequest genesis() {
        return genesis("command-genesis");
    }

    // 【補足】JSONL 形式の 2 レコード（実行エンジン情報とセッションヘッダー）を Base64 で埋め込み、
    // SHA-256 ダイジェストを付けた commit 要求を作る。commandId を変えると「別の新しい要求」になる。
    private ManagedSessionStoreModels.CommitTransactionRequest genesis(String commandId) {
        byte[] records =
                ("{\"subtype\":\"session_execution_engine\"}\n"
                                + "{\"subtype\":\"managed_session_header_v1\"}\n")
                        .getBytes(StandardCharsets.UTF_8);
        return new ManagedSessionStoreModels.CommitTransactionRequest(
                "workspace",
                "writer",
                generation,
                0,
                0,
                "transaction-genesis",
                "session.create",
                commandId,
                digest("genesis".getBytes(StandardCharsets.UTF_8)),
                0,
                0,
                0,
                null,
                null,
                null,
                0,
                null,
                2,
                Base64.getEncoder().encodeToString(records),
                digest(records),
                List.of());
    }

    // 【補足】"final-result" という ID のツール結果（最終結果）を公開する要求を作るヘルパー。
    private ManagedSessionStoreModels.PublishToolResultRequest result() {
        byte[] bytes = "final bytes".getBytes(StandardCharsets.UTF_8);
        return new ManagedSessionStoreModels.PublishToolResultRequest(
                "workspace",
                "writer",
                generation,
                "final-result",
                "managed-tool-result-content",
                1,
                bytes.length,
                digest(bytes),
                Base64.getEncoder().encodeToString(bytes));
    }

    // 【補足】SHA-256 を 16 進文字列にする。ストアは内容とダイジェストの一致を検証する。
    private static String digest(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }
}
