package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 「コンテキスト圧縮（context compression）」操作の受付から完了までを、
// ManagedAgentStore（DB 永続化層）レベルで検証するテスト。
// - コンテキスト圧縮: 会話履歴が LLM のコンテキストウィンドウを圧迫したとき、古い履歴を要約して置き換える処理。
//   実行は Hosted Harness が行い、サーバーは「操作（operation）」として受付・排他・結果確定を管理する。
// - 圧縮中に新しい Turn（ユーザー入力の処理）が始まると履歴が食い違うため、受付時に「実行バリア（execution barrier）」を張り、
//   その間の Turn 投入を session_context_busy で拒否する。
// - 操作の流れ: begin（受付・PENDING）→ claim（実行担当が取得）→ markSubmitted（Harness へ送信）
//   → await / settle（結果の確定）→ requireCommit（履歴の書き換え確定前の権限確認）。
// フィールドやヘルパーが protected なのは、サブクラス（別 DB 版などのテスト）から再利用するため【推測】。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedContextCompressionOperationTest {
    protected ManagedSchemaJdbcTemplate jdbc;
    protected ManagedAgentStore store;
    private TransactionTemplate transactions;
    protected String session;

    // 【補足】各テスト前に H2 にスキーマを作り、ワークスペース（ma_workspace）と 2 人の OPERATOR 権限
    // （creator: Session 作成者、operator: 圧縮を依頼する操作者）を登録して、creator の Session を 1 つ作る。
    @BeforeEach
    void setUp() {
        var dataSource = testDataSource();
        ManagedSchema.initialize(dataSource);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage',"
                + " 'Workspace', 'config', 'policy', 'ACTIVE')");
        for (String actor : List.of("creator", "operator")) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OPERATOR')", "tenant", "workspace", actor.getBytes(StandardCharsets.UTF_8));
        }
        session = tx(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("creator")
                .idempotencyKey("create")
                .requestDigest("create-digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()).sessionId());
    }

    // 【補足】DB を差し替えるためのフック。既定ではテストごとに新しい H2 インメモリ DB を作る。
    protected javax.sql.DataSource testDataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:context-compression-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    // 【補足】受付直後の状態を確認する: 種別 CONTEXT_COMPRESSION・状態 PENDING の操作ができ、Turn は作られない（ma_turn は 0 件）。
    // Session の圧縮状態に operationId が記録され（＝バリアが張られ）、単数版・複数版の取得 API が同じ結果を返す。
    // この間に Turn を投入すると session_context_busy で拒否され、コンテキストのリビジョンは 1 のまま変わらない。
    @Test
    void durableAdmissionCreatesNoTurnAndHoldsTheExecutionBarrier() {
        var admission = admit("key", "digest", 0, true);
        assertThat(admission.operation().kind()).isEqualTo(OperationKind.CONTEXT_COMPRESSION);
        assertThat(admission.operation().state()).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isZero();
        assertThat(store.contextCompressionState("tenant", session).compactionRevision()).isZero();
        assertThat(store.contextCompressionState("tenant", session).operationId())
                .isEqualTo(admission.operation().operationId());
        assertThat(store.contextCompressionStates("tenant", List.of(session)).get(session))
                .isEqualTo(store.contextCompressionState("tenant", session));
        assertThatThrownBy(() -> tx(() -> store.insertTurnCommand("tenant", "SUBMIT", "turn", "digest",
                session, List.of(), "payload"))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        assertThat(store.requireSession("tenant", session).workspace().getContextRevision()).isEqualTo(1);
    }

    // 【補足】冪等性（idempotency）キーによる再送の扱いと、各チェックの順序を確認する:
    // 1. 1 回目の受付後に operator を READER（読み取りのみ）へ降格し、さらに supported=false（Runtime が圧縮非対応）にしても、
    //    同じキー・同じダイジェストの再送は「再生（replayed）」として最初の操作をそのまま返す。
    //    ＝再送判定は、後から変わり得る権限・機能・ビジー判定より先に行う（ネットワーク再送で結果が変わらないように）。
    // 2. 同じキーで内容（digest）が違うと idempotency_conflict。
    // 3. 新しいキーなら通常の権限チェックが働き、READER なので session_operation_forbidden。
    // 4. ワークスペースへのアクセス権自体を消すと、再送であっても session_not_found（存在自体を見せない）。
    @Test
    void actorScopedReplayPrecedesMutableRoleCapabilityAndBusyChecks() {
        var first = admit("key", "digest", 0, true);
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        var replay = admit("key", "digest", 0, false);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.operation().operationId()).isEqualTo(first.operation().operationId());
        assertThatThrownBy(() -> admit("key", "different", 0, false))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThatThrownBy(() -> admit("other", "digest", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_operation_forbidden"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE actor_id = ?", "operator".getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> admit("key", "digest", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    // 【補足】楽観的排他: 呼び出し側が想定する圧縮リビジョン（1）が現在値（0）と違えば compaction_revision_conflict。
    // また、すでに圧縮が受付済みのときに 2 件目を受け付けようとすると session_context_busy（同時に 1 件まで）。
    @Test
    void staleCompactionRevisionAndConcurrentCompressionRefuse() {
        assertThatThrownBy(() -> admit("stale", "stale", 1, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("compaction_revision_conflict"));
        admit("first", "first", 0, true);
        assertThatThrownBy(() -> admit("second", "second", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
    }

    // 【補足】「Harness が受け付けたか不明」な状態の扱いを確認する:
    // 1. first が操作を claim して送信済みにした後、await で受付確認が取れない（false）と、操作は
    //    RECOVERY_BLOCKED（受付段階 HARNESS_SUBMITTED、失敗コード context_compression_acceptance_unknown）として永続化される。
    //    送ったかもしれない操作を黙って失敗扱いにすると、Harness 側で圧縮が実際に進んでいた場合に二重実行になるため。
    // 2. second が改めて claim すると claimGeneration（取得世代）が増える。
    // 3. 古い世代の first は settle（結果確定）できず false、最新世代の second だけが確定できる（古い担当者の割り込み防止）。
    // 4. noop（何もしなかった）で確定したのでバリアは解除され、圧縮リビジョンは 0 のまま。
    @Test
    void unknownAcceptanceIsDurableAndAStaleClaimCannotSettleIt() {
        String id = admit("first", "first", 0, true).operation().operationId();
        var first = tx(() -> store.claimContextCompression("tenant", session, id, "first", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(first, "first"))).isTrue();
        tx(() -> {
            store.awaitContextCompression(first, "first", false, null, 0);
            return null;
        });
        var parked = store.findOperation("tenant", session, id).orElseThrow();
        assertThat(parked.state()).isEqualTo("RECOVERY_BLOCKED");
        assertThat(parked.admissionStage()).isEqualTo("HARNESS_SUBMITTED");
        assertThat(parked.failureCode()).isEqualTo("context_compression_acceptance_unknown");
        var second = tx(() -> store.claimContextCompression("tenant", session, id, "second", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(second.claimGeneration()).isGreaterThan(first.claimGeneration());
        assertThat(tx(() -> store.settleContextCompression(first, "first", "noop", null, null))).isFalse();
        assertThat(tx(() -> store.settleContextCompression(second, "second", "noop", null, null))).isTrue();
        assertThat(store.contextCompressionState("tenant", session).operationId()).isNull();
        assertThat(store.contextCompressionState("tenant", session).compactionRevision()).isZero();
    }

    // 【補足】Harness へ送る前に依頼者（operator）の権限が剥奪された場合: markSubmitted は false で送信されず、
    // 操作は FAILED になり、バリア（operationId）も解除される（以降の Turn が詰まらないように）。
    @Test
    void aRevokedInitiatorIsRefusedBeforeSubmissionAndReleasesTheBarrier() {
        String id = admit("before-send", "before-send", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isFalse();
        assertThat(store.findOperation("tenant", session, id).orElseThrow().state()).isEqualTo("FAILED");
        assertThat(store.contextCompressionState("tenant", session).operationId()).isNull();
    }

    // 【補足】送信後に権限が剥奪された場合: 履歴書き換えの確定（requireContextCompressionCommit）は
    // context_compression_authorization_revoked で拒否される。ただし Harness はすでに作業中なので
    // バリアは維持したまま（operationId は残る）。権限が戻れば確定できる。
    @Test
    void revokedInitiatorCannotSendOrCommitAndAcceptedWorkKeepsItsBarrier() {
        String id = admit("authority", "authority", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isTrue();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> tx(() -> {
            store.requireContextCompressionCommit("tenant", session, id);
            return null;
        })).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("context_compression_authorization_revoked"));
        assertThat(store.contextCompressionState("tenant", session).operationId()).isEqualTo(id);
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        tx(() -> {
            store.requireContextCompressionCommit("tenant", session, id);
            return null;
        });
    }

    // 【補足】operator として圧縮を受け付ける補助メソッド。key=冪等性キー、digest=リクエスト内容のダイジェスト、
    // revision=呼び出し側が想定する圧縮リビジョン、supported=Runtime が圧縮に対応しているか。
    protected com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission admit(
            String key, String digest, long revision, boolean supported) {
        return tx(() -> store.beginContextCompression("tenant", session, "operator", "operator-digest",
                key, digest, revision, supported));
    }

    // 【補足】処理を 1 つの DB トランザクション内で実行して結果を返す補助メソッド（TransactionTemplate のラッパー）。
    protected <T> T tx(Supplier<T> action) {
        return transactions.execute(status -> action.get());
    }
}
