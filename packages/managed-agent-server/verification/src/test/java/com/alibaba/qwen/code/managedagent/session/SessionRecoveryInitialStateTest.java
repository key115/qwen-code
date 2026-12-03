package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SessionRecoveryService が「まだ何も実行していない初期状態の Session」を
// どう判定するかを検証する。背景:
//   - Session の実体は、Harness 側の qwen-code が書くジャーナル（journal = 変更履歴をコミット単位で追記したもの）で、
//     制御プレーンの DB（ma_session_journal_tx / ma_session_head / ma_resource）に保存される。
//   - Harness のキャッシュが失われた後に新しいターンを受け付けてよいかは、通常は Harness に復旧状態を問い合わせて決める。
//   - ただし「初期記録（genesis）と名前変更（rename）だけ」の手付かずのジャーナルだと DB 上で証明できれば、
//     Harness に再接続せずに次のターンを許可できる（nextTurnAllowed=true）。
// このテストは、その「初期状態の証明」が厳格であること、つまり実行の痕跡・未知のイベント・破損・欠落・
// 読み取り中の変化が少しでもあれば証明失敗（許可しない）になることを多数のケースで確認する。
// 本物のジャーナルを作るため、Node.js のスクリプト（test/resources/recovery-initial-journal.mjs）を
// 子プロセスで実行して Core 実装と同じ形式のコミットを生成している（prepareGenesis 参照）。
class SessionRecoveryInitialStateTest {
    private static final String TENANT = "initial-tenant";
    private static final String WORKSPACE = "initial-workspace";
    // 【補足】TOKEN はジャーナル書き込み API の認証トークン（テスト用の固定値）。
    private static final String TOKEN = "initial-writer-token-01234567890";
    private final ObjectMapper json = new ObjectMapper();
    private final RequestDigests digests = new RequestDigests();
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
    private JdbcDataSource source;
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private JdbcManagedSessionStore journals;
    private ManagedAgentService sessions;
    private String sessionId;
    // 【補足】generation = 書き手の世代番号（acquireWriter で取得）、revision = 次にコミットするジャーナル版、
    // sequence = 最後にコミットしたイベント連番。commit() が呼ばれるたびに進む。nativeFixture は生成したコミット一式の JSON。
    private long generation;
    private long revision;
    private long sequence;
    private JsonNode nativeFixture;
    // 【補足】@TempDir は JUnit 5 がテストごとに一時ディレクトリを作って注入し、終了後に削除する注釈。
    @TempDir
    private Path directory;

    // 【補足】H2 インメモリ DB 上に ManagedAgentStore（Session/ターン管理）と JdbcManagedSessionStore（ジャーナル保存）を作り、
    // タイトル "Untouched" の空の Session を 1 つ作成する。Harness と HarnessCoordinator は mock。
    @BeforeEach
    void setup() {
        source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:recovery-initial-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), events -> {}, registry,
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        journals = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsFencedTitles()).thenReturn(true);
        sessions = new ManagedAgentService(store, digests, coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        sessionId = sessions.createSession(TENANT, "actor", "create", "qwen-code", null,
                "Untouched", null, List.of()).sessionId();
    }

    // 【補足】正常系の代表ケース。ジャーナル版 3 件（genesis の 2 コミット + rename）を用意し、名前変更 API も呼ぶ。
    // その後 SessionRecoveryService を組み込み、Web Shell ビューの recovery.nextTurnAllowed と query().state が
    // ready になること、Harness の createOrLoad や inspectRecovery を呼ばないこと（再接続しない）、
    // そして実際に最初のターンが ACCEPTED で受け付けられることを確認する。
    @Test
    void aPersistedEmptySessionRenameRemainsSendableAfterHarnessCacheLoss() throws Exception {
        // The synchronous rename settles the title in one local SQL transaction
        // and no longer establishes a Harness boot attachment, so it does not
        // seed the journal through createOrLoad. Seed the pristine initial
        // journal (genesis + rename) directly as the Harness state this recovery
        // case pins; the best-effort title notification is a no-op here and must
        // not append another commit. The guarantee under test is unchanged: an
        // empty Session with a proven initial journal stays sendable after the
        // Harness cache is lost, without re-attaching.
        // 同期的な名前変更はローカルの SQL トランザクション1回でタイトルを確定し、Harness
        // の起動インスタンスに接続しなくなった。このため createOrLoad を通じたジャーナルの初期化は行わ
        // ない。この復旧テストでは、初期記録と名前変更だけを持つジャーナルを Harness の状態として直接
        // 用意する。可能な範囲でのタイトル通知はここでは何もせず、コミットを追加してはならない。
        // 保証は同じで、初期ジャーナルを証明できる空のセッションは、Harness のキャッシュを失っても再接続
        // せず送信できる。
        genesis();
        rename();
        sessions.renameSession(TENANT, "actor", "rename", sessionId, "Renamed");
        assertThat(store.requireSession(TENANT, sessionId).title()).isEqualTo("Renamed");
        assertThat(store.findLatestTurns(TENANT, List.of(sessionId))).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(3);
        clearInvocations(harness, coordinator);

        var recovery = recovery(journals);
        var services = new StaticListableBeanFactory(Map.of("recovery", recovery));
        sessions.setRecoveryServices(services.getBeanProvider(SessionRecoveryService.class));
        assertThat(sessions.getWebShellSession(TENANT, "actor", sessionId).recovery().nextTurnAllowed()).isTrue();
        assertThat(recovery.query(TENANT, "actor", sessionId).state()).isEqualTo("ready");
        verify(harness, never()).createOrLoad(anyString(), anyString(), eq(true), eq(true));
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
        var admitted = sessions.submitTurn(TENANT, "actor", "first-turn", sessionId,
                List.of(new InputBlock("input_text", "First message")));
        assertThat(admitted.turnId()).isNotNull();
        assertThat(store.findTurn(TENANT, sessionId, admitted.turnId()).orElseThrow().status()).isEqualTo("ACCEPTED");
    }

    // 【補足】ジャーナルが一切ない（ma_session_head が 0 件）状態で、Harness へ送る前にキャンセルしたターンがあっても、
    // 実際には何も実行されていないので次の入力は許可される。
    @Test
    void cancellingBeforeAnyNativeSubmissionStillAllowsTheFirstRealInput() {
        cancelBeforeSubmission("first-cancelled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isZero();
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        assertThat(sessions.submitTurn(TENANT, "actor", "first-real-input", sessionId,
                List.of(new InputBlock("input_text", "First real input"))).turnId()).isNotNull();
    }

    // 【補足】初期ジャーナルが証明できる状態で、未送信のままキャンセルしたターンがあっても許可される。
    @Test
    void cancelledUnsubmittedWorkCanUseAProvenInitialJournal() throws Exception {
        genesis();
        rename();
        cancelBeforeSubmission("unsubmitted");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
    }

    // 【補足】以前のターンが「送信を試みた（is_submission_attempted=TRUE）」まま失敗している場合、
    // その後に未送信キャンセルのターンが新しく作られても（gmt_create を進めて最新にする）、許可しない。
    // 「最新ターンだけを見て判断する」実装だと、以前に実行された可能性を見落としてしまうため。
    // ジャーナルなし / 手付かずのジャーナルありの両方で確認する。
    @ParameterizedTest
    @ValueSource(strings = {"missing-journal", "pristine-journal"})
    void aLaterUnsubmittedCancellationCannotHideAnEarlierPossibleSubmission(String nativeHistory) throws Exception {
        String earlier = cancelBeforeSubmission("earlier");
        jdbc.update("UPDATE ma_turn SET status = 'FAILED', is_submission_attempted = TRUE, harness_event_epoch = 'earlier-epoch'"
                + " WHERE turn_id = ?", earlier);
        if ("pristine-journal".equals(nativeHistory)) {
            genesis();
            rename();
        }
        String latest = cancelBeforeSubmission("latest");
        jdbc.update("UPDATE ma_turn SET gmt_create = gmt_create + 10 WHERE turn_id = ?", latest);
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // 【補足】ジャーナルの記録を削除して初期状態と食い違わせると、未送信キャンセルがあっても許可しない。
    @Test
    void cancellingUnsubmittedWorkCannotIgnoreAChangedInitialJournal() throws Exception {
        genesis();
        cancelBeforeSubmission("unsubmitted");
        jdbc.update("DELETE FROM ma_session_journal_tx");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // 【補足】Harness（"bound-boot"）に結び付けて送信を試みた後、試行を取り消して（withdraw）キャンセルしたケース。
    //   1. head が残っている間は初期ジャーナルとして証明でき、許可される
    //   2. ジャーナルの head（MANAGED_SESSION）を削除して「結び付いた Harness のジャーナルが失われた」状態にすると、
    //      Harness が ready と答える mock を用意していても、Harness に問い合わせずに operator_required（運用者対応が必要）にする
    // 一度 Harness に結び付いた Session は、取り消し記録だけでは「何も実行していない」と証明できないため。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void withdrawingAnAttemptAndCancellingCannotHideALostBoundJournal(boolean newerCancellation) throws Exception {
        genesis();
        rename();
        var admitted = sessions.submitTurn(TENANT, "actor", "possibly-submitted", sessionId,
                List.of(new InputBlock("input_text", "Possibly submitted")));
        String turnId = admitted.turnId();
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "owner", Duration.ofMinutes(1))).isPresent();
        assertThat(store.bindHarness(TENANT, sessionId, turnId, "owner", "bound-boot")).isTrue();
        store.markSubmissionAttempted(TENANT, sessionId, turnId, "owner");
        sessions.cancelTurn(TENANT, "actor", "cancel-attempt", sessionId, turnId);
        assertThat(store.withdrawSubmissionAttempted(TENANT, sessionId, turnId, "owner")).isTrue();
        store.cancelBeforeAdmission(TENANT, sessionId, turnId, "owner");
        var cancelled = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
        assertThat(cancelled.status()).isEqualTo("CANCELLED");
        assertThat(cancelled.submissionAttempted()).isFalse();
        assertThat(cancelled.harnessEventEpoch()).isNull();
        if (newerCancellation) {
            turnId = cancelBeforeSubmission("newer");
            jdbc.update("UPDATE ma_turn SET gmt_create = gmt_create + 10 WHERE turn_id = ?", turnId);
        }
        assertThat(store.requireSession(TENANT, sessionId).harnessBootId()).isEqualTo("bound-boot");
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isTrue();
        jdbc.update("DELETE FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'");
        clearInvocations(harness, coordinator);
        String promptId = store.findTurn(TENANT, sessionId, turnId).orElseThrow().promptId();
        when(harness.inspectRecovery(TENANT, sessionId, promptId))
                .thenReturn(new HarnessConnector.RecoveryStatus("ready", null, promptId, true, true, true));
        var recovery = recovery(journals).query(TENANT, "actor", sessionId);
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    @ParameterizedTest
    @ValueSource(strings = {"input.accepted", "model.attempt", "tool.intent", "tool.receipt", "hosted.cleanup",
            "checkpoint.committed", "context.compacted", "unknown.future.event", "extension", "turn-activation"})
    // 【補足】rename の記録を、実行の痕跡（入力受付・モデル呼び出し・ツール実行・チェックポイント・圧縮など）や
    // 未知のイベント種別、拡張ドメインのコミット、ターンのアクティベーションに書き換える（ダイジェストも整合させる）。
    // どれも「何かが実行された可能性」を示すので、初期状態とは認めない。未知の種別も安全側（不許可）に倒す。
    void anApparentlyInitialHeadWithExecutionOrUnknownFactsDoesNotAdmitInput(String kind) throws Exception {
        genesis();
        rename();
        JsonNode payload = json.createObjectNode();
        if ("extension".equals(kind)) {
            payload = json.createObjectNode().put("domain", "hook_execution");
            kind = "domain.committed";
        } else if ("turn-activation".equals(kind)) {
            payload = json.createObjectNode().set("subject", json.createObjectNode().put("type", "turn"));
            kind = "activation.changed";
        }
        // Corrupt the stored bytes and their byte digest together: the narrow
        // initial proof must still inspect their meaning instead of trusting READY.
        // 保存バイト列とそのダイジェストの両方を破損させる。初期状態の限定的な証明でも、READY を信用する
        // だけでなく、内容の意味を確認しなければならない。
        replaceRenameRecord(kind, payload);
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"digest", "gap", "compaction", "checkpoint", "sequence", "activation", "foreign", "empty", "blocked",
            "genesis-transaction", "genesis-command", "genesis-content", "metadata-epoch", "trailing-newline"})
    // 【補足】初期ジャーナルの証拠を 1 か所ずつ壊し、どれも「不明（許可しない・再確認も提示しない）」になることを確認する。
    // 例: ダイジェスト不一致、版の欠番（gap）、圧縮済み、チェックポイントあり、連番のずれ、アクティベーション世代の変化、
    // 別 Workspace の記録、記録が空、BLOCKED 状態、genesis のトランザクション ID・コマンド ID・内容ダイジェストの改変、
    // メタデータのエポック不一致、末尾改行の欠落（バイト列が正規形でない）。
    // switch の "->" は Java 14 以降の switch 式（アロー構文）。
    void damagedOrIncompleteInitialEvidenceRemainsUnknown(String kind) throws Exception {
        genesis();
        switch (kind) {
            case "digest" -> jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ?", "0".repeat(64));
            case "gap" -> jdbc.update("UPDATE ma_session_head SET journal_revision = journal_revision + 1");
            case "compaction" -> jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1");
            case "checkpoint" -> jdbc.update("UPDATE ma_session_head SET latest_checkpoint_resource_id = 'checkpoint'");
            case "sequence" -> jdbc.update("UPDATE ma_session_head SET committed_sequence = committed_sequence + 1");
            case "activation" -> jdbc.update("UPDATE ma_session_head SET activation_epoch = activation_epoch + 1");
            case "foreign" -> jdbc.update("UPDATE ma_session_journal_tx SET workspace_id = 'foreign'");
            case "empty" -> jdbc.update("DELETE FROM ma_session_journal_tx");
            case "blocked" -> jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED_EXECUTION'");
            case "genesis-transaction" -> jdbc.update("UPDATE ma_session_journal_tx SET transaction_id = 'genesis' WHERE journal_revision = 1");
            case "genesis-command" -> jdbc.update("UPDATE ma_session_journal_tx SET command_id = 'genesis' WHERE journal_revision = 1");
            case "genesis-content" -> jdbc.update("UPDATE ma_session_journal_tx SET content_digest = ? WHERE journal_revision = 1", "0".repeat(64));
            case "metadata-epoch" -> {
                rename();
                jdbc.update("UPDATE ma_session_journal_tx SET activation_epoch = activation_epoch + 1 WHERE journal_revision = 3");
                jdbc.update("UPDATE ma_session_head SET activation_epoch = activation_epoch + 1");
            }
            case "trailing-newline" -> {
                rename();
                byte[] bytes = jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 3", byte[].class);
                byte[] truncated = Arrays.copyOf(bytes, bytes.length - 1);
                jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ? WHERE journal_revision = 3",
                        truncated, truncated.length, DigestUtils.sha256Hex(truncated));
            }
            default -> throw new AssertionError(kind);
        }
        var result = recovery(journals).query(TENANT, "actor", sessionId);
        assertThat(result.nextTurnAllowed()).isFalse();
        assertThat(result.actions().recheck()).isFalse();
    }

    // 【補足】初期ジャーナルが参照するリソース（定義 definition・ルート root・メタデータ・インストール情報）が
    // 壊れている（root/metadata の中身を "broken" に）か、削除されている（definition/install）と証明できない。
    @ParameterizedTest
    @ValueSource(strings = {"definition", "root", "metadata", "install"})
    void missingOrCorruptInitialResourcesCannotProveReadiness(String id) throws Exception {
        genesis();
        rename();
        String resourceId = jdbc.queryForObject("SELECT resource_id FROM ma_resource WHERE kind = ?", String.class,
                switch (id) {
                    case "metadata" -> "managed-session_metadata";
                    case "install" -> "managed-activation-install";
                    default -> "managed-" + id;
                });
        if ("root".equals(id) || "metadata".equals(id)) {
            jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = ?",
                    "broken".getBytes(StandardCharsets.UTF_8), resourceId);
        } else {
            jdbc.update("DELETE FROM ma_resource_ref WHERE resource_id = ?", resourceId);
            jdbc.update("DELETE FROM ma_resource WHERE resource_id = ?", resourceId);
        }
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // 【補足】ダイジェストは正しく計算し直してあるが、定義リソースの中身が JSON ではない（"not-json"）genesis を、
    // 正規のコミット API 経由で保存する。保存自体は成功するが、hasPristineInitialJournal() は false、許可もされない。
    // 「ダイジェストが合っている＝内容が正しい」とは見なさず、中身まで解釈して検証していることを確認する。
    @Test
    void aDigestCorrectMalformedDefinitionCommittedThroughTheStoreCannotProveReadiness() throws Exception {
        prepareGenesis();
        ObjectNode genesis = (ObjectNode) nativeFixture.path("commits").get(0);
        String[] lines = new String(Base64.getDecoder().decode(genesis.path("recordBytesBase64").asText()),
                StandardCharsets.UTF_8).split("\n");
        ObjectNode header = (ObjectNode) json.readTree(lines[1]);
        ObjectNode ref = (ObjectNode) header.path("managedSession").path("definitionRef");
        byte[] definition = "not-json".getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(definition);
        ref.put("byteLength", definition.length).put("digest", digest);
        for (JsonNode resource : genesis.path("resources")) {
            if (resource.path("resourceId").equals(ref.path("resourceId"))) {
                ((ObjectNode) resource).put("byteLength", definition.length).put("digest", digest)
                        .put("bytesBase64", Base64.getEncoder().encodeToString(definition));
            }
        }
        byte[] rewritten = (lines[0] + "\n" + header + "\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(rewritten);
        genesis.put("recordBytesBase64", Base64.getEncoder().encodeToString(rewritten))
                .put("recordDigest", recordDigest).put("contentDigest", recordDigest);
        commit(genesis);
        commit(nativeFixture.path("commits").get(1));

        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE resource_id = ?",
                byte[].class, ref.path("resourceId").asText())).containsExactly(definition);
        assertThat(journals.hasPristineInitialJournal(TENANT, sessionId, WORKSPACE)).isFalse();
        assertThat(recovery(journals).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // 【補足】読み取り中に head の版が進む（他の書き手がコミットした）状況を、JdbcTemplate のサブクラスで再現する:
    // ジャーナル記録を読んだ直後に journal_revision を +1 する。読み取りの前後で版が一致しなければ証明失敗にすること、
    // また行ロック（SELECT ... FOR UPDATE）を使わずに検証していることも確認する。
    @Test
    void aHeadThatAdvancesDuringTheReadCannotProveInitialReadiness() throws Exception {
        genesis();
        JdbcTemplate moving = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                assertThat(sql).doesNotContainIgnoringCase("FOR UPDATE");
                var result = super.query(sql, mapper, arguments);
                if (sql.contains("FROM ma_session_journal_tx")) {
                    jdbc.update("UPDATE ma_session_head SET journal_revision = journal_revision + 1");
                }
                return result;
            }
        };
        assertThat(recovery(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(moving)).query(TENANT, "actor", sessionId).nextTurnAllowed()).isFalse();
    }

    // 【補足】テスト対象の SessionRecoveryService を組み立てる。nativeStore を差し替えて読み取り挙動を変えられる。
    private SessionRecoveryService recovery(JdbcManagedSessionStore nativeStore) {
        return new SessionRecoveryService(sessions, store, coordinator, harness, new com.alibaba.qwen.code.managedagent.persistence.JdbcSessionRecoveryRepository(jdbc), nativeStore);
    }

    // 【補足】ターンを送信し、claim した後、Harness に送る前（受付前）にキャンセルする。CANCELLED かつ
    // 「送信を試みていない」状態のターン ID を返す。
    private String cancelBeforeSubmission(String key) {
        var admitted = sessions.submitTurn(TENANT, "actor", key, sessionId,
                List.of(new InputBlock("input_text", "Cancelled before submission")));
        assertThat(store.claimTurn(TENANT, sessionId, admitted.turnId(), "owner", Duration.ofMinutes(1))).isPresent();
        sessions.cancelTurn(TENANT, "actor", key + "-cancel", sessionId, admitted.turnId());
        store.cancelBeforeAdmission(TENANT, sessionId, admitted.turnId(), "owner");
        var cancelled = store.findTurn(TENANT, sessionId, admitted.turnId()).orElseThrow();
        assertThat(cancelled.status()).isEqualTo("CANCELLED");
        assertThat(cancelled.submissionAttempted()).isFalse();
        return admitted.turnId();
    }

    // 【補足】初期ジャーナルを生成し、genesis の 2 コミット（ジャーナル版 1, 2）を保存する。
    private void genesis() throws Exception {
        prepareGenesis();
        commit(nativeFixture.path("commits").get(0));
        commit(nativeFixture.path("commits").get(1));
    }

    // 【補足】Node.js で recovery-initial-journal.mjs を実行し、Core（TypeScript 側）が実際に作るのと同じ初期ジャーナルの
    // コミット一式を JSON ファイルに出力させて読み込む。30 秒で終わらなければ失敗とし、終了しない子プロセスは強制終了する。
    // その後ジャーナルの書き手権（writer）を取得して世代番号を得る。
    private void prepareGenesis() throws Exception {
        Path root = VerificationFixtures.repositoryRoot();
        Path output = directory.resolve("initial-journal.json");
        var process = new ProcessBuilder("node", root.resolve(
                "packages/managed-agent-server/verification/src/test/resources/recovery-initial-journal.mjs").toString(), sessionId)
                .directory(root.toFile()).redirectErrorStream(true).redirectOutput(output.toFile()).start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).as("Core initial journal generator completed").isTrue();
            assertThat(process.exitValue()).as(Files.readString(output)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
        nativeFixture = json.readTree(output.toFile());
        assertThat(nativeFixture.path("coldOpened").asBoolean()).isTrue();
        generation = journals.acquireWriter(TENANT, sessionId, TOKEN,
                new AcquireWriterRequest(WORKSPACE, "writer", 60_000L)).writerGeneration();
    }

    // 【補足】生成済みコミット JSON 1 件を CommitTransactionRequest に詰め替えて、ジャーナル保存 API でコミットする。
    // recordCount はイベント数 + マーカー 1 行（イベント 0 件なら 2）。コミット後に revision と sequence を進める。
    private void commit(JsonNode nativeCommit) {
        var resources = new ArrayList<CommitResource>();
        nativeCommit.path("resources").forEach(resource -> resources.add(json.convertValue(resource, CommitResource.class)));
        int recordCount = nativeCommit.path("eventCount").asInt() == 0 ? 2 : nativeCommit.path("eventCount").asInt() + 1;
        journals.commit(TENANT, sessionId, TOKEN, new CommitTransactionRequest(WORKSPACE, "writer", generation,
                revision, sequence, nativeCommit.path("transactionId").asText(), nativeCommit.path("operation").asText(),
                nativeCommit.path("commandId").asText(), nativeCommit.path("contentDigest").asText(),
                nativeCommit.path("firstSequence").asLong(), nativeCommit.path("lastSequence").asLong(),
                nativeCommit.path("eventCount").asInt(), nativeCommit.path("eventsDigest").asText(null),
                nativeCommit.path("previousCommitDigest").asText(null), nativeCommit.path("commitDigest").asText(null),
                nativeCommit.path("activationEpoch").asLong(), null, recordCount,
                nativeCommit.path("recordBytesBase64").asText(), nativeCommit.path("recordDigest").asText(), resources));
        revision++;
        sequence = nativeCommit.path("lastSequence").asLong();
    }

    // 【補足】3 件目の生成済みコミット（名前変更、ジャーナル版 3）を保存する。
    private void rename() {
        commit(nativeFixture.path("commits").get(2));
    }

    // 【補足】ジャーナル版 3（rename）の記録行を、指定種別・ペイロードのイベントに書き換える。
    // イベント行とコミットマーカー行の 2 行構成で、eventsDigest・commitDigest・record_digest と head の
    // last_commit_digest まで再計算して整合させる（ダイジェスト検査だけでは見抜けない改変を作るため）。
    private void replaceRenameRecord(String kind, JsonNode payload) throws Exception {
        byte[] bytes = jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 3", byte[].class);
        String[] lines = new String(bytes, StandardCharsets.UTF_8).split("\n");
        ObjectNode record = (ObjectNode) json.readTree(lines[0]);
        record.withObject("/managedSession").put("kind", kind).set("payload", payload);
        ObjectNode marker = (ObjectNode) json.readTree(lines[1]);
        String eventsDigest = digests.digest(json.convertValue(List.of(record.path("managedSession")), Object.class)).substring(7);
        marker.withObject("/managedSession").put("eventsDigest", eventsDigest);
        String commitDigest = digests.digest(json.convertValue(marker.path("managedSession"), Object.class)).substring(7);
        String rewritten = record + "\n" + marker + "\n";
        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?,"
                        + " events_digest = ?, commit_digest = ? WHERE journal_revision = 3",
                rewritten.getBytes(StandardCharsets.UTF_8), rewritten.getBytes(StandardCharsets.UTF_8).length,
                DigestUtils.sha256Hex(rewritten), eventsDigest, commitDigest);
        jdbc.update("UPDATE ma_session_head SET last_commit_digest = ?", commitDigest);
    }
}
