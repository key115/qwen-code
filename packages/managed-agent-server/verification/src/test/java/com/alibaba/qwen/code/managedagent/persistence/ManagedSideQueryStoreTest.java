package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.*;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedSideQueryStore の単体テスト。
// 「サイドクエリ（side query）」は、メインの会話（ジャーナル）を汚さずに追加で投げる質問で、
// 種類は "btw"（ついでの質問）と "recap"（これまでの要約）。状態遷移はおおむね次のとおり:
//   admit（受付）→ claim（実行インスタンスが担当を確保）→ stage（入力リソースを一時保存）
//   → publishInput（入力確定）→ start（実行開始, RUNNING）→ snapshot（結果保存）/ cancel / interrupt
// テストでは各 API が状態の整合性・冪等性・アクター（ユーザー）ごとのプライバシーを守るかを確認する。
// 既定は H2、ManagedSideQueryStoreMySqlIT が dataSource() を差し替えて MySQL でも実行する。
class ManagedSideQueryStoreTest {
    protected JdbcTemplate jdbc;
    protected ManagedSideQueryStore queries;
    protected TransactionTemplate transactions;
    private DataSourceTransactionManager manager;
    protected String tenant;
    protected final String session = "session";
    protected final String actor = "actor";

    // 【補足】テナント ID をテストごとにランダムにし、セッション行・イベントストリーム・セッションヘッドを直接 INSERT する。
    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        transactions = new TransactionTemplate(manager);
        tenant = UUID.randomUUID().toString();
        initialize();
    }

    // 【補足】LOCK_TIMEOUT=10000 は H2 のロック待ち上限（ミリ秒）。並行テストで即座に失敗しないようにする。
    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:side-query-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】ストアが参照する最小限のセッションデータを作り、依存をモック化する。
    // - ManagedWorkspaceRegistry: "actor" をセッションの所有者として扱う（他のアクターは所有者でない → 404）。
    // - ManagedSessionModelConfigs: モデル設定のダイジェストを固定値で返す。
    private void initialize() {
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'qwen-code',1,1)", tenant, session);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id,session_id,stream_kind,stream_id,gmt_modified) VALUES (?,?,'SESSION','',1)", tenant, session);
        jdbc.update("INSERT INTO ma_session_head (tenant_id,workspace_id,session_id,state,writer_generation,"
                        + "journal_revision,committed_sequence,activation_epoch,gmt_create,gmt_modified,harness_session_id,head_kind)"
                        + " VALUES (?,'ws',?,'ACTIVE',0,0,0,0,1,1,?,'MANAGED_SESSION')",
                tenant, session, session);
        var registry = mock(ManagedWorkspaceRegistry.class);
        when(registry.isSessionOwner(tenant, actor, session)).thenReturn(true);
        var models = mock(ManagedSessionModelConfigs.class);
        when(models.digest(tenant, session)).thenReturn("sha256:" + "a".repeat(64));
        queries = new ManagedSideQueryStore(jdbc, new ObjectMapper(), mock(HarnessRules.class), registry, models, manager);
    }

    // 【補足】ワークスペースに紐付いていないセッションでも、frozen()（実行時に固定する入力情報）の
    // workspaceId はジャーナル側（ma_session_head の 'ws'）から取られることを確認する。
    @Test
    void frozenInputUsesTheJournalWorkspaceForAnUnboundSession() {
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Claim claim = tx(() -> queries.claim(tenant, session, id, "instance", "boot"));
        assertThat(tx(() -> queries.frozen(tenant, session, id, claim)).workspaceId()).isEqualTo("ws");
    }

    // 【補足】冪等性（idempotency）とアクター単位の分離の検証:
    // 1. 同じキー・同じ内容の再送は、dispatch=false（機能無効化中）でも同じ queryId を返す（受領証の再生）。
    // 2. 同じキーで内容が違えば idempotency_conflict。
    // 3. 他人（"stranger"）からは 404（存在自体を隠す）。
    // 4. btw が実行中の間は別の btw は side_query_active で拒否。種類が違う recap は受け付けられる。
    @Test
    void actorPrivateReceiptReplaysAcrossDisableAndRejectsPayloadChanges() {
        Admission first = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true));
        assertThat(first.dispatch()).isTrue();
        assertThat(tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), false)).query().queryId())
                .isEqualTo(first.query().queryId());
        assertThatThrownBy(() -> tx(() -> queries.admit(tenant, actor, session, btw("key", "changed"), true)))
                .hasFieldOrPropertyWithValue("code", "idempotency_conflict");
        assertThatThrownBy(() -> tx(() -> queries.get(tenant, "stranger", session, first.query().queryId())))
                .hasFieldOrPropertyWithValue("status", 404);
        assertThatThrownBy(() -> tx(() -> queries.admit(tenant, actor, session, btw("other", "other"), true)))
                .hasFieldOrPropertyWithValue("code", "side_query_active");
        assertThat(tx(() -> queries.admit(tenant, actor, session, new Create("recap", "manual", null, "recap", null, null), true)).dispatch())
                .isTrue();
    }

    // 【補足】RUNNING になる前のキャンセルが優先されること。キャンセル後は active=false、
    // publishInput は side_query_terminal で拒否、ステージ済み入力への参照（ma_resource_ref）は外れ、
    // ManagedProjectionResourceCollector（不要リソースの回収処理）が入力リソースを COLLECTED にして中身を消すこと。
    // セッション自体は ACTIVE のまま（サイドクエリの後始末がセッション本体に影響しない）。
    @Test
    void cancellationWinsBeforeRunningAndReleasedStagingIsCollectedOnLiveSession() {
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Claim claim = tx(() -> queries.claim(tenant, session, id, "instance", "boot"));
        var manifest = resource("input", "{}");
        tx(() -> {
            queries.stage(tenant, session, id, claim, manifest);
            return null;
        });
        tx(() -> queries.cancel(tenant, actor, session, id));
        assertThat(tx(() -> queries.active(tenant, session, id, claim))).isFalse();
        assertThatThrownBy(() -> tx(() -> queries.publishInput(tenant, session, id, claim,
                new InputPublication("input", manifest.digest(), List.of("input")))))
                .hasFieldOrPropertyWithValue("code", "side_query_terminal");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind='SIDE_QUERY'", Integer.class)).isZero();
        assertThat(new ManagedProjectionResourceCollector(jdbc, manager).runOnce()).isTrue();
        assertThat(jdbc.queryForMap("SELECT state,inline_bytes FROM ma_resource WHERE resource_id=?", "input"))
                .containsEntry("state", "COLLECTED").containsEntry("inline_bytes", null);
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id=? AND session_id=?", String.class, tenant, session))
                .isEqualTo("ACTIVE");
    }

    // 【補足】start() は CAS（Compare-And-Set、条件付き更新）なので 1 回目だけ true、2 回目は false。
    // RUNNING 後は入力リソースの取得は state_conflict。キャンセル後に遅れて届いた結果（snapshot）は拒否され、
    // 状態が cancelled から復活しないことを確認する。
    @Test
    void completeInputHasOneRunningCasAndLateResultsCannotReviveCancellation() {
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Claim claim = tx(() -> queries.claim(tenant, session, id, "instance", "boot"));
        var manifest = resource("input", "{}");
        tx(() -> {
            queries.stage(tenant, session, id, claim, manifest);
            return null;
        });
        tx(() -> queries.publishInput(tenant, session, id, claim, new InputPublication("input", manifest.digest(), List.of("input"))));
        assertThat(tx(() -> queries.start(tenant, session, id, claim))).isTrue();
        assertThat(tx(() -> queries.start(tenant, session, id, claim))).isFalse();
        assertThatThrownBy(() -> tx(() -> queries.resource(tenant, session, id, claim, "input")))
                .hasFieldOrPropertyWithValue("code", "side_query_state_conflict");
        tx(() -> queries.cancel(tenant, actor, session, id));
        assertThatThrownBy(() -> tx(() -> queries.snapshot(tenant, session, id, claim,
                new ResultUpdate("completed", "success", "late", null, null))))
                .hasFieldOrPropertyWithValue("code", "side_query_terminal");
        assertThat(tx(() -> queries.get(tenant, actor, session, id)).status()).isEqualTo("cancelled");
    }

    // 【補足】成功したサイドクエリの質問と回答は入力リソースの後片付け後も残り、同じアクターの次のサイドクエリの
    // privateHistory（そのアクター専用の過去 Q&A）として渡されること。また、claim を別の bootId で偽装すると
    // side_query_claim_conflict になる（担当インスタンスの取り違え防止）。
    @Test
    void successfulTextAndQuestionSurviveInputCleanupAndFeedOnlySameActorHistory() {
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Claim claim = tx(() -> queries.claim(tenant, session, id, "instance", "boot"));
        var input = resource("input", "{}");
        tx(() -> {
            queries.stage(tenant, session, id, claim, input);
            return null;
        });
        tx(() -> queries.publishInput(tenant, session, id, claim, new InputPublication("input", input.digest(), List.of("input"))));
        tx(() -> queries.start(tenant, session, id, claim));
        tx(() -> queries.snapshot(tenant, session, id, claim, new ResultUpdate("completed", "success", "answer", null, null)));
        Query saved = tx(() -> queries.get(tenant, actor, session, id));
        assertThat(saved.question()).isEqualTo("question");
        assertThat(saved.text()).isEqualTo("answer");
        String next = tx(() -> queries.admit(tenant, actor, session, btw("next", "followup"), true)).query().queryId();
        Claim nextClaim = tx(() -> queries.claim(tenant, session, next, "instance", "boot"));
        assertThat(tx(() -> queries.frozen(tenant, session, next, nextClaim)).privateHistory())
                .containsExactly(new Pair("question", "answer"));
        assertThatThrownBy(() -> tx(() -> queries.frozen(tenant, session, next,
                new Claim("instance", "other-boot", nextClaim.generation(), nextClaim.token()))))
                .hasFieldOrPropertyWithValue("code", "side_query_claim_conflict");
    }

    // 【補足】メイン会話への入力受付（mainInputAccepted）で mainInputBoundary（メイン入力の区切り番号）が 1 進むが、
    // contentVersion や完了ターン数は変わらないことを確認する。recap が「古い会話内容」に基づくものか判定する材料になる。
    @Test
    void mainInputBoundaryAdvancesOnAdmissionButNotProjectionNoise() {
        Context initial = tx(() -> queries.context(tenant, actor, session));
        tx(() -> {
            SideQueryConversation.mainInputAccepted(jdbc, tenant, session);
            return null;
        });
        Context next = tx(() -> queries.context(tenant, actor, session));
        assertThat(next.mainInputBoundary()).isEqualTo(initial.mainInputBoundary() + 1);
        assertThat(next.contentVersion()).isEqualTo(initial.contentVersion());
        assertThat(next.completedUserTurnCount()).isZero();
    }

    // 【補足】自動 recap（automatic）の規則:
    // 1. 指定した mainInputBoundary が現在と食い違う（古い）なら side_query_context_changed で拒否。
    // 2. 自動 recap 受付後に手動 recap を投げると、同じクエリに合流して dispatch=false（二重実行しない）。
    // 3. 自動 recap が失敗（interrupt）した後、同じ文脈での自動 recap 再送は同じ失敗クエリを返し再実行しない
    //    （失敗をループで繰り返さないため）。手動の recap なら新しいクエリとして再試行できる。
    @Test
    void automaticRecapRejectsStaleInputAndNeverReadmitsAnAttemptAfterFailure() throws Exception {
        Context initial = tx(() -> queries.context(tenant, actor, session));
        var state = new ObjectMapper().createObjectNode().put("mainInputBoundary", initial.mainInputBoundary())
                .put("completedUserTurnCount", 3).put("contentVersion", initial.contentVersion());
        jdbc.update("UPDATE ma_session_record SET options_json=? WHERE tenant_id=? AND session_id=? AND record_kind='CONVERSATION'",
                state.toString(), tenant, session);
        var stale = new Create("recap", "automatic", null, "stale", initial.contentVersion(), initial.mainInputBoundary() + 1);
        assertThatThrownBy(() -> tx(() -> queries.admit(tenant, actor, session, stale, true)))
                .hasFieldOrPropertyWithValue("code", "side_query_context_changed");
        var automatic = new Create("recap", "automatic", null, "auto", initial.contentVersion(), initial.mainInputBoundary());
        Admission first = tx(() -> queries.admit(tenant, actor, session, automatic, true));
        assertThat(first.dispatch()).isTrue();
        Admission manual = tx(() -> queries.admit(tenant, actor, session, new Create("recap", "manual", null, "manual", null, null), true));
        assertThat(manual.query().queryId()).isEqualTo(first.query().queryId());
        assertThat(manual.dispatch()).isFalse();
        tx(() -> queries.interrupt(tenant, session, first.query().queryId(), "model_error"));
        var again = new Create("recap", "automatic", null, "auto-again", initial.contentVersion(), initial.mainInputBoundary());
        Admission replay = tx(() -> queries.admit(tenant, actor, session, again, true));
        assertThat(replay.query().queryId()).isEqualTo(first.query().queryId());
        assertThat(replay.dispatch()).isFalse();
        Admission retry = tx(() -> queries.admit(tenant, actor, session, new Create("recap", "manual", null, "retry", null, null), true));
        assertThat(retry.dispatch()).isTrue();
        assertThat(retry.query().queryId()).isNotEqualTo(first.query().queryId());
    }

    // 【補足】claim 時に取るジャーナルの読み取りリース（ma_read_lease）は frozen() で延長されないこと、
    // publishInput 後はリースが解放され、その間にメイン会話のジャーナルが進んでいても（journal_revision=1）
    // サイドクエリの入力元は取得時点（revision 0）のまま確定することを確認する。サイドクエリがメイン会話の書き込みを止めないための仕様。
    @Test
    void preparationReadLeaseNeverRenewsAndPublicationAllowsLaterJournalAppends() {
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Claim claim = tx(() -> queries.claim(tenant, session, id, "instance", "boot"));
        Long expiry = jdbc.queryForObject("SELECT expires_at FROM ma_read_lease", Long.class);
        tx(() -> queries.frozen(tenant, session, id, claim));
        assertThat(jdbc.queryForObject("SELECT expires_at FROM ma_read_lease", Long.class)).isEqualTo(expiry);
        var manifest = resource("input", "{}");
        tx(() -> {
            queries.stage(tenant, session, id, claim, manifest);
            return null;
        });
        jdbc.update("UPDATE ma_session_head SET journal_revision=1,committed_sequence=1,last_commit_digest=?", "b".repeat(64));
        Query ready = tx(() -> queries.publishInput(tenant, session, id, claim,
                new InputPublication("input", manifest.digest(), List.of("input"))));
        assertThat(ready.source().journalRevision()).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease", Integer.class)).isZero();
    }

    // 【補足】「完了したユーザーターン数」の数え方を検証する。ジャーナルに次のイベントを直接書き込む:
    // - web_shell からの入力で completed → 数える（1 件目）
    // - schedule（バックグラウンド実行）→ 数えない / outcome=error → 数えない / 未完了（running）→ 数えない
    // その後 running の turn.settled を追記すると 2 件になり contentVersion も変わる。usage.updated のような
    // 会話内容に関係ないイベントでは件数も contentVersion も変わらない。最後に、受け付けたサイドクエリの
    // source に最後の完了ターンのシーケンス（8）と最新コミット済みシーケンス（9）が記録されることを確認する。
    @Test
    void completedConversationCountsOnlyAcceptedSuccessfulRealUserTurnsFromJournalEnvelopes() throws Exception {
        var json = new ObjectMapper();
        var events = List.of(
                Map.of("kind", "input.accepted", "sequence", 1, "payload", Map.of("turnId", "user", "source", "web_shell")),
                Map.of("kind", "turn.settled", "sequence", 2, "payload", Map.of("turnId", "user", "outcome", "completed")),
                Map.of("kind", "input.accepted", "sequence", 3, "payload", Map.of("turnId", "background", "source", "schedule")),
                Map.of("kind", "turn.settled", "sequence", 4, "payload", Map.of("turnId", "background", "outcome", "completed")),
                Map.of("kind", "input.accepted", "sequence", 5, "payload", Map.of("turnId", "failed", "source", "web_shell")),
                Map.of("kind", "turn.settled", "sequence", 6, "payload", Map.of("turnId", "failed", "outcome", "error")),
                Map.of("kind", "input.accepted", "sequence", 7, "payload", Map.of("turnId", "running", "source", "web_shell")));
        var body = new StringBuilder();
        for (var event : events) {
            body.append(json.writeValueAsString(Map.of("subtype", "managed_session_event_v1", "managedSession", event))).append('\n');
        }
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String commit = "a".repeat(64);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id,workspace_id,session_id,journal_revision,command_ref,"
                        + "transaction_id,operation,command_id,content_digest,first_sequence,last_sequence,event_count,commit_digest,"
                        + "writer_generation,writer_id,writer_token_hash,activation_epoch,record_encoding,record_bytes,byte_length,record_digest,gmt_create)"
                        + " VALUES (?,'ws',?,1,?,'tx','test','command',?,1,7,7,?,1,'writer',?,1,'identity',?,?,?,1)",
                tenant, session, ManagedIdentityRefs.commandRef("test", "command"), "c".repeat(64), commit, "d".repeat(64), bytes, bytes.length, JournalStoreRows.sha256(bytes));
        jdbc.update("UPDATE ma_session_head SET journal_revision=1,committed_sequence=7,last_commit_digest=?", commit);
        Context context = tx(() -> queries.context(tenant, actor, session));
        assertThat(context.completedUserTurnCount()).isEqualTo(1);
        appendDelta(2, 8, "turn.settled", Map.of("turnId", "running", "outcome", "completed"), commit, "e".repeat(64));
        Context settled = tx(() -> queries.context(tenant, actor, session));
        assertThat(settled.completedUserTurnCount()).isEqualTo(2);
        assertThat(settled.contentVersion()).isNotEqualTo(context.contentVersion());
        appendDelta(3, 9, "usage.updated", Map.of(), "e".repeat(64), "f".repeat(64));
        Context noise = tx(() -> queries.context(tenant, actor, session));
        assertThat(noise.completedUserTurnCount()).isEqualTo(2);
        assertThat(noise.contentVersion()).isEqualTo(settled.contentVersion());
        String id = tx(() -> queries.admit(tenant, actor, session, btw("key", "question"), true)).query().queryId();
        Query query = tx(() -> queries.get(tenant, actor, session, id));
        assertThat(query.source().completedTurnSequence()).isEqualTo(8);
        assertThat(query.source().committedSequence()).isEqualTo(9);
    }

    // 【補足】ジャーナルに 1 イベント分のコミット行を追記し、セッションヘッドを進めるヘルパー。
    // previous_commit_digest で前のコミットとハッシュ連鎖させる（改ざん・欠落検出のための構造）。
    private void appendDelta(long revision, long sequence, String kind, Map<String, String> payload,
            String previous, String commit) throws Exception {
        var event = Map.of("subtype", "managed_session_event_v1", "managedSession",
                Map.of("kind", kind, "sequence", sequence, "payload", payload));
        byte[] bytes = (new ObjectMapper().writeValueAsString(event) + "\n").getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id,workspace_id,session_id,journal_revision,command_ref,"
                        + "transaction_id,operation,command_id,content_digest,first_sequence,last_sequence,event_count,previous_commit_digest,commit_digest,"
                        + "writer_generation,writer_id,writer_token_hash,activation_epoch,record_encoding,record_bytes,byte_length,record_digest,gmt_create)"
                        + " VALUES (?,'ws',?,?,?,?,'test',?,?,?, ?,1,?,?,1,'writer',?,1,'identity',?,?,?,1)",
                tenant, session, revision, ManagedIdentityRefs.commandRef("test", "command-" + revision), "tx-" + revision,
                "command-" + revision, "c".repeat(64), sequence, sequence, previous, commit, "d".repeat(64),
                bytes, bytes.length, JournalStoreRows.sha256(bytes));
        jdbc.update("UPDATE ma_session_head SET journal_revision=?,committed_sequence=?,last_commit_digest=?", revision, sequence, commit);
    }

    // 【補足】手動の btw サイドクエリ作成要求を作る。key は冪等キー。
    private static Create btw(String key, String question) {
        return new Create("btw", "manual", question, key, null, null);
    }

    // 【補足】サイドクエリ入力用のインラインリソース（Base64 + SHA-256）を作る。
    private static CommitResource resource(String id, String content) {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        return new CommitResource(id, "managed-side-query-input", 1, bytes.length,
                JournalStoreRows.sha256(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    // 【補足】処理を 1 つのトランザクションで実行するヘルパー（Supplier は Java の「引数なしで値を返す関数」型）。
    protected <T> T tx(Supplier<T> action) {
        return transactions.execute(status -> action.get());
    }
}
