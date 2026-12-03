package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: エージェントの長期記憶（memory）機能のサーバー側永続化 ManagedMemoryStore と、
// それを使う ManagedMemoryService の単体テスト。
// - メモリーストアは「テナント＋利用者（actor）ごとに 1 つの個人ストア」で、Session に明示的に結び付けて（bind）使う。
// - 実際の記憶の保存・検索は外部のメモリープロバイダー（ここではラムダで差し替えたテスト用の偽物）が行い、
//   サーバーは要求を冪等（idempotent）に受け付け、結果を記録して再送時は記録から返す（同じ書き込みを二度しない）。
// - 要求は Session の書き込み権を持つ Writer（token と writerGeneration）からのみ受け付ける。
// MySQL 版は ManagedMemoryStoreMySqlIT（datasource() を上書き）。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Item;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.memory.ManagedMemoryService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedMemoryStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedMemoryStoreTest {
    private final ObjectMapper json = new ObjectMapper();
    private final String token = "synthetic-memory-writer-token-0123456789";
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private TransactionTemplate tx;
    private ManagedAgentProperties settings;
    private JdbcManagedSessionStore sessions;
    private ManagedMemoryStore memory;
    private String tenant;
    private String session;
    private String personal;

    // 【補足】DB 接続を作るフック。サブクラス（MySQL 版 IT）がオーバーライドする。既定はテストごとの H2 インメモリ DB。
    protected DataSource datasource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:memory-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        source.setUser("sa");
        return source;
    }

    // 【補足】準備: スキーマ作成 → memory と sessionStore 機能を有効化 → 所有者 owner の Session と実行中の Turn を INSERT
    // → token で Writer の書き込み権を取得 → owner の個人メモリーストアを作成（personal）。
    @BeforeEach
    void setup() {
        DataSource source = datasource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        tx = new TransactionTemplate(manager);
        settings = new ManagedAgentProperties();
        settings.getMemory().setEnabled(true);
        settings.getSessionStore().setEnabled(true);
        sessions = VerificationFixtures.managedSessionStore(jdbc);
        memory = repository();
        tenant = UUID.randomUUID().toString();
        session = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,creator_actor_key,owner_actor_key,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'qwen-code',?,?,1,1)", tenant, session,
                ManagedWorkspaceRegistry.actorKey(tenant, "owner"), ManagedWorkspaceRegistry.actorKey(tenant, "owner"));
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,status,gmt_create,gmt_modified)"
                + " VALUES (?,?,'turn','prompt','[]',?,'RUNNING',1,1)", tenant, session, "sha256:" + "a".repeat(64));
        tx.execute(status -> sessions.acquireWriter(tenant, session, token, new AcquireWriterRequest("ws", "writer", 60000L)));
        personal = memory.create(tenant, "owner").id();
    }

    // 【補足】ストアを作り直す補助メソッド。「サーバー再起動後」の状態を模擬するために、同じ DB で新しいインスタンスを作る。
    private ManagedMemoryStore repository() {
        return new ManagedMemoryStore(jdbc, json, Clock.systemUTC(), settings, sessions, manager);
    }

    // 【補足】owner の個人ストアを Session に結び付ける。結び付けない限りメモリー機能は無効（暗黙の結び付けはしない）。
    private void bind() {
        tx.executeWithoutResult(status -> ManagedMemoryStore.bind(jdbc, tenant, "owner", session, personal));
    }

    // 【補足】Writer（ws / writer / 世代 1）からのメモリー要求を作る補助メソッド。Query の引数は順に
    // ワークスペース・Writer ID・Writer 世代・操作（remember/search/recall/get/forget）・入力 ID・ツール呼び出し ID・
    // 検索語・保存内容・メモリー ID・削除時の期待内容。操作に応じて必要な項目だけを埋める。
    private Query query(String operation, String call, String content, String id) {
        return new Query("ws", "writer", 1, operation, "prompt", call,
                "search".equals(operation) || "recall".equals(operation) ? "preference" : null,
                "remember".equals(operation) ? content : null, id, "forget".equals(operation) ? content : null);
    }

    // 【補足】(1) 同じテナント・同じ利用者で create() しても同じストアが返る（1 人 1 つ）。別の利用者・別テナントなら別ストア。
    // (2) bind 前の Session では enabled=false（勝手に結び付かない）。
    // (3) 他人（other）が owner の Session に自分や owner のストアを結び付けようとすると拒否され、owner_only も変わらない。
    @Test
    void onePersonalStorePerTenantActorAndNoImplicitBinding() {
        assertThat(memory.create(tenant, "owner").id()).isEqualTo(personal);
        String foreign = memory.create(tenant, "other").id();
        assertThat(foreign).isNotEqualTo(personal);
        assertThat(memory.create(UUID.randomUUID().toString(), "owner").id()).isNotEqualTo(personal);
        assertThat(memory.list(tenant, "owner")).extracting("id").containsExactly(personal);
        var service = new ManagedMemoryService(memory, (scope, request) -> { throw new AssertionError("Unexpected provider call"); });
        assertThat(service.query(tenant, session, token, new Query("ws", "writer", 1, "binding", null,
                null, null, null, null, null)).enabled()).isFalse();
        assertThatThrownBy(() -> tx.executeWithoutResult(status ->
                ManagedMemoryStore.bind(jdbc, tenant, "other", session, personal)))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> tx.executeWithoutResult(status ->
                ManagedMemoryStore.bind(jdbc, tenant, "other", session, foreign)))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT owner_only FROM ma_session WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session)).isZero();
    }

    // 【補足】プロバイダー呼び出しは DB トランザクションの外で行い（ネットワーク待ちでロックを握り続けないため）、
    // プロバイダーに渡すスコープ名は "managed_" で始まりテナント ID や利用者名を含まない（外部へ識別子を漏らさない）。
    // 結果を記録した後は、再起動後のサービスが同じ要求を受けても記録から entry-1 を返し、プロバイダーは 1 回しか呼ばれない。
    // 同じ呼び出し ID で内容を変えた要求は idempotency_conflict。
    @Test
    void executesOutsideTransactionThenPersistsResultAndReplaysWithoutWritingAgain() {
        bind();
        AtomicInteger calls = new AtomicInteger();
        var service = new ManagedMemoryService(memory, (scope, request) -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            assertThat(scope).startsWith("managed_").doesNotContain(tenant, "owner");
            calls.incrementAndGet();
            return Result.entry("stored", "entry-1", null);
        });
        Query request = query("remember", "call-1", "Use concise replies", null);
        assertThat(service.query(tenant, session, token, request).status()).isEqualTo("stored");
        var restarted = new ManagedMemoryService(repository(), (scope, replay) -> { throw new AssertionError("Duplicate write"); });
        assertThat(restarted.query(tenant, session, token, request).memoryId()).isEqualTo("entry-1");
        assertThat(calls).hasValue(1);
        assertThatThrownBy(() -> service.query(tenant, session, token, query("remember", "call-1", "Changed", null)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("idempotency_conflict");
    }

    // 【補足】受付（admit）だけされて結果が記録されないまま再起動した場合:
    // 1. プロバイダーに送ったかどうか分からないので、再試行せず status=unknown を返す（二重書き込みの危険を避ける）。
    // 2. 誤ったトークンや古い Writer 世代（2 は存在しない）からの要求は拒否。
    // 3. リースを切らせて新しい Writer が書き込み権を取得すると、新 Writer は同じ要求に unknown を受け取れるが、
    //    古いトークンでは拒否される。
    @Test
    void dispatchedWithoutResultStaysUnknownAfterRestartAndStaleWriterCannotReplay() {
        bind();
        Query request = query("remember", "lost", "Use concise replies", null);
        assertThat(memory.admit(tenant, session, token, request).replay()).isNull();
        var restarted = new ManagedMemoryService(repository(), (scope, replay) -> { throw new AssertionError("Unsafe retry"); });
        assertThat(restarted.query(tenant, session, token, request).status()).isEqualTo("unknown");
        assertThatThrownBy(() -> restarted.query(tenant, session, "wrong-token", request)).isInstanceOf(ManagedAgentException.class);
        var stale = new Query("ws", "writer", 2, "remember", "prompt", "lost", null, "Use concise replies", null, null);
        assertThatThrownBy(() -> restarted.query(tenant, session, token, stale)).isInstanceOf(ManagedAgentException.class);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until=0 WHERE tenant_id=? AND session_id=?", tenant, session);
        String nextToken = "replacement-memory-writer-token-0123456789";
        var next = tx.execute(status -> sessions.acquireWriter(tenant, session, nextToken,
                new AcquireWriterRequest("ws", "replacement", 60000L)));
        var takeover = new Query("ws", "replacement", next.writerGeneration(), "remember", "prompt", "lost",
                null, "Use concise replies", null, null);
        assertThat(restarted.query(tenant, session, nextToken, takeover).status()).isEqualTo("unknown");
        assertThatThrownBy(() -> restarted.query(tenant, session, token, request)).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】プロバイダーの検索結果に、このストアで保存していない ID（foreign）が混じっていても除外され、
    // 自分が保存した entry-1 だけが返る。保存していない ID の直接読み出し（get）は unavailable で、プロバイダーも呼ばない。
    // forget（削除）した後の検索結果からも entry-1 は消える。プロバイダー側の取り違えから他人のデータを守るため。
    @Test
    void filtersUnownedAndDeletedSearchHitsAndPreventsDirectIdReads() {
        bind();
        var save = new ManagedMemoryService(memory, (scope, request) -> Result.entry("stored", "entry-1", null));
        save.query(tenant, session, token, query("remember", "save", "Synthetic memory", null));
        AtomicInteger providerCalls = new AtomicInteger();
        var search = new ManagedMemoryService(memory, (scope, request) -> {
            providerCalls.incrementAndGet();
            return Result.items(List.of(new Item("foreign", "Other user's data"), new Item("entry-1", "Synthetic memory")));
        });
        assertThat(search.query(tenant, session, token, query("search", "search-1", null, null)).items())
                .containsExactly(new Item("entry-1", "Synthetic memory"));
        assertThat(search.query(tenant, session, token, query("get", "foreign-read", null, "foreign")).status()).isEqualTo("unavailable");
        assertThat(providerCalls).hasValue(1);
        var delete = new ManagedMemoryService(memory, (scope, request) -> Result.entry("deleted", "entry-1", null));
        delete.query(tenant, session, token, query("forget", "delete", "Synthetic memory", "entry-1"));
        assertThat(search.query(tenant, session, token, query("search", "search-2", null, null)).items()).isEmpty();
    }

    // 【補足】同じ recall 要求の 2 回目は記録から返り、プロバイダーは 1 回だけ。存在しない入力 ID（invented）を指す要求は拒否。
    // memory 機能を無効化するとストア作成は memory_disabled で拒否される。
    @Test
    void savedRecallSurvivesRecoveryAndUnknownInputIsRefused() {
        bind();
        AtomicInteger calls = new AtomicInteger();
        var service = new ManagedMemoryService(memory, (scope, request) -> {
            calls.incrementAndGet();
            return Result.status("unavailable");
        });
        Query recall = query("recall", "recall", null, null);
        service.query(tenant, session, token, recall);
        service.query(tenant, session, token, recall);
        assertThat(calls).hasValue(1);
        Query invented = new Query("ws", "writer", 1, "recall", "invented", "recall", "preference", null, null, null);
        assertThatThrownBy(() -> service.query(tenant, session, token, invented)).isInstanceOf(ManagedAgentException.class);
        settings.getMemory().setEnabled(false);
        assertThatThrownBy(() -> memory.create(tenant, "owner")).isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("memory_disabled");
    }

    // 【補足】自動の想起（recall。【推測】Turn 開始時などに自動で行われる記憶の検索）と、モデルのツール呼び出し（remember）が
    // 同じ呼び出し ID "recall" を使っても衝突しない（自動側がモデル側の ID を消費しない）ことを確認する。
    // プロバイダー呼び出しは recall 1 回＋remember 1 回の計 2 回で、remember の再送は記録から返る。
    @Test
    void automaticRecallDoesNotConsumeTheModelsToolCallIdentity() {
        bind();
        AtomicInteger calls = new AtomicInteger();
        var service = new ManagedMemoryService(memory, (scope, request) -> {
            calls.incrementAndGet();
            return "remember".equals(request.operation()) ? Result.entry("stored", "entry-1", null)
                    : Result.items(List.of());
        });
        assertThat(service.query(tenant, session, token, query("recall", "recall", null, null)).status()).isEqualTo("ok");
        Query remember = query("remember", "recall", "Synthetic memory", null);
        assertThat(service.query(tenant, session, token, remember).status()).isEqualTo("stored");
        assertThat(service.query(tenant, session, token, remember).memoryId()).isEqualTo("entry-1");
        assertThat(calls).hasValue(2);
    }

    // 【補足】呼び出し側がすでにトランザクション中（外側のトランザクションに埋め込まれた状態）でサービスを呼ぶと、
    // 受付記録（ma_request_receipt）を何も書かずに IllegalStateException で拒否する。
    // トランザクション内でネットワーク呼び出しを行う誤用を早期に検出するため。
    @Test
    void rejectsAnEmbeddingTransactionBeforeAdmittingAnyProviderOperation() {
        bind();
        var service = new ManagedMemoryService(memory, (scope, request) -> { throw new AssertionError("Network inside transaction"); });
        assertThatThrownBy(() -> tx.execute(status -> service.query(tenant, session, token,
                query("remember", "transaction", "Synthetic", null))))
                .isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace='MEMORY' AND tenant_id=?",
                Integer.class, tenant)).isZero();
    }
}
