package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestReceipt;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessEventIngest の検証。Hosted Harness（エージェントを実際に動かす実行環境）は、
// ターンのディスパッチリース（dispatch lease = そのターンを処理する権利。期限付き）を受け取った後、
// エージェントが出したイベントのエンベロープ（envelope = v/id/type/promptId/data を持つ 1 件分の JSON）を
// 制御プレーンへまとめて push してくる。HarnessEventIngest はそれを
//   - カーソル（どこまで受け取ったかのイベント ID）で順序・重複を管理し
//   - 公開イベント（ma_public_event テーブル）に変換して記録し
//   - リクエストのたびにリースを延長し、終端イベントでターンを確定させる
// ここでは H2 インメモリ DB 上の実物の ManagedAgentStore を使い、時刻を AtomicLong で自由に進められる
// Clock を差し込んで、リース期限切れなどの時間依存の振る舞いを決定的に検証する。
// 【補足】dataSource() は protected で、HarnessEventIngestMySqlIT がこのクラスを継承して上書きし、
// 同じテスト群を実際の MySQL に対して流す（DB 方言の違いによる不具合を拾うため）。
class HarnessEventIngestTest {
    private static final String TENANT = "ingest-tenant";
    private static final String WRITER = "11111111-1111-4111-8111-111111111111";
    // 【補足】WRITER は Harness の書き手 ID（UUID）。ターンの dispatch_owner 列には「Harness 用接頭辞 + WRITER」が入り、
    // その値で「このターンを今 Harness が保持している」ことを表す。EPOCH はイベント列の世代を区別する識別子。
    private static final String OWNER = HarnessEventIngest.OWNER_PREFIX + WRITER;
    private static final String EPOCH = "epoch_1";
    private final AtomicLong now = new AtomicLong(1_000_000);
    // 【補足】now はテスト用の現在時刻（ミリ秒）、committed は Session Store 側でコミット済みとみなすジャーナル位置
    // （認証 mock の戻り値に使う。終了マーカーの可否判定に影響する）。
    private final AtomicLong committed = new AtomicLong();
    private ManagedAgentStore store;
    private JdbcTemplate jdbc;
    private HarnessEventIngest ingest;
    private String sessionId;
    private TurnRecord turn;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:event-ingest-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    // 【補足】共通準備の流れ:
    //   1. スキーマを初期化し、now を返す固定 Clock を作る
    //   2. Session とターンを登録し、"dispatcher" がターンを claim（処理権取得）する
    //   3. recordAdmissionHandOff() で Harness（OWNER）へ処理を引き渡し、60 秒のリースを付ける → ターンは RUNNING
    //   4. ManagedSessionStore の認証は mock にして常に成功（committed の値を返す）させる
    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        Clock clock = new Clock() {
            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(now.get());
            }
        };
        ManagedAgentProperties properties = new ManagedAgentProperties();
        store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), clock,
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties,
                new SdkHarnessRules());
        sessionId = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create", "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit", "digest", sessionId,
                List.of(Map.of("type", "text", "text", "hello")), "sha256:" + "c".repeat(64), "actor")
                .turnId();
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "dispatcher", Duration.ofMinutes(1)))
                .isPresent();
        assertThat(store.recordAdmissionHandOff(TENANT, sessionId, turnId, "dispatcher", EPOCH, 0,
                OWNER, Duration.ofSeconds(60))).isTrue();
        turn = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
        assertThat(turn.status()).isEqualTo("RUNNING");
        assertThat(turn.dispatchOwner()).isEqualTo(OWNER);
        assertThat(turn.dispatchLeaseUntil()).isEqualTo(now.get() + 60_000);
        ManagedSessionStore sessions = mock(ManagedSessionStore.class);
        when(sessions.authenticateEventIngest(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean())).thenAnswer(ignored -> committed.get());
        ingest = new HarnessEventIngest(store, sessions, new HarnessEventProjector(), clock, properties);
    }

    // 【補足】正常系: 2 回のリクエストに分けてイベントを送り、終端イベント（turn_complete）でターンが COMPLETED になる。
    //   - 1 回目: id 1〜3 を送る。id 2 は別の promptId（他ターンのイベント）なので記録されないがカーソルは 3 まで進む。
    //     リース更新の推奨間隔は 60 秒リースの 1/3 の 20 秒。
    //   - 2 回目: id 4 の turn_complete → terminal=true、dispatch_owner は解除、最後のイベント ID は 4。
    //   - 記録されたテキスト差分は "Hel","lo" の順で、source_key は「書き手:エポック:」で始まる（重複排除の鍵）。
    @Test
    void recordsTheTurnAcrossRequestsAndSettlesItOnTheTerminalEvent() {
        IngestReceipt first = ingest(0, 3, null, text(1, "Hel"), foreign(2), text(3, "lo"));
        assertThat(first.cursor()).isEqualTo(3);
        assertThat(first.leaseRenewAfterMillis()).isEqualTo(20_000);
        assertThat(first.terminal()).isFalse();

        assertThat(ingest(3, 4, null, complete(4)).terminal()).isTrue();

        TurnRecord settled = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(settled.status()).isEqualTo("COMPLETED");
        assertThat(settled.dispatchOwner()).isNull();
        assertThat(settled.harnessLastEventId()).isEqualTo(4);
        assertThat(deltaTexts()).containsExactly("Hel", "lo");
        assertThat(sourceKeys()).allMatch(key -> key.startsWith(WRITER + ":" + EPOCH + ":"));
    }

    // 【補足】ネットワーク再送で同じバッチ（after=0, through=2）が再び届いても、確認応答（cursor=2）は返しつつ二重記録しない。
    @Test
    void acknowledgesAResentBatchWithoutRecordingItAgain() {
        ingest(0, 2, null, text(1, "a"), text(2, "b"));
        IngestReceipt resent = ingest(0, 2, null, text(1, "a"), text(2, "b"));

        assertThat(resent.cursor()).isEqualTo(2);
        assertThat(deltaTexts()).containsExactly("a", "b");
    }

    // 【補足】カーソル 1 の状態で after=2 のバッチ（id 2 が欠落）を送ると、カーソル不一致エラーにし、
    // 現在のカーソル値（1）を details で返す。Harness はこれを見て正しい位置から再送できる。
    @Test
    void refusesABatchThatSkipsAheadOfTheCursorAndReportsIt() {
        ingest(0, 1, null, text(1, "a"));

        assertThatThrownBy(() -> ingest(2, 3, null, text(3, "c")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_CURSOR_MISMATCH);
                    assertThat(error.getDetails()).containsEntry("cursor", 1L);
                });
        assertThat(deltaTexts()).containsExactly("a");
    }

    // 【補足】記録対象外（他ターン）のイベントだけでもカーソルは進む。イベントなしのバッチ（after=through=2）は
    // ハートビート（生存通知）として扱い、リース期限を「今 + 60 秒」に延長する。
    @Test
    void movesTheCursorPastFilteredEnvelopesAndRenewsOnAHeartbeat() {
        ingest(0, 2, null, foreign(1), foreign(2));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow()
                .harnessLastEventId()).isEqualTo(2);

        now.addAndGet(50_000);
        ingest(2, 2, null);
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow()
                .dispatchLeaseUntil()).isEqualTo(now.get() + 60_000);
    }

    // 【補足】dispatch_owner が Harness 以外（"dispatcher"）の場合と、Harness だがリースが切れている（61 秒経過）場合の
    // どちらも ERROR_INGEST_NOT_OWNER で拒否し、何も記録しない。処理権のない書き手による書き込みを防ぐフェンシング。
    @Test
    void refusesATurnTheHarnessDoesNotHold() {
        jdbc.update("UPDATE ma_turn SET dispatch_owner = 'dispatcher' WHERE turn_id = ?",
                turn.turnId());
        refused(() -> ingest(0, 1, null, text(1, "a")),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);

        jdbc.update("UPDATE ma_turn SET dispatch_owner = ? WHERE turn_id = ?", OWNER, turn.turnId());
        now.addAndGet(61_000);
        refused(() -> ingest(0, 1, null, text(1, "a")),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
        assertThat(deltaTexts()).isEmpty();
    }

    // 【補足】Harness がリースを保持している間は、ディスパッチ待ち一覧に出ず、他者も claim できない。
    // リースが切れると一覧に戻って他者が claim でき、その後は元の Harness からの ingest が拒否される。
    @Test
    void leavesAHeldTurnToTheHarnessUntilItsLeaseLapses() {
        assertThat(store.findDispatchable(now.get(), 10)).isEmpty();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "other", Duration.ofMinutes(1))).isEmpty();

        now.addAndGet(61_000);
        assertThat(store.findDispatchable(now.get(), 10)).hasSize(1);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "other", Duration.ofMinutes(1))).isPresent();
        refused(() -> ingest(0, 1, null, text(1, "a")), ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
    }

    // 【補足】ターンが CANCELLING（キャンセル中）になったら、リース期限前でも即座にディスパッチ待ちに戻り、
    // "canceller" が claim して取り戻せる。取り戻した時点で受信済みイベント ID（1）は引き継がれ、
    // 以降の Harness からの ingest は拒否される。キャンセルを Harness のリース切れまで待たせないため。
    @Test
    void takesACancelledTurnBackFromTheHarnessAtOnce() {
        ingest(0, 1, null, text(1, "a"));
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING', retry_after = ? WHERE turn_id = ?",
                now.get() + 60_000, turn.turnId());

        assertThat(store.findDispatchable(now.get(), 10)).hasSize(1);
        TurnRecord claimed = store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller",
                Duration.ofMinutes(1)).orElseThrow();
        assertThat(claimed.dispatchOwner()).isEqualTo("canceller");
        assertThat(claimed.harnessLastEventId()).isEqualTo(1);
        assertThat(store.findDispatchable(now.get(), 10)).isEmpty();
        refused(() -> ingest(1, 2, null, text(2, "b")), ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
        assertThat(deltaTexts()).containsExactly("a");
    }

    // 【補足】Session が「プル保持（pull-held）」= Harness 側が作業をプル（取りに来る）方式で保持している場合の
    // キャンセル処理。この場合はターンを取り戻さず、保持者のもとに残してキャンセルを届ける:
    //   1. ディスパッチ待ちに出ず、claim もできない。代わりに findPullHeldCancels() に出る
    //   2. paceHeldCancel() でキャンセル通知の送信間隔（5 秒）を制御する。同じ間隔内の 2 回目は false
    //   3. その間も保持者からの ingest は受け付ける
    //   4. 5 秒経つと再び通知対象に出る
    //   5. 配置（placement）が RELEASED になればプル保持ではなくなるので、通常の取り戻し経路に戻る
    @Test
    void leavesACancelledTurnWithItsPullHolderAndPacesItsCancelDelivery() {
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'harness-b', harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE', is_harness_pull_held = 1"
                + " WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());

        assertThat(store.findDispatchable(now.get(), 10)).isEmpty();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller", Duration.ofMinutes(1))).isEmpty();
        assertThat(store.findPullHeldCancels(now.get(), 10)).extracting(target -> target.turnId())
                .containsExactly(turn.turnId());
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isTrue();
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isFalse();
        assertThat(store.findPullHeldCancels(now.get(), 10)).isEmpty();
        // The cancel's terminal still arrives through the holder's pusher.
        // キャンセルの終端イベントは引き続き保持者のプッシュ処理を通じて届く。
        assertThat(ingest(0, 1, null, text(1, "a")).cursor()).isEqualTo(1);

        now.addAndGet(5_000);
        assertThat(store.findPullHeldCancels(now.get(), 10)).hasSize(1);
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isTrue();

        // A released placement is no longer pull-held, so the take-back lane applies again.
        // 解放した配置はプル側が保持していないため、再び取り戻す経路を適用できる。
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE session_id = ?", sessionId);
        assertThat(store.findPullHeldCancels(now.get() + 5_000, 10)).isEmpty();
        assertThat(store.findDispatchable(now.get(), 10)).hasSize(1);
    }

    // 【補足】プル保持者のリースが切れていたら、キャンセル通知の対象にはせず、通常のディスパッチ経路で取り戻す。
    @Test
    void sweepsNoCancelOfAPullHolderWhoseLeaseLapsedAndRecoversItThroughDispatch() {
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'harness-b', harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE', is_harness_pull_held = 1"
                + " WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());

        now.addAndGet(61_000);
        assertThat(store.findPullHeldCancels(now.get(), 10)).isEmpty();
        assertThat(store.findDispatchable(now.get(), 10)).hasSize(1);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller", Duration.ofMinutes(1)))
                .isPresent();
    }

    // 【補足】recordStreamHandOff()（ストリーム側のディスパッチャーから Harness への引き渡し）が許される条件を検証する:
    //   - 現在リースを持つディスパッチャー（"dispatcher-2"）からであること（"other" は不可）
    //   - 記録済みのエポック（EPOCH）と一致すること（"epoch_0" は不可）
    //   - CANCELLING 状態でも条件を満たせば引き渡せる → 所有者が OWNER、リースは 60 秒延長
    //   - リースが切れた後（dispatcher-3 が claim し、さらに期限切れ）の引き渡しは不可
    @Test
    void handsAStreamSiteTurnToItsHolderOnlyFromTheLiveLeaseAtTheRecordedEpoch() {
        now.addAndGet(61_000);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher-2", Duration.ofMinutes(1)))
                .isPresent();

        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "other", EPOCH, OWNER,
                Duration.ofSeconds(60))).isFalse();
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-2", "epoch_0", OWNER,
                Duration.ofSeconds(60))).isFalse();
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-2", EPOCH, OWNER,
                Duration.ofSeconds(60))).isTrue();
        TurnRecord handed = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(handed.dispatchOwner()).isEqualTo(OWNER);
        assertThat(handed.dispatchLeaseUntil()).isEqualTo(now.get() + 60_000);
        assertThat(ingest(0, 1, null, text(1, "a")).cursor()).isEqualTo(1);

        now.addAndGet(61_000);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher-3", Duration.ofMinutes(1)))
                .isPresent();
        now.addAndGet(61_000);
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-3", EPOCH, OWNER,
                Duration.ofSeconds(60))).isFalse();
    }

    // 【補足】受け付け（admission）前にキャンセルされたターンは Harness へ引き渡さない（recordAdmissionHandOff が false）。
    // エポックは記録されるが、所有者はディスパッチャーのままで、キャンセル処理はディスパッチャーが続ける。
    @Test
    void keepsATurnCancelledBeforeItsAdmissionWithTheDispatcher() {
        String otherSession = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create-other", "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit-other", "digest", otherSession,
                List.of(Map.of("type", "text", "text", "again")), "sha256:" + "d".repeat(64), "actor")
                .turnId();
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turnId);
        assertThat(store.claimTurn(TENANT, otherSession, turnId, "dispatcher", Duration.ofMinutes(1)))
                .isPresent();

        assertThat(store.recordAdmissionHandOff(TENANT, otherSession, turnId, "dispatcher", EPOCH, 0,
                OWNER, Duration.ofSeconds(60))).isFalse();
        TurnRecord admitted = store.findTurn(TENANT, otherSession, turnId).orElseThrow();
        assertThat(admitted.status()).isEqualTo("CANCELLING");
        assertThat(admitted.harnessEventEpoch()).isEqualTo(EPOCH);
        assertThat(admitted.dispatchOwner()).isEqualTo("dispatcher");
    }

    // 【補足】まだ記録されていないエポック（"epoch_2"）のイベントは ERROR_INGEST_NOT_READY で拒否し、Harness に再試行させる。
    // 受け付けの記録より先にイベントが届く競合（レース）に備えたもの。
    @Test
    void asksTheHarnessToRetryBeforeTheAdmissionAtItsEpochIsRecorded() {
        refused(() -> ingest(new IngestEventsRequest("ws", WRITER, 1, "epoch_2", turn.turnId(),
                        turn.promptId(), 0, 1, List.of(text(1, "a")), null)),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_READY);
    }

    // 【補足】終了マーカー INGEST_END_PARKED（ターンを一時停止して手放す合図）は、Session Store 側のジャーナルが
    // まだ未消化（committed=5 > 受信済み 1）のうちは拒否し、所有者も OWNER のまま残す。取りこぼしを防ぐため。
    @Test
    void refusesAnEndMarkerBeforeTheJournalIsDrained() {
        committed.set(5);
        refused(() -> ingest(0, 1, ManagedSessionStoreModels.INGEST_END_PARKED, text(1, "a")),
                ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED);
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().dispatchOwner())
                .isEqualTo(OWNER);
    }

    // 【補足】終了マーカー INGEST_END_RECOVERY_BLOCKED（Harness が復旧できない状態）を受けたら、
    // ターンに hosted_harness_recovery_blocked のエラーコードを付けて所有を解除する。
    @Test
    void marksARecoveryBlockAndReleasesTheTurn() {
        committed.set(1);
        ingest(0, 1, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED, text(1, "a"));

        TurnRecord blocked = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(blocked.errorCode()).isEqualTo("hosted_harness_recovery_blocked");
        assertThat(blocked.dispatchOwner()).isNull();
    }

    // 【補足】バッチの範囲（after より後〜through 以下）から外れた ID や、昇順でない ID 列は 400（不正リクエスト）。
    @Test
    void rejectsEnvelopesOutsideTheBatchRange() {
        assertThatThrownBy(() -> ingest(0, 1, null, text(2, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 2, null, text(2, "a"), text(1, "b")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
    }

    // 【補足】テスト用ヘルパー: 既定の書き手・エポック・ターンで ingest リクエストを組み立てて送る。
    // after/through はバッチが扱うイベント ID の範囲、end は終了マーカー（null なら通常バッチ）。
    // @SafeVarargs は総称型の可変長引数（Map<String,Object>...）に対するコンパイラ警告を抑止する注釈。
    @SafeVarargs
    private IngestReceipt ingest(long after, long through, String end, Map<String, Object>... events) {
        return ingest(new IngestEventsRequest("ws", WRITER, 1, EPOCH, turn.turnId(), turn.promptId(),
                after, through, List.of(events), end));
    }

    private IngestReceipt ingest(IngestEventsRequest request) {
        return ingest.ingest(TENANT, sessionId, "t".repeat(32), request);
    }

    // 【補足】このターンの promptId を持つテキスト出力チャンク（agent_message_chunk）のエンベロープを作る。
    private Map<String, Object> text(long id, String text) {
        return envelope(id, "session_update", turn.promptId(), Map.of("update", Map.of(
                "sessionUpdate", "agent_message_chunk",
                "content", Map.of("type", "text", "text", text))));
    }

    // 【補足】ランダムな promptId を持つ＝このターンに属さないイベント。記録されずに読み飛ばされることを確認するために使う。
    private Map<String, Object> foreign(long id) {
        return envelope(id, "session_update", UUID.randomUUID().toString(), Map.of("update", Map.of(
                "sessionUpdate", "agent_message_chunk",
                "content", Map.of("type", "text", "text", "other"))));
    }

    // 【補足】ターン終了（turn_complete）の終端イベント。
    private Map<String, Object> complete(long id) {
        return envelope(id, "turn_complete", turn.promptId(), Map.of("stopReason", "end_turn"));
    }

    private static Map<String, Object> envelope(long id, String type, String promptId, Object data) {
        return Map.of("v", 1, "id", id, "type", type, "promptId", promptId, "data", data);
    }

    // 【補足】DB に記録された公開イベントのうち、テキスト差分（item.output_text.delta）の text を記録順に取り出す。
    private List<String> deltaTexts() {
        List<String> texts = new ArrayList<>();
        for (String json : jdbc.queryForList("SELECT data_json FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND turn_id = ? AND event_type = 'item.output_text.delta'"
                + " ORDER BY sequence_id", String.class, TENANT, sessionId, turn.turnId())) {
            try {
                texts.add(new ObjectMapper().readTree(json).path("text").asText());
            } catch (java.io.IOException error) {
                throw new IllegalStateException(error);
            }
        }
        return texts;
    }

    // 【補足】記録された公開イベントの source_key（重複排除用の出所キー）一覧を取り出す。
    private List<String> sourceKeys() {
        return jdbc.queryForList("SELECT source_key FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND turn_id = ? AND source_key IS NOT NULL", String.class,
                TENANT, sessionId, turn.turnId());
    }

    // 【補足】call が指定エラーコードの ManagedAgentException を投げることを確認するヘルパー。
    private static void refused(Runnable call, String code) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
