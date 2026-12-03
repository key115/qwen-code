package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Message;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Snapshot;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ユーザーメッセージキュー（エージェントのターン実行中に送られた追加入力を
// 順番に溜め、次のターンで配送する仕組み）の永続化実装 JdbcManagedUserMessageStore
// （persistence モジュール）を、Spring Boot コンテキスト上で H2 DB を使って検証するテスト。
// システムプロパティ qwen.queue-test.* を渡すと別の DB（MySQL 等）で実行でき、サブクラス
// ManagedUserMessageMySqlIT が実 MySQL 版として同じテストを再利用している。
// 【補足】テスト全体の前提:
// - @Transactional により各テストは 1 トランザクション内で実行され、終了時にロールバックされる
//   （＝テスト間でデータが残らない）。一部のテストは独自の TransactionTemplate で入れ子/別トランザクションを作る。
// - 用語: queued（キュー待ち）→ claimed（ターンに取り込まれた）→ consumed（ジャーナルにコミットされ消費済み）。
//   withdrawn（撤回）と recovery_blocked（配送されたか不明で、自動回復を止めている状態）もある。
// - 冪等キー（idempotency key）が同じ要求は記録済みの結果を再生し、内容が違えば idempotency_conflict になる。
@SpringBootTest(properties = {
        "spring.datasource.url=${qwen.queue-test.jdbc-url:jdbc:h2:mem:managed-user-message-queue;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE}",
        "spring.datasource.driver-class-name=${qwen.queue-test.jdbc-driver:org.h2.Driver}",
        "spring.datasource.username=${qwen.queue-test.jdbc-user:sa}",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@Transactional
class ManagedUserMessageStoreTest {
    private static final String TENANT = "tenant-user-message";
    private static final String ACTOR = "actor-user-message";

    @Autowired
    private ManagedAgentService agents;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @Autowired
    private ObjectMapper json;
    @Autowired
    private RequestDigests digests;
    @Autowired
    private ManagedAgentStore store;

    private JdbcManagedUserMessageStore messages;
    private String session;

    // 【補足】各テストの前に新しいセッションを作り、テスト対象の JdbcManagedUserMessageStore を組み立てる。
    // ManagedAgentService はモックにして「キュー機能が有効」と答えさせ、入力変換（userMessageInput）だけは
    // 本物のサービスに委譲する。これでキューの永続化ロジックだけを独立して検証できる。
    @BeforeEach
    void setUp() {
        session = agents.createSession(TENANT, "create-" + UUID.randomUUID(),
                "qwen-code", null, "queue", Map.of(), List.of()).sessionId();
        ManagedAgentService queueAgents = mock(ManagedAgentService.class);
        when(queueAgents.supportsUserMessageQueue()).thenReturn(true);
        when(queueAgents.userMessageInput(anyList()))
                .thenAnswer(call -> agents.userMessageInput(call.getArgument(0)));
        messages = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcManagedUserMessageStore(jdbc, json, digests, queueAgents));
    }

    // 【補足】外部ワークスペース用ツールプロファイル（EXTERNAL_FILES）のセッションでは添付ファイル入力を扱えないため、
    // submit / edit の時点で workspace_unavailable として拒否し、キューに不正な入力（後で処理できず詰まる要素）を
    // 入れないことを検証する。拒否後もキューの状態は変わらず、テキスト入力なら通常どおり配送される。
    @Test
    void refusesExternalAttachmentsBeforeSubmitOrEditCanPoisonTheQueue() {
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                WorkspaceToolProfiles.EXTERNAL_FILES, TENANT, session);
        List<InputBlock> attachment = List.of(new InputBlock("input_file", "contents", "text/plain", null, "notes.txt"));

        assertCode("workspace_unavailable", () -> command("first", new Command("submit", null, null, attachment)));
        assertThat(query().messages()).isEmpty();
        Message first = command("first", submit("first")).messages().getFirst();
        Snapshot beforeEdit = query();
        assertCode("workspace_unavailable", () -> command("edit",
                new Command("edit", first.id(), first.revision(), attachment)));
        assertThat(query()).isEqualTo(beforeEdit);
        command("edit", new Command("edit", first.id(), first.revision(), text("edited")));
        Message second = command("second", submit("second")).messages().getLast();

        List<Message> delivered = messages.claim(TENANT, session, turn("RUNNING"), false);
        assertThat(delivered).extracting(Message::id).containsExactly(first.id(), second.id());
        assertThat(delivered).extracting(message -> message.input().getFirst().get("text"))
                .containsExactly("edited", "second");
    }

    // 【補足】外部プロファイル以外では添付ファイルの submit / edit が従来どおり使え、input_file が
    // resource 型ブロックに変換されることを検証する（上のテストの拒否が過剰に効いていないことの確認）。
    @Test
    void preservesAttachmentSubmitAndEditForOtherProfiles() {
        List<InputBlock> attachment = List.of(new InputBlock("input_file", "contents", "text/plain", null, "notes.txt"));
        Message first = command("first", new Command("submit", null, null, attachment)).messages().getFirst();
        assertThat(first.input().getFirst().get("type")).isEqualTo("resource");
        Message second = command("second", submit("text")).messages().getLast();
        Snapshot edited = command("edit", new Command("edit", second.id(), second.revision(), attachment));
        assertThat(edited.messages().getLast().input()).isEqualTo(first.input());
        assertThat(messages.claim(TENANT, session, turn("RUNNING"), false))
                .extracting(Message::id).containsExactly(first.id(), second.id());
    }

    // 【補足】ロック順序の検証。キュー操作は ma_session 行を先にロックしてから ma_turn を扱う必要がある
    // （他の処理と順序が逆だとデッドロックになる）。StoreLockTrace でロック取得順を記録し、
    // assertSessionBeforeTurn で「セッション → ターン」の順になっていることを確かめる。
    @Test
    void queueCommandsLockTheirSessionBeforeReconcilingTurns() {
        var source = new org.springframework.jdbc.datasource.DriverManagerDataSource(
                "jdbc:h2:mem:queue-lock-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var trace = new com.alibaba.qwen.code.managedagent.persistence.StoreLockTrace(source);
        var tracedJdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(trace);
        tracedJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'agent', 'ACTIVE', 0, 0)", TENANT, session);
        var queueAgents = mock(ManagedAgentService.class);
        when(queueAgents.supportsUserMessageQueue()).thenReturn(true);
        when(queueAgents.userMessageInput(anyList())).thenAnswer(call -> agents.userMessageInput(call.getArgument(0)));
        var traced = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(tracedJdbc, json, digests, queueAgents));
        var transaction = new org.springframework.transaction.support.TransactionTemplate(
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(trace));
        trace.clear();
        transaction.executeWithoutResult(status -> traced.command(TENANT, ACTOR, session, "trace", submit("trace")));
        trace.assertSessionBeforeTurn(TENANT, session);
    }

    // 【補足】メッセージが FIFO（先入れ先出し）で sequence 1, 2 と採番されること、同じキーの再送は当時のスナップショットを
    // そのまま返して二重登録しないこと、同じキーで内容を変えると idempotency_conflict になることを検証する。
    @Test
    void persistsFifoAndReplaysOriginalCommandSnapshotWithoutDuplicateAdmission() {
        Command first = submit("first");
        Snapshot admitted = command("first-key", first);
        Snapshot second = command("second-key", submit("second"));

        assertThat(second.messages()).extracting(Message::sequence)
                .containsExactly(1L, 2L);
        assertThat(second.messages()).extracting(message -> message.input().getFirst().get("text"))
                .containsExactly("first", "second");
        assertThat(command("first-key", first)).isEqualTo(admitted);
        assertThat(query().messages()).hasSize(2);
        assertCode("idempotency_conflict", () -> command("first-key", submit("changed")));
    }

    // 【補足】セッションを閉じた後でも、既に受理済みのキーの再送は記録済み結果を返す（クライアントの再試行が
    // 失敗扱いにならない）が、新しいキーの要求は session_not_active で拒否されることを検証する。
    @Test
    void replaysCommittedReceiptAfterSessionClosesButRefusesFreshCommands() {
        Command first = submit("first");
        Snapshot admitted = command("first-key", first);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, session);

        assertThat(command("first-key", first)).isEqualTo(admitted);
        assertCode("idempotency_conflict", () -> command("first-key", submit("changed")));
        assertCode("session_not_active", () -> command("new-key", first));
    }

    // 【補足】キューとターン受付の境界（barrier）を検証する:
    //   1. キューにメッセージが残っている間は、通常のターン送信は user_message_queue_pending で拒否される
    //      （キューを追い越して別の入力が先に実行されるのを防ぐ）。
    //   2. claimed にしたメッセージを "user-queue:<id>" キーで投入するとターンとして受理される。
    //   3. 会話境界（mainInputBoundary、サイドクエリ会話が本線入力のどこまでを見たか）は 1 のまま二重に進まない。
    @Test
    void admitsClaimedSeedThroughTheRealSchemaAdapterAndKeepsTheQueueBarrier() throws Exception {
        seedConversationBoundary();
        Message first = command("first", submit("first")).messages().getFirst();
        assertThat(conversationBoundary()).isEqualTo(1);
        command("first", submit("first"));
        assertThat(conversationBoundary()).isEqualTo(1);
        assertCode("user_message_queue_pending", () -> store.insertTurnCommand(TENANT, "queue-test", "ordinary-key",
                "digest", session, first.input(), "sha256:" + "0".repeat(64), ACTOR));
        jdbc.update("UPDATE ma_user_message SET state = 'claimed' WHERE tenant_id = ? AND session_id = ?", TENANT, session);

        var admission = store.insertTurnCommand(TENANT, "queue-test", "user-queue:" + first.id(),
                "digest", session, first.input(), "sha256:" + "0".repeat(64), ACTOR);
        assertThat(admission.turnId()).isNotBlank();
        assertThat(conversationBoundary()).isEqualTo(1);
    }

    // 【補足】キーが "user-queue:" で始まっていても、実際にキュー由来でない通常入力なら会話境界を正しく進めることを検証する
    // （キーの見た目だけでキュー由来と誤判定しないこと）。
    @Test
    void ordinaryInputWithAQueueLikeIdempotencyKeyStillAdvancesTheBoundary() throws Exception {
        seedConversationBoundary();
        var admission = store.insertTurnCommand(TENANT, "queue-test", "user-queue:ordinary-input", "digest", session,
                agents.userMessageInput(text("ordinary")), "sha256:" + "0".repeat(64), ACTOR);
        assertThat(admission.turnId()).isNotBlank();
        assertThat(conversationBoundary()).isEqualTo(1);
    }

    // 【補足】別接続（holder）がテナントの配置ロック（placement domain、ランタイム割り当て用のロック）を保持している間でも、
    // startNext が次のキューメッセージをターンとして開始でき、メッセージが claimed になることを検証する。
    // この配置ロックを待つ実装だとキュー処理が止まってしまうため。
    @Test
    void startsTheNextQueuedTurnWhileTheTenantPlacementGuardIsHeld() throws Exception {
        Message first = command("guarded", submit("guarded")).messages().getFirst();
        try (var holder = java.util.Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
            holder.setAutoCommit(false);
            com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.lockPlacementDomain(holder, TENANT);
            try {
                messages.startNext(TENANT, session, (tenant, actor, key, target, input) -> {
                    var admission = store.insertTurnCommand(tenant, "queue-test", key, "digest", target,
                            first.input(), "sha256:" + "0".repeat(64), actor);
                    return new com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission(
                            target, admission.turnId(), "ACCEPTED", false);
                });
            } finally {
                holder.rollback();
            }
        }
        assertThat(query().messages()).singleElement().satisfies(message -> {
            assertThat(message.state()).isEqualTo("claimed");
            assertThat(message.turnId()).isNotBlank();
        });
    }

    // 【補足】edit は順番（sequence）を保ったまま内容とリビジョンだけを更新すること、古いリビジョン指定の
    // edit / withdraw は user_message_conflict で拒否されること（楽観的排他制御、optimistic locking）、
    // 正しいリビジョンなら撤回できることを検証する。
    @Test
    void editsInPlaceAndRejectsStaleRevisionBeforeWithdrawing() {
        Message first = command("first", submit("first")).messages().getFirst();
        command("second", submit("second"));
        Snapshot edited = command("edit", new Command("edit", first.id(), 1L, text("edited")));

        assertThat(edited.messages()).extracting(Message::id)
                .startsWith(first.id());
        assertThat(edited.messages().getFirst().sequence()).isEqualTo(1);
        assertThat(edited.messages().getFirst().revision()).isEqualTo(2);
        assertThat(edited.messages().getFirst().input().getFirst().get("text")).isEqualTo("edited");
        assertCode("user_message_conflict", () -> command("stale-edit",
                new Command("edit", first.id(), 1L, text("stale"))));
        assertCode("user_message_conflict", () -> command("stale-withdraw",
                new Command("withdraw", first.id(), 1L, null)));
        assertThat(command("withdraw", new Command("withdraw", first.id(), 2L, null)).messages())
                .hasSize(1).noneMatch(message -> message.id().equals(first.id()));
        assertThat(state(first)).isEqualTo("withdrawn");
    }

    // 【補足】未処理メッセージの上限は 32 件で、33 件目は user_message_queue_full になる。1 件撤回すると空きができて
    // 追加できるが、sequence は再利用されず 33 になる（採番は単調増加）ことを検証する。
    @Test
    void limitsOutstandingMessagesTo32AndReusesWithdrawnCapacity() {
        Message first = null;
        for (int index = 0; index < 32; index++) {
            Snapshot snapshot = command("entry-" + index, submit("entry " + index));
            if (first == null) {
                first = snapshot.messages().getFirst();
            }
        }
        assertCode("user_message_queue_full", () -> command("overflow", submit("overflow")));
        command("withdraw", new Command("withdraw", first.id(), first.revision(), null));
        Snapshot accepted = command("replacement", submit("replacement"));
        assertThat(accepted.messages()).hasSize(32);
        assertThat(accepted.messages().getLast().sequence()).isEqualTo(33);
    }

    // 【補足】claim と capture（消費確定）を検証する:
    //   1. 実行中ターンへ全 queued メッセージを取り込み、同じ prompt での再 claim は同じ結果を返す（応答喪失時の再試行に備える）。
    //   2. claimed のメッセージは撤回できない（既にモデルへ渡っている可能性があるため）。
    //   3. capture は "<messageId>:<revision>" が一致するときだけ consumed にし、リビジョン違い（:2）は無視する。
    //   4. 同じものを 2 回 capture しても最初のジャーナル番号（consumed_sequence=8）が保たれる。
    @Test
    void claimsOnlyLiveTurnAndCapturesMatchingVersionOnce() throws Exception {
        Message first = command("first", submit("first")).messages().getFirst();
        Message second = command("second", submit("second")).messages().getLast();
        String prompt = turn("RUNNING");
        List<Message> claimed = messages.claim(TENANT, session, prompt, false);

        assertThat(claimed).extracting(Message::id).containsExactly(first.id(), second.id());
        assertThat(messages.claim(TENANT, session, prompt, false)).isEqualTo(claimed);
        assertThat(messages.claim(TENANT, session, prompt, true)).isEqualTo(claimed);
        assertCode("user_message_conflict", () -> command("withdraw-claimed",
                new Command("withdraw", first.id(), 1L, null)));
        capture(first.id() + ":2", 7);
        assertThat(state(first)).isEqualTo("claimed");
        capture(first.id() + ":1", 8);
        capture(first.id() + ":1", 9);
        assertThat(query().messages()).extracting(Message::id).containsExactly(second.id());
        assertThat(state(first)).isEqualTo("consumed");
        assertThat(jdbc.queryForObject("SELECT consumed_sequence FROM ma_user_message"
                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ?", Long.class,
                TENANT, session, first.id())).isEqualTo(8);
    }

    // 【補足】ターンが失敗するとキューは一時停止（paused）し、新規メッセージは積めるが配送はされない。
    // 明示的な resume コマンドの後でだけ再び claim できることを検証する（失敗直後に勝手に次を流さないため）。
    @Test
    void pausesAfterFailureAndRequiresExplicitResumeBeforeNewClaims() {
        command("first", submit("first"));
        turn("FAILED");
        assertThat(query().paused()).isTrue();
        command("second", submit("second"));
        assertThat(query().messages()).hasSize(2);
        assertThat(command("resume", new Command("resume", null, null, null)).paused()).isFalse();
        assertThat(query().paused()).isFalse();
        String prompt = turn("RUNNING");
        assertThat(messages.claim(TENANT, session, prompt, false)).hasSize(2);
    }

    // 【補足】claimed 後にターンが終了済み（COMPLETED）になったが消費確定（capture）が届いていない場合、
    // メッセージがモデルに届いたか証明できないので recovery_blocked にし、resume も拒否する
    // （勝手に再送すると二重入力になるおそれがあるため）。
    @Test
    void neverClaimsOnTerminalTurnAndBlocksUnprovenClaimRecovery() {
        Message first = command("first", submit("first")).messages().getFirst();
        String prompt = turn("RUNNING");
        assertThat(messages.claim(TENANT, session, prompt, false)).hasSize(1);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, session);

        assertThat(messages.claim(TENANT, session, prompt, false)).isEmpty();
        assertThat(query().paused()).isTrue();
        assertThat(state(first)).isEqualTo("recovery_blocked");
        assertCode("user_message_recovery_blocked", () -> command("resume",
                new Command("resume", null, null, null)));
    }

    // 【補足】配送不明（recovery_blocked）のメッセージはユーザーが撤回（discard）でき、その後 resume しても再配送されない。
    // ただし後から遅れて届いたコミット記録（late receipt）は受け入れて consumed にする（実際には届いていた場合の整合性）。
    @Test
    void discardsUnknownDeliveryWithoutReplayingAndStillAcceptsItsLateReceipt() throws Exception {
        Message first = command("first", submit("first")).messages().getFirst();
        String prompt = turn("RUNNING");
        messages.claim(TENANT, session, prompt, false);
        jdbc.update("UPDATE ma_turn SET status = 'FAILED' WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        assertThat(query().messages().getFirst().state()).isEqualTo("recovery_blocked");

        Snapshot discarded = command("discard", new Command("withdraw", first.id(), 1L, null));
        assertThat(discarded.messages()).isEmpty();
        assertThat(discarded.paused()).isTrue();
        assertThat(state(first)).isEqualTo("withdrawn");
        assertThat(command("resume", new Command("resume", null, null, null)).paused()).isFalse();
        assertThat(messages.readySessions()).noneMatch(row -> session.equals(row.get("session")));
        capture(first.id() + ":1", 9);
        assertThat(state(first)).isEqualTo("consumed");
    }

    // 【補足】ジャーナルの messageId が不正形式（リビジョンなし・数字でない・桁あふれ・0・無関係な ID）でも例外にせず無視し、
    // 他のコミット処理を壊さないことを検証する。正しい形式が来たときだけ consumed になる。
    @Test
    void ignoresMalformedQueueIdentitiesWithoutBreakingOtherJournalCommits() throws Exception {
        Message first = command("first", submit("first")).messages().getFirst();
        messages.claim(TENANT, session, turn("RUNNING"), false);
        for (String identity : List.of(first.id(), first.id() + ":", first.id() + ":abc",
                first.id() + ":9999999999999999999", first.id() + ":0", "ordinary-message:1")) {
            capture(identity, 8);
            assertThat(state(first)).isEqualTo("claimed");
        }
        capture(first.id() + ":1", 9);
        assertThat(state(first)).isEqualTo("consumed");
    }

    // 【補足】対象 prompt のターンが既に完了しているときは何も取り込まず、メッセージは queued のまま、一時停止もしない。
    @Test
    void leavesUnclaimedInputQueuedWhenOnlyACompletedTurnExists() {
        Message first = command("first", submit("first")).messages().getFirst();
        String prompt = turn("COMPLETED");

        assertThat(messages.claim(TENANT, session, prompt, false)).isEmpty();
        assertThat(state(first)).isEqualTo("queued");
        assertThat(query().paused()).isFalse();
    }

    // 【補足】メッセージ登録時とセッションのワークスペース文脈リビジョン（context_revision）が食い違う場合、
    // 別の前提で書かれた入力をそのまま流さないよう recovery_blocked にしてキューを一時停止することを検証する。
    @Test
    void blocksQueuedInputWhenWorkspaceContextChanges() {
        Message first = command("first", submit("first")).messages().getFirst();
        String prompt = turn("RUNNING");
        jdbc.update("UPDATE ma_user_message SET context_revision = 2 WHERE tenant_id = ? AND session_id = ?",
                TENANT, session);

        assertThat(messages.claim(TENANT, session, prompt, false)).isEmpty();
        assertThat(state(first)).isEqualTo("recovery_blocked");
        assertThat(query().paused()).isTrue();
    }

    // 【補足】文脈不一致でブロックされたメッセージは未配送と分かっているので、撤回でき、再配送されないことを検証する。
    @Test
    void withdrawsKnownUndeliveredContextMismatchWithoutReplayingIt() {
        Message first = command("first", submit("first")).messages().getFirst();
        String prompt = turn("RUNNING");
        jdbc.update("UPDATE ma_user_message SET context_revision = 2 WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        assertThat(messages.claim(TENANT, session, prompt, false)).isEmpty();
        assertThat(command("withdraw", new Command("withdraw", first.id(), 1L, null)).messages()).isEmpty();
        assertThat(state(first)).isEqualTo("withdrawn");
    }

    // 【補足】@EnumSource で CLOSE と DELETE の 2 通りを実行する。セッションの終了/削除操作を受け付けた時点で:
    //   1. queued のメッセージだけを withdrawn にし（revision は変えない）、claimed / recovery_blocked は残す
    //      （配送済みかもしれないものは後続の受領記録を待つ）。
    //   2. queue_revision は 1 回だけ進み、別テナントのキューには影響しない。
    //   3. 同じ操作の再受付は replayed。操作が失敗しても、その後の retireClosed で二重に撤回しない。
    //   4. 遅れて届いた受領記録で claimed / recovery_blocked は consumed になるが、撤回済みは withdrawn のまま。
    @ParameterizedTest
    @EnumSource(value = OperationKind.class, names = {"CLOSE", "DELETE"})
    void retiresAtLifecycleAdmissionAndKeepsClaimsThroughFailureAndLateReceipts(OperationKind kind) throws Exception {
        Message claimed = command("claimed", submit("claimed")).messages().getFirst();
        Message blocked = command("blocked", submit("blocked")).messages().getLast();
        Message queued = command("queued", submit("queued")).messages().getLast();
        command("edit", new Command("edit", queued.id(), 1L, text("edited")));
        Message another = command("another", submit("another")).messages().getLast();
        jdbc.update("UPDATE ma_user_message SET state = 'claimed', turn_id = 'delivered'"
                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ?", TENANT, session, claimed.id());
        jdbc.update("UPDATE ma_user_message SET state = 'recovery_blocked', turn_id = 'delivered'"
                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ?", TENANT, session, blocked.id());
        String otherSession = "other-" + UUID.randomUUID();
        seedQueue("other-tenant", otherSession, "ACTIVE", 1);
        long before = queueRevision(session);

        var admission = store.beginOperation(TENANT, session, kind, ACTOR, "retire", "digest");
        assertThat(store.requireSession(TENANT, session).status())
                .isEqualTo(kind == OperationKind.CLOSE ? "CLOSING" : "DELETING");
        assertThat(state(queued)).isEqualTo("withdrawn");
        assertThat(state(another)).isEqualTo("withdrawn");
        assertThat(state(claimed)).isEqualTo("claimed");
        assertThat(state(blocked)).isEqualTo("recovery_blocked");
        assertThat(jdbc.queryForList("SELECT revision FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY sequence_number", Long.class, TENANT, session)).containsExactly(1L, 1L, 2L, 1L);
        assertThat(queueRevision(session)).isEqualTo(before + 1);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                String.class, "other-tenant", otherSession)).isEqualTo("queued");
        assertThat(store.beginOperation(TENANT, session, kind, ACTOR, "retire", "digest").replayed()).isTrue();
        var claim = store.claimOperation(TENANT, session, admission.operation().operationId(), "worker", Duration.ofMinutes(1)).orElseThrow();
        assertThat(store.failOperation(TENANT, session, claim.operationId(), "worker", claim.claimGeneration(), "failed")).isTrue();
        messages.retireClosed();
        assertThat(queueRevision(session)).isEqualTo(before + 1);
        assertThat(state(claimed)).isEqualTo("claimed");
        assertThat(state(blocked)).isEqualTo("recovery_blocked");
        capture(claimed.id() + ":1", 10);
        capture(blocked.id() + ":1", 11);
        capture(queued.id() + ":2", 12);
        assertThat(state(claimed)).isEqualTo("consumed");
        assertThat(state(blocked)).isEqualTo("consumed");
        assertThat(state(queued)).isEqualTo("withdrawn");

        var resumed = store.beginOperation(TENANT, session, kind, ACTOR, "retry", "digest");
        var resumedClaim = store.claimOperation(TENANT, session, resumed.operation().operationId(), "worker", Duration.ofMinutes(1)).orElseThrow();
        assertThat(store.completeOperation(TENANT, session, resumedClaim.operationId(), "worker", resumedClaim.claimGeneration(), true)).isTrue();
        messages.retireClosed();
        assertThat(queueRevision(session)).isEqualTo(before + 1);
    }

    // 【補足】ターン実行中のセッションの CLOSE は turn_active で拒否され、そのときキューのメッセージは撤回されない
    // （拒否された操作の副作用が残らないこと）。
    @Test
    void refusesBusyCloseWithoutWithdrawingQueuedInput() {
        Message queued = command("queued", submit("queued")).messages().getFirst();
        long before = queueRevision(session);
        turn("RUNNING");
        assertCode("turn_active", () -> store.beginOperation(TENANT, session, OperationKind.CLOSE, ACTOR, "close", "digest"));
        assertThat(state(queued)).isEqualTo("queued");
        assertThat(queueRevision(session)).isEqualTo(before);
        assertThat(store.requireSession(TENANT, session).status()).isEqualTo("ACTIVE");
    }

    // 【補足】PROPAGATION_NESTED（セーブポイントを使う入れ子トランザクション）内で CLOSE 受付後に例外を投げ、
    // セッション状態・メッセージ状態・queue_revision がまとめてロールバックされる（中途半端に残らない）ことを検証する。
    @Test
    void rollsBackLifecycleStatusMessagesAndQueueRevisionTogether() {
        Message queued = command("queued", submit("queued")).messages().getFirst();
        long before = queueRevision(session);
        var nested = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        nested.setPropagationBehavior(TransactionDefinition.PROPAGATION_NESTED);
        assertThatThrownBy(() -> nested.executeWithoutResult(transaction -> {
            store.beginOperation(TENANT, session, OperationKind.CLOSE, ACTOR, "rollback", "digest");
            assertThat(state(queued)).isEqualTo("withdrawn");
            assertThat(queueRevision(session)).isEqualTo(before + 1);
            throw new IllegalStateException("after retirement");
        })).isInstanceOf(IllegalStateException.class).hasMessage("after retirement");
        assertThat(store.requireSession(TENANT, session).status()).isEqualTo("ACTIVE");
        assertThat(state(queued)).isEqualTo("queued");
        assertThat(queueRevision(session)).isEqualTo(before);
        assertThat(store.beginOperation(TENANT, session, OperationKind.CLOSE, ACTOR, "rollback", "digest").replayed()).isFalse();
        assertThat(queueRevision(session)).isEqualTo(before + 1);
    }

    // 【補足】旧バージョンの挙動で queued のまま残ったメッセージ（UPDATE で再現）も、CLOSE 完了時やアーカイブ解除時に
    // 撤回されることを検証する。アーカイブ解除はセッションを CLOSED に戻すだけで ACTIVE に再活性化せず、
    // 同じ解除の再実行では queue_revision を二重に進めない。
    @Test
    void retiresLegacyQueuedInputAtCompletionAndUnarchiveWithoutReactivation() {
        Message queued = command("queued", submit("queued")).messages().getFirst();
        var close = store.beginOperation(TENANT, session, OperationKind.CLOSE, ACTOR, "close", "digest");
        jdbc.update("UPDATE ma_user_message SET state = 'queued' WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        long beforeCompletion = queueRevision(session);
        var claim = store.claimOperation(TENANT, session, close.operation().operationId(), "worker", Duration.ofMinutes(1)).orElseThrow();
        assertThat(store.completeOperation(TENANT, session, claim.operationId(), "worker", claim.claimGeneration(), true)).isTrue();
        assertThat(state(queued)).isEqualTo("withdrawn");
        assertThat(queueRevision(session)).isEqualTo(beforeCompletion + 1);
        store.beginOperation(TENANT, session, OperationKind.ARCHIVE, ACTOR, "archive", "digest");
        jdbc.update("UPDATE ma_user_message SET state = 'queued' WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        long beforeUnarchive = queueRevision(session);
        store.beginSessionMutation(TENANT, "UNARCHIVE_SESSION", "unarchive", "digest", session, SessionMutationKind.UNARCHIVE);
        store.completeSessionMutation(TENANT, "UNARCHIVE_SESSION", "unarchive", session, SessionMutationKind.UNARCHIVE, null, null);
        assertThat(store.requireSession(TENANT, session).status()).isEqualTo("CLOSED");
        assertThat(state(queued)).isEqualTo("withdrawn");
        assertThat(queueRevision(session)).isEqualTo(beforeUnarchive + 1);
        store.completeSessionMutation(TENANT, "UNARCHIVE_SESSION", "unarchive", session, SessionMutationKind.UNARCHIVE, null, null);
        assertThat(queueRevision(session)).isEqualTo(beforeUnarchive + 1);
    }

    // 【補足】ワークスペース付きセッション（親）と子セッション（サブエージェント用）について、
    // 親の CLOSE / DELETE 受付で親のキューだけが撤回され、子は子自身の終了受付時に撤回されることを検証する。
    // CLOSE の場合は、さらにアーカイブ → アーカイブ解除でも残留メッセージが撤回され、再実行は冪等であることを確認する。
    @ParameterizedTest
    @EnumSource(value = OperationKind.class, names = {"CLOSE", "DELETE"})
    void retiresWorkspaceAndChildQueuesAtPendingStatus(OperationKind kind) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var workspaceStore = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state) VALUES (?, 'queue-workspace', 1, 'queue-storage', 'Queue', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, 'queue-workspace', ?, 'OPERATOR')",
                TENANT, ACTOR.getBytes(StandardCharsets.UTF_8));
        String parent = workspaceStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(TENANT).actorId(ACTOR).idempotencyKey("workspace-create").requestDigest("digest").agentId("qwen-code")
                .selection(new WorkspaceSelection("queue-workspace", ".")).build()).sessionId();
        String child = workspaceStore.insertChildSessionCommand(TENANT, parent, "child-create", "digest", "child", List.of(), null,
                new SessionLineage(parent, parent, "queue-child-run", 1)).sessionId();
        messages.command(TENANT, ACTOR, parent, "parent-message", submit("parent"));
        messages.command(TENANT, ACTOR, child, "child-message", submit("child"));
        long parentRevision = queueRevision(parent);
        long childRevision = queueRevision(child);
        var parentOperation = kind == OperationKind.CLOSE
                ? workspaceStore.beginWorkspaceClose(TENANT, parent, ACTOR, ACTOR, "workspace-close", "digest", true)
                : workspaceStore.beginWorkspaceLifecycle(TENANT, parent, kind, ACTOR, ACTOR, "workspace-delete", "digest", true,
                        WorkspaceToolProfiles.lifecycleProtocol(WorkspaceToolProfiles.FILES));
        assertThat(workspaceStore.requireSession(TENANT, parent).status()).isEqualTo(kind == OperationKind.CLOSE ? "CLOSING" : "DELETING");
        assertThat(queueRevision(parent)).isEqualTo(parentRevision + 1);
        assertThat(queueRevision(child)).isEqualTo(childRevision);
        workspaceStore.beginChildClose(TENANT, parent, child, "queue-child-run", ACTOR, "child-close", "digest", true);
        assertThat(workspaceStore.requireSession(TENANT, child).status()).isEqualTo("CLOSING");
        assertThat(queueRevision(child)).isEqualTo(childRevision + 1);
        assertThat(jdbc.queryForList("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id IN (?, ?)",
                String.class, TENANT, parent, child)).containsOnly("withdrawn").hasSize(2);
        if (kind == OperationKind.CLOSE) {
            var claim = workspaceStore.claimOperation(TENANT, parent, parentOperation.operation().operationId(), "worker", Duration.ofMinutes(1)).orElseThrow();
            assertThat(workspaceStore.completeOperation(TENANT, parent, claim.operationId(), "worker", claim.claimGeneration(), true)).isTrue();
            workspaceStore.beginWorkspaceLifecycle(TENANT, parent, OperationKind.ARCHIVE, ACTOR, ACTOR, "archive", "digest", false);
            jdbc.update("UPDATE ma_user_message SET state = 'queued' WHERE tenant_id = ? AND session_id = ?", TENANT, parent);
            var unarchived = workspaceStore.unarchiveWorkspaceSession(TENANT, parent, ACTOR, "unarchive", "digest");
            assertThat(unarchived.session().status()).isEqualTo("CLOSED");
            assertThat(queueRevision(parent)).isEqualTo(parentRevision + 2);
            assertThat(workspaceStore.unarchiveWorkspaceSession(TENANT, parent, ACTOR, "unarchive", "digest").replayed()).isTrue();
            assertThat(queueRevision(parent)).isEqualTo(parentRevision + 2);
        }
    }

    // 【補足】readySessions（次に配送すべきセッション一覧）の検証:
    //   - 公平性: last_dispatch_at（最後に配送を試みた時刻）が古い順、同順位はテナント・セッション順で最大 32 件。
    //     attempted で配送試行を記録すると、残りのセッションが次の一覧の先頭に来る。
    //   - 重複なし: メッセージが複数あっても 1 セッション 1 行（DISTINCT ではなく EXISTS で実現）。
    //   - 除外: 一時停止中、claimed / recovery_blocked を含む、進行中ターンあり、非 ACTIVE、メッセージ 0 件のセッション。
    @Test
    void readySessionsAreUniqueFairAndExcludeEveryDispatchBarrier() {
        record Ready(String tenant, String session, long dispatched) { }
        List<Ready> expected = new ArrayList<>();
        for (int index = 35; index >= 0; index--) {
            String tenant = index % 2 == 0 ? "queue-a" : "queue-b";
            String target = "ready-" + String.format("%02d", index / 2) + "-" + tenant;
            seedQueue(tenant, target, "ACTIVE", 3);
            jdbc.update("UPDATE ma_user_message_queue SET last_dispatch_at = ? WHERE tenant_id = ? AND session_id = ?",
                    index % 3, tenant, target);
            expected.add(new Ready(tenant, target, index % 3));
        }
        seedQueue(TENANT, "paused", "ACTIVE", 1);
        jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE WHERE tenant_id = ? AND session_id = ?", TENANT, "paused");
        for (String state : List.of("claimed", "recovery_blocked")) {
            seedQueue(TENANT, state, "ACTIVE", 2);
            jdbc.update("UPDATE ma_user_message SET state = ? WHERE tenant_id = ? AND session_id = ? AND sequence_number = 1", state, TENANT, state);
        }
        for (String status : List.of("ACCEPTED", "RUNNING", "CANCELLING", "RECOVERY_BLOCKED")) {
            seedQueue(TENANT, status, "ACTIVE", 1);
            jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, ?, ?, '[]', 'digest', ?, 1, 1)", TENANT, status, status, status, status);
        }
        for (String status : List.of("CLOSING", "DELETING", "CLOSED", "ARCHIVED", "DELETED")) {
            seedQueue(TENANT, status, status, 1);
        }
        seedQueue(TENANT, "empty", "ACTIVE", 0);
        expected.sort(Comparator.comparingLong(Ready::dispatched).thenComparing(Ready::tenant).thenComparing(Ready::session));
        List<Map<String, String>> ordered = expected.stream().map(row -> Map.of("tenant", row.tenant(), "session", row.session())).toList();
        var observed = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper) {
                assertThat(sql).startsWith("SELECT q.tenant_id, q.session_id, q.last_dispatch_at FROM ma_user_message_queue q JOIN ma_session s")
                        .contains("EXISTS (SELECT 1 FROM ma_user_message m", "ORDER BY q.last_dispatch_at, q.tenant_id, q.session_id LIMIT 32")
                        .doesNotContain("DISTINCT");
                return super.query(sql, mapper);
            }
        };
        var ready = new JdbcManagedUserMessageStore(observed, json, digests, mock(ManagedAgentService.class));
        assertThat(ready.readySessions()).containsExactlyElementsOf(ordered.subList(0, 32));
        ordered.subList(0, 32).forEach(row -> messages.attempted(row.get("tenant"), row.get("session")));
        var next = messages.readySessions();
        assertThat(next).hasSize(32);
        assertThat(next.subList(0, 4)).containsExactlyElementsOf(ordered.subList(32, 36));
    }

    // 【補足】互換性のための一括撤回処理 retireClosed の走査を検証する:
    //   - 1 回の呼び出しで最大 32 キューだけを見る（処理量の上限）。走査クエリは JOIN や状態条件を含まない単純な id 範囲検索。
    //   - 空のキューやセッション行が消えたキューも読み飛ばしてカーソルを進め、末尾まで行くと 0 に戻る（wrap）。
    //   - 周回の終端 MAX(id) は周回の開始時だけ取得する。
    //   - 非 ACTIVE（CLOSING / CLOSED）のセッションの queued メッセージだけを撤回し、queue_revision を 1 進める。
    @Test
    void compatibilitySweepBoundsSourceQueuesAdvancesAcrossEmptyAndMissingSessionsAndWraps() {
        Message active = command("active", submit("active")).messages().getFirst();
        for (int index = 0; index < 64; index++) {
            seedQueue(TENANT, "empty-" + index, index % 2 == 0 ? "ACTIVE" : "CLOSED", 0);
        }
        jdbc.update("DELETE FROM ma_session WHERE tenant_id = ? AND session_id = ?", TENANT, "empty-0");
        seedQueue(TENANT, "legacy-closed", "CLOSING", 2);
        List<Long> ids = jdbc.queryForList("SELECT id FROM ma_user_message_queue ORDER BY id", Long.class);
        assertThat(ids).hasSize(66);
        List<Long> cursors = new ArrayList<>();
        List<Long> maxima = new ArrayList<>();
        List<String> stateReads = new ArrayList<>();
        var observed = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> type) {
                assertThat(sql).isEqualTo("SELECT MAX(id) FROM ma_user_message_queue");
                T value = super.queryForObject(sql, type);
                maxima.add(((Number) value).longValue());
                return value;
            }

            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                if (sql.startsWith("SELECT id, tenant_id, session_id FROM ma_user_message_queue")) {
                    assertThat(sql).contains("WHERE id > ? AND id <= ? ORDER BY id LIMIT 32").doesNotContain("JOIN", "EXISTS", "state", "status");
                    assertThat(arguments).hasSize(2);
                    assertThat(arguments[1]).isEqualTo(ids.getLast());
                    cursors.add((Long) arguments[0]);
                } else if (sql.startsWith("SELECT status FROM ma_session")) {
                    assertThat(sql).contains("tenant_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED");
                    stateReads.add((String) arguments[1]);
                }
                return super.query(sql, mapper, arguments);
            }

            @Override
            public int update(String sql, Object... arguments) {
                assertThat(sql).contains("WHERE tenant_id = ? AND session_id = ?");
                assertThat(arguments).hasSize(2);
                return super.update(sql, arguments);
            }
        };
        var sweep = new JdbcManagedUserMessageStore(observed, json, digests, mock(ManagedAgentService.class));
        sweep.retireClosed();
        assertThat(stateReads).hasSize(32);
        assertThat(queueRevision("legacy-closed")).isZero();
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        sweep.retireClosed();
        assertThat(stateReads).hasSize(64);
        assertThat(queueRevision("legacy-closed")).isZero();
        sweep.retireClosed();
        assertThat(stateReads).hasSize(66);
        assertThat(queueRevision("legacy-closed")).isEqualTo(1);
        assertThat(jdbc.queryForList("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, "legacy-closed")).containsExactly("withdrawn", "withdrawn");
        assertThat(state(active)).isEqualTo("queued");
        sweep.retireClosed();
        assertThat(state(active)).isEqualTo("withdrawn");
        assertThat(cursors).containsExactly(0L, ids.get(31), ids.get(63), 0L);
        assertThat(jdbc.queryForList("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ?"
                + " AND session_id NOT IN (?, ?)", Long.class, TENANT, session, "legacy-closed")).hasSize(64).containsOnly(0L);
        sweep.retireClosed();
        sweep.retireClosed();
        assertThat(queueRevision("legacy-closed")).isEqualTo(1);
        assertThat(queueRevision(session)).isEqualTo(2);
        assertThat(maxima).containsExactly(ids.getLast(), ids.getLast());
    }

    // 【補足】周回の終端固定と再訪問を 3 モードで検証する:
    //   - active: repair-0 は最初 ACTIVE なので撤回されず、後で CLOSED になっても同じ周回では戻らず、次の周回で撤回される。
    //   - deleted-tail: 周回途中で後半のキュー行が削除されても（ページ 0 件）、周回を正しく終えて次へ進む。
    //   - rollback: 撤回したトランザクションがロールバックされても、次の周回で再び撤回される（取りこぼさない）。
    // 途中で新しい行が追加されても、周回の終端は開始時の MAX(id) のままであることも確認する。
    @ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"active", "deleted-tail", "rollback"})
    void compatibilitySweepFreezesRoundAndRevisitsSkippedOrRolledBackRows(String mode) {
        boolean rollback = "rollback".equals(mode);
        boolean deletedTail = "deleted-tail".equals(mode);
        for (int index = 0; index < 64; index++) {
            seedQueue(TENANT, "repair-" + index, index == 0 && !rollback ? "ACTIVE" : "CLOSED", index == 0 ? 1 : 0);
        }
        var ids = jdbc.queryForList("SELECT id FROM ma_user_message_queue ORDER BY id", Long.class);
        assertThat(ids).hasSize(64);
        var bounds = new ArrayList<List<Object>>();
        var pageSizes = new ArrayList<Integer>();
        var maxima = new ArrayList<Long>();
        var observed = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> type) {
                assertThat(sql).isEqualTo("SELECT MAX(id) FROM ma_user_message_queue");
                T value = super.queryForObject(sql, type);
                maxima.add(((Number) value).longValue());
                return value;
            }

            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                var rows = super.query(sql, mapper, arguments);
                if (sql.startsWith("SELECT id, tenant_id, session_id FROM ma_user_message_queue")) {
                    assertThat(sql).contains("WHERE id > ? AND id <= ? ORDER BY id LIMIT 32")
                            .doesNotContain("JOIN", "EXISTS", "state", "status");
                    bounds.add(List.of(arguments));
                    pageSizes.add(rows.size());
                } else {
                    assertThat(sql).isEqualTo("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED");
                }
                return rows;
            }
        };
        var sweep = new JdbcManagedUserMessageStore(observed, json, digests, mock(ManagedAgentService.class));
        var nested = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        nested.setPropagationBehavior(TransactionDefinition.PROPAGATION_NESTED);
        nested.executeWithoutResult(status -> {
            sweep.retireClosed();
            if (rollback) {
                assertThat(queueRevision("repair-0")).isEqualTo(1);
                status.setRollbackOnly();
            }
        });
        assertThat(bounds).containsExactly(List.of(0L, ids.getLast()));
        assertThat(pageSizes).containsExactly(32);
        assertThat(queueRevision("repair-0")).isZero();
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, "repair-0");
        if (deletedTail) {
            jdbc.update("DELETE FROM ma_user_message_queue WHERE id > ?", ids.get(31));
        }
        for (int scan = 1; scan <= 2; scan++) {
            for (int index = 0; index < 32; index++) {
                seedQueue(TENANT, "new-" + scan + "-" + index, "ACTIVE", 0);
            }
            assertThat(maxima).containsExactly(ids.getLast());
            sweep.retireClosed();
            if (scan == 1) {
                assertThat(maxima).containsExactly(ids.getLast());
                assertThat(bounds.getLast()).containsExactly(ids.get(31), ids.getLast());
                assertThat(queueRevision("repair-0")).isZero();
                assertThat(jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                        String.class, TENANT, "repair-0")).isEqualTo("queued");
            }
        }
        long latest = jdbc.queryForObject("SELECT MAX(id) FROM ma_user_message_queue", Long.class);
        assertThat(maxima).containsExactly(ids.getLast(), latest);
        assertThat(bounds.getLast()).containsExactly(0L, latest);
        assertThat(pageSizes).containsExactly(32, deletedTail ? 0 : 32, 32);
        assertThat(queueRevision("repair-0")).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, "repair-0")).isEqualTo("withdrawn");
        assertThat(jdbc.queryForObject("SELECT revision FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, "repair-0")).isEqualTo(1);
    }

    // 【補足】以下はテスト用ヘルパー。queueRevision はキューの変更回数（クライアントが差分を検知するための番号）を読む。
    private long queueRevision(String target) {
        return jdbc.queryForObject("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, target);
    }

    // 【補足】API を通さずにセッション行・キュー行・queued メッセージ count 件を直接 INSERT する（大量・特殊状態のデータ準備用）。
    private void seedQueue(String tenant, String target, String status, int count) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified) VALUES (?, ?, 'agent', ?, 0, 0)",
                tenant, target, status);
        jdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, target);
        for (int index = 0; index < count; index++) {
            jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision, actor_id, input_json, state)"
                    + " VALUES (?, ?, ?, ?, 1, ?, '[]', 'queued')", tenant, target, "umsg_" + UUID.randomUUID(), index + 1, ACTOR);
        }
    }

    private Command submit(String text) {
        return new Command("submit", null, null, text(text));
    }

    // 【補足】サイドクエリ会話の記録（mainInputBoundary=0）を用意する。conversationBoundary() はその値を読み出す。
    private void seedConversationBoundary() {
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,domain,record_id,"
                        + "revision,record_kind,options_json,gmt_create) VALUES (?,?,?,?,1,'CONVERSATION',?,1)",
                TENANT, session, "side_query_conversation", "side_query_conversation", "{\"mainInputBoundary\":0}");
    }

    private long conversationBoundary() throws Exception {
        return json.readTree(jdbc.queryForObject("SELECT options_json FROM ma_session_record"
                        + " WHERE tenant_id=? AND session_id=? AND record_kind='CONVERSATION'", String.class, TENANT, session))
                .path("mainInputBoundary").asLong();
    }

    private List<InputBlock> text(String text) {
        return List.of(new InputBlock("input_text", text));
    }

    private Snapshot command(String key, Command command) {
        return messages.command(TENANT, ACTOR, session, key, command);
    }

    private Snapshot query() {
        return messages.queryMessages(TENANT, ACTOR, session);
    }

    // 【補足】指定状態のターン行を直接作り、その prompt_id を返す。claim はこの prompt_id でターンを特定する。
    private String turn(String status) {
        String id = "turn-" + UUID.randomUUID();
        String prompt = "prompt-" + UUID.randomUUID();
        long created = jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, session) + 1;
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)",
                TENANT, session, id, prompt, "sha256:" + "0".repeat(64), status, created, created);
        return prompt;
    }

    private String state(Message message) {
        return jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ? AND message_id = ?",
                String.class, TENANT, session, message.id());
    }

    // 【補足】ジャーナルにユーザーメッセージがコミットされたことを示すレコード（message.committed）を組み立て、
    // 本番と同じ JdbcManagedUserMessageStore.capture に渡す。identity は "<messageId>:<revision>" 形式が正。
    private void capture(String identity, long sequence) throws Exception {
        var record = json.valueToTree(Map.of("managedSession", Map.of(
                "kind", "message.committed", "sequence", sequence,
                "payload", Map.of("role", "user", "messageId", identity))));
        JdbcManagedUserMessageStore.capture(jdbc, TENANT, session, List.of(record));
    }

    // 【補足】ManagedAgentException が投げられ、そのエラーコードが期待値であることを確認するヘルパー。
    private void assertCode(String code, org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
