package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.Map;

public interface HarnessConnector extends AutoCloseable {
    public boolean isAvailable();

    /** Reattaches a SQL-proven unowned Session without trusting the local attachment cache. （SQL で所有者不在が確認された Session に再接続する。ローカルの接続キャッシュだけでは判断しない。） */
    public default void recoverForWake(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("Hosted wake recovery is unavailable");
    }

    public default boolean supportsPublicChildAgents() { return false; }

    public default String closeSession(OperationRecord operation) {
        return closeSession(operation.tenantId(), operation.sessionId());
    }

    public default void runLifecycleChildOperation(OperationRecord operation, Map<String, Object> body) {
        runChildOperation(operation.tenantId(), operation.sessionId(), body);
    }

    public default Map<String, Object> drainInstance(String instanceId, String operationId) {
        throw new UnsupportedOperationException("Harness drain is unavailable");
    }

    public default Map<String, Object> releaseOwnership(String tenantId, String sessionId,
            String operationId, long expectedPlacementEpoch) {
        throw new UnsupportedOperationException("Harness ownership release is unavailable");
    }

    public default boolean supportsApprovalSelection() { return false; }

    public default boolean supportsLiveApprovalSelection() { return false; }

    public default boolean supportsAutoApproval() { return false; }

    public default boolean supportsPermissionRules() { return false; }

    public default boolean supportsAgentDefinitionApprovalSelection() { return false; }

    public default boolean supportsModelSelection() { return false; }

    public default boolean supportsPersonalMemory() { return false; }

    public default boolean supportsModelConfiguration() { return false; }

    public default boolean supportsUserMessageQueue() { return false; }

    public default boolean supportsContextCompression() { return false; }

    public default boolean supportsSideQueries() { return false; }

    /** Whether the Harness can push an admitted Turn's events (event-ingest/1). （Harness が受理済み Turn のイベントをプッシュできるか（event-ingest/1）。） */
    public default boolean supportsEventIngest() { return false; }

    /**
     * Whether a work-pull poller with this instance and boot may claim: a negotiated pool member, or a holder-channel
     * poller recorded with {@link #recordHolderPoller}.
     *
     * 日本語
     * このインスタンスと起動 ID を持つ作業プルのポーラーが処理権を取得できるか。対象はネゴシエーション済みのプールメンバー、
     * または {@link #recordHolderPoller} で登録された所有者チャネルのポーラーである。
     */
    public default boolean acceptsWorkPullClaims(String instanceId, String bootId) { return false; }

    /**
     * Records a holder-channel poller and the capabilities document from its poll, which answers the capability
     * negotiation of its channel client, so a claim can be built for it before it holds any Session.
     * {@code placesNew}: whether this poll advertised first-placement/1 with a free slot.
     *
     * 日本語
     * 所有者チャネルのポーラーと、ポーリングで送られた機能文書を記録する。その文書をチャネルクライアントの
     * 機能ネゴシエーションの応答に使うため、まだ Session がなくても処理権を用意できる。
     * {@code placesNew} は今回のポーリングで空き枠付きの first-placement/1 が通知されたかを示す。
     */
    public default void recordHolderPoller(String instanceId, String bootId, byte[] capabilities, boolean placesNew) {
    }

    /** Whether the same poller may retrieve its existing reservations while it is draining or has no free slot. （ドレイン中または空き枠がない場合も、同じポーラーが自分の既存の予約を取得できるかどうか。） */
    public default boolean acceptsWorkPullReoffers(String instanceId, String bootId) { return false; }

    /** The passive load body a claimer runs for wake recovery, built for the claimed placement without sending it. （起動要求の復旧で処理権の取得者が実行する受動的な読み込みの本文。取得した配置に合わせて構築するが、ここでは送信しない。） */
    public default Map<String, Object> claimLoad(String tenantId, String sessionId, HarnessPlacementStore.Placement placement) {
        throw new UnsupportedOperationException("Work-pull claims are unavailable");
    }

    /** Runs after a push path records claim demand on this Java instance. （プッシュ経路がこの Java インスタンスに処理権の取得需要を記録した後で実行する。） */
    public default void onClaimDemand(Runnable listener) {
    }

    /**
     * The boot of the live work poller that holds the Session, which is reached only through that poller's own
     * poll, or null when none does. A Turn on such a Session never opens a Harness event stream; a lapsed holder
     * is unreachable either way, and its Session waits for a claim.
     *
     * 日本語
     * Session を保持している稼働中の作業ポーラーの起動 ID。接続はその所有者自身のポーリング経由だけで行い、
     * 所有者がなければ null。そのような Session の Turn は Harness イベントストリームを
     * 開かない。所有者が失効すればどちらの経路でも到達できず、Session は処理権の取得を待つ。
     */
    public default String pullHolderBoot(String tenantId, String sessionId) {
        return null;
    }

    /** Asks the Session's Harness to push a Turn whose dispatch lease it already holds, from the given cursor. （ディスパッチ用リースをすでに保持している Turn について、指定カーソルからプッシュするよう Session の Harness に依頼する。） */
    public default void pushEvents(String tenantId, String sessionId, String turnId, String promptId,
            String eventEpoch, long afterSequence) {
        throw new UnsupportedOperationException("Hosted event push is unavailable");
    }

    /** Selects an instance without acquiring or changing Session placement. （Session の配置を取得・変更せずにインスタンスを選択する。） */
    public default SideQueryTarget prepareSideQuery() {
        throw new UnsupportedOperationException("Side queries are unavailable");
    }

    public interface SideQueryTarget extends AutoCloseable {
        public String instanceId();
        public String bootId();
        public Map<String, Object> submit(Map<String, Object> body);
        public Map<String, Object> status(String queryId, Map<String, Object> claim);
        public void cancel(String queryId, Map<String, Object> claim);
        @Override public void close();
    }

    @FunctionalInterface
    public interface ContextCompressionSubmission {
        public Map<String, Object> submit();
    }

    public default ContextCompressionSubmission prepareContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        return () -> runContextCompression(tenantId, sessionId, body);
    }

    public default Map<String, Object> runContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        throw new UnsupportedOperationException("Context compression is unavailable");
    }

    public default Map<String, Object> readContextCompression(String tenantId, String sessionId,
            String operationId) {
        throw new UnsupportedOperationException("Context compression is unavailable");
    }

    public default boolean supportsPlanMode() { return false; }

    public default boolean supportsInputAttachments() { return false; }

    public default boolean supportsSessionSkills() { return false; }

    public default boolean supportsMcpManagement() { return false; }

    public default Map<String, Object> mcpManagement(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default Map<String, Object> manageMcp(String tenantId, String sessionId, Map<String, Object> command) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default Map<String, Object> mcpManagementOperation(String tenantId, String sessionId, String operationId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default boolean supportsClientFiles() { return false; }

    /**
     * Session-aware client-files admission: must answer the same question the
     * register route answers, so the capability is never advertised for a
     * Session whose registration the Harness would refuse (foregroundOnly or
     * no tool profile). Defaults to the parameterless capability.
     *
     * 日本語
     * Session を考慮したクライアントファイルの受理判定。登録ルートと同じ条件で答え、Harness が登録を拒否する
     * Session（foregroundOnly またはツールプロファイルなし）には機能を通知しない。既定では引数なしの機能判定に従う。
     */
    public default boolean supportsClientFiles(StoreModels.SessionRecord session) {
        return supportsClientFiles();
    }

    /** Registers or unregisters the Session's client filesystem relay. （Session のクライアントファイルシステム中継を登録、または登録解除する。） */
    public default Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException("Client files registration is unavailable");
    }

    public default boolean supportsSessionExtensions() { return false; }

    public default boolean supportsPackagePreparation() { return false; }

    public record PreparedPackage(Map<String, Object> descriptor, InputStream archive) implements AutoCloseable {
        @Override public void close() throws IOException { archive.close(); }
    }

    public default PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package preparation is unavailable");
    }

    public default Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package inspection is unavailable");
    }

    public default Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package preview is unavailable");
    }

    public default boolean supportsRuntimeSkillImport() { return false; }

    public default Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> applyExtensions(String tenantId, String sessionId, Map<String, Object> command) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default Map<String, Object> continueExtensionOperation(String tenantId, String sessionId, String operationId, boolean recoverPrevious) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default boolean isWorkspaceFilesAvailable() {
        return false;
    }

    public default boolean supportsLifecycle() { return false; }

    public default boolean supportsLifecycle(String profile) {
        return WorkspaceToolProfiles.FILES.equals(profile) && supportsLifecycle();
    }

    default boolean supportsSavedLifecycle(String profile) {
        return supportsLifecycle(profile);
    }

    public default void prepareLifecycleResources(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted resource lifecycle is unavailable");
    }

    public default void settleLifecycleResources(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted resource lifecycle is unavailable");
    }

    public default boolean supportsFencedTitles() { return false; }

    public default JsonNode settleLifecycle(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted lifecycle is unavailable");
    }

    public default void detachLifecycle(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted lifecycle is unavailable");
    }

    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting);

    public default Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery) {
        return createOrLoad(tenantId, sessionId, loadExisting);
    }

    /**
     * Loads a previously attached Session for a Turn takeover, settling or
     * reporting its parked Runtime executions. A plain cold load must stay
     * inert, so only this path may touch the Broker for a parked Turn.
     *
     * 日本語
     * Turn の引き継ぎのために、以前接続していた Session を読み込み、保留中の Runtime 実行の状態を確定または報告する。
     * 通常のコールド読み込みは作業を進めないため、保留 Turn に関して Broker にアクセスできるのはこの経路だけである。
     */
    public default Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    /**
     * Sends the cancellation takeover load even when this Harness already
     * serves the Session: a plain cancel the daemon refused with
     * {@code hosted_turn_recovery_required} is payable only by that load,
     * while the healthy-attachment shortcut would answer from cache and
     * never tell the daemon (R9-P1-2).
     *
     * 日本語
     * この Harness が Session を提供中でもキャンセル引き継ぎ用の読み込みを送る。通常のキャンセルを
     * デーモンが {@code hosted_turn_recovery_required} で拒否した場合は、
     * この読み込みでだけ処理を完了できる。接続が正常ならキャッシュから返す近道ではデーモンに何も伝わらない（R9-P1-2）。
     */
    public default Attachment recoverManagedCancellation(String tenantId,
            String sessionId) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    /**
     * Discards the takeover snapshot cached for a Session so the next
     * recovery load re-reads the parked Runtime state instead of answering
     * from a report already known to be stale.
     *
     * 日本語
     * Session にキャッシュした引き継ぎスナップショットを破棄する。次の復旧読み込みで、
     * 古いと判明したレポートを返さず、保留中の Runtime の状態を読み直す。
     */
    public default void discardManagedRecovery(String tenantId, String sessionId) {
    }

    public record RecoveryStatus(String state, String reasonCode, String promptId,
            boolean inputSettled, boolean continuationReady, boolean nextTurnAllowed) {}

    /** Inspects an existing attachment without loading or acquiring anything. （何も読み込み・取得せず、既存の接続を調べる。） */
    public default RecoveryStatus inspectRecovery(String tenantId, String sessionId, String promptId) {
        return null;
    }

    /**
     * Reads resident evidence for a Session view without supplying replay identity.
     * Returns null when the connector has no resident evidence. A failed read throws.
     *
     * 日本語
     * 再生用の識別情報を渡さず、Session 表示用の常駐状態の証拠を読む。コネクターに証拠がなければ null。読み取りに失敗した場合は例外を送出する。
     */
    public default RecoveryStatus inspectUnattachedRecovery(StoreModels.SessionRecord session, String promptId) {
        return null;
    }

    /** Returns only cached replay identity, without loading or acquiring anything. （何も読み込み・取得せず、キャッシュ済みの再生用識別情報だけを返す。） */
    public default Attachment cachedRecoveryAttachment(String tenantId, String sessionId) {
        return null;
    }

    /** Returns false when the original terminal cleanup cannot safely be retried. （元の終端処理の後始末を安全に再試行できなければ false を返す。） */
    public default boolean recheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        return false;
    }

    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest);

    /** Submits and asks the Harness to push the Turn's events; see {@link #supportsEventIngest()}. （Turn を送信し、Harness にそのイベントのプッシュを依頼する。{@link #supportsEventIngest()} を参照。） */
    public default Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId) {
        throw new UnsupportedOperationException("Hosted event ingest is unavailable");
    }

    public default Admission continueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        throw new UnsupportedOperationException(
                "Managed Runtime continuation is unavailable");
    }

    public default Admission cancelManagedRuntime(String tenantId, String sessionId,
            String promptId, String checkpointId, String activationId) {
        throw new UnsupportedOperationException(
                "Managed Runtime cancellation is unavailable");
    }

    public SourceStream stream(String tenantId, String sessionId, long lastEventId,
            String eventEpoch);

    /** Reads only an existing original attachment; it must never load or take over execution. （既存の元の接続だけを読む。新たな読み込みや実行の引き継ぎは行わない。） */
    public default SourceStream observeStream(String tenantId, String sessionId, String bootId,
            long lastEventId, String eventEpoch) {
        throw new UnsupportedOperationException("Read-only Harness observation is unavailable");
    }

    public default void resolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        throw new UnsupportedOperationException("Hosted Actions are unavailable");
    }

    public void cancel(String tenantId, String sessionId);

    public default void cancelOriginalTurn(String tenantId, String sessionId, String promptId) {
        throw new UnsupportedOperationException("Targeted cancellation is unavailable");
    }

    /**
     * H6b/H6c: one automation operation onto the Session's journal, from the
     * control plane's automation service and scanner (define_schedule,
     * retire_schedule, fire_run, reconcile_run, cancel_run). The answer
     * carries the committed operation result; a cancel_run may still be
     * awaiting its Turn's physical settlement.
     *
     * 日本語
     * H6b/H6c：コントロールプレーンのオートメーションサービスまたはスキャナーから、Session の
     * ジャーナルにオートメーション操作を 1 件記録する（define_schedule、retire_schedule、
     * fire_run、reconcile_run、cancel_run）。応答はコミット済みの操作結果を返す。
     * cancel_run の場合は、実際の Turn の確定がまだ終わっていないこともある。
     */
    public default Map<String, Object> runAutomationOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Automation operations are unavailable");
    }

    /**
     * H4b: one child operation onto the Session's journal, from the
     * control plane's relay (dispatch/attach/result/accept/cancel/
     * close-scope). The Hosted side settles it before answering.
     *
     * 日本語
     * H4b：コントロールプレーンの中継から、Session のジャーナルに子の操作を 1 件記録する（dispatch、
     * attach、result、accept、cancel、close-scope）。Hosted 側が確定してから応答する。
     */
    public default void runChildOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Child operations are unavailable");
    }

    /**
     * H4d-b: one session message operation onto the Session's journal,
     * from the control plane's message relay (handover, receive, accepted,
     * consumed, cancelled, rejected, unknown, consume), and the child
     * result relay's stop of a stopped run's message turns (stop). The
     * Hosted side settles it before answering. A receive or consume starts
     * work in the Session, so it takes the same Workspace admission as a
     * submit. H4e-b3's command operations ride the same route when the body
     * names a command id, and a settled {@code execute} answers with the
     * reply the relay copies back.
     *
     * 日本語
     * H4d-b：コントロールプレーンのメッセージ中継から Session のジャーナルへメッセージ操作を 1 件記録する（handover、
     * receive、accepted、consumed、cancelled、rejected、unknown、
     * consume）。停止済み実行のメッセージ Turn を子の結果の中継から停止する操作（stop）も扱う。
     * Hosted 側で確定してから応答する。receive と consume は Session 内で新しい作業を始めるので、
     * submit と同じ Workspace の受理条件を適用する。H4e-b3 のコマンド操作は本文にコマンド
     * ID がある場合に同じルートを使う。{@code execute} が確定すると、中継がコピーして返す応答が得られる。
     */
    public default Map<String, Object> runMessageOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Message operations are unavailable");
    }

    /**
     * H5b/H5c: one channel operation onto the Session's journal, from the
     * control plane's channel service (submit_input, claim_delivery,
     * segment_receipt, settle_delivery, cancel_delivery, resend_delivery).
     * The Hosted side settles it before answering, and the answer carries
     * the operation's result.
     *
     * 日本語
     * H5b/H5c：コントロールプレーンのチャネルサービスから、Session のジャーナルにチャネル操作を 1
     * 件記録する（submit_input、claim_delivery、segment_receipt、settle_delivery、
     * cancel_delivery、resend_delivery）。Hosted 側で確定してから操作結果を含む応答を返す。
     */
    public default Map<String, Object> runChannelOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Channel operations are unavailable");
    }

    public void rename(String tenantId, String sessionId, String title);

    public default void rename(String tenantId, String sessionId, String title, long revision) {
        throw new UnsupportedOperationException("Fenced Session titles are unavailable");
    }

    /**
     * Closes the Session and returns the boot ID of the Harness that
     * answered. A Harness that does not hold the Session answers too.
     *
     * 日本語
     * Session を閉じ、応答した Harness の起動 ID を返す。その Harness が Session を保持していない場合でも応答する。
     */
    public String closeSession(String tenantId, String sessionId);

    /**
     * The Sessions this control-plane node holds an attachment for. An
     * attachment is a cache entry, not ownership: it outlives a lapsed lease
     * or a takeover by another node, so the EventTransport owner-side
     * subscription (design 2026-10-04-managed-agent-event-transport, §11)
     * narrows it by SQL to the Sessions whose journal this node's Harness
     * writes. A connector without attachments holds nothing.
     *
     * 日本語
     * このコントロールプレーンノードが接続を保持している Session。接続はキャッシュであり、
     * リースの失効や他ノードによる引き継ぎの後にも残り得る。EventTransport の所有者側の購読（設計
     * 2026-10-04-managed-agent-event-transport、§11）は SQL を使い、
     * このノードの Harness がジャーナルに書き込む Session だけに絞る。接続を持たないコネクターには対象がない。
     */
    public default List<AttachedSession> attachedSessions() {
        return List.of();
    }

    /**
     * The writer id this node's Harness acquires Session journals under, or
     * null while there is none (no client yet, or the connector is closed).
     *
     * 日本語
     * このノードの Harness が Session ジャーナルを取得するときの書き手 ID。
     * クライアントの作成前やコネクターを閉じた後など、存在しない間は null。
     */
    public default String writerIdentity() {
        return null;
    }

    /**
     * Loads a Session whose committed wake nobody holds, so its wake pump runs
     * the waiting input (EventTransport wake consumer, phase MQ2c). A wake
     * drives new work, so this takes the new-work admission the relay verbs
     * take. The caller must have observed no live writer under the SQL wake
     * fence: under that fence a cached attachment is stale (a suspended
     * Session's sealed writer leaves one behind), so this removes exactly the
     * observed reference and its recovery marker before the recovery load.
     * The MCP management cache holds its own references (a management-only
     * load never publishes into the attachment map), so its observed
     * reference is evicted under the same per-key identity rule.
     * A concurrent load that published a newer attachment keeps it, and this
     * returns false, loading nothing, when the Session is already held.
     *
     * 日本語
     * コミット済みの起動要求に所有者がいない Session を読み込み、起動処理に待機中の入力を
     * 実行させる（EventTransport の起動通知コンシューマー、段階 MQ2c）。起動は新しい作業を進めるため、
     * 中継の新規作業と同じ受理条件を適用する。呼び出し元は SQL の起動フェンスの下で稼働中の書き手がいないことを
     * 確認していなければならない。その条件ではキャッシュ済みの接続は古い（休止した Session の封印済み書き手が参照を残す）。
     * 復旧読み込みの前に観測した参照と復旧マーカーだけを除去する。MCP 管理用の読み込みは通常の接続マップに登録しないので、
     * 管理用キャッシュは独立した参照を持つ。ここでもキーごとに同一性を確かめ、観測済みの参照だけを除く。
     * 並行する読み込みが新しく登録した接続は残す。Session がすでに保持されていれば何も読み込まず false を返す。
     */
    public default boolean activateForWake(String tenantId, String sessionId) {
        throw new UnsupportedOperationException(
                "Hosted wake activation is unavailable");
    }

    @Override
    default void close() {
    }

    public record AttachedSession(String tenantId, String sessionId, String writerIdentity, long placementEpoch) {
        public AttachedSession(String tenantId, String sessionId) {
            this(tenantId, sessionId, null, 0);
        }
    }

    public record Attachment(String bootId, HarnessRuntimeRecovery runtimeRecovery,
            Long lastEventId, String eventEpoch) {
        public Attachment(String bootId) {
            this(bootId, null, null, null);
        }

        public Attachment(String bootId,
                HarnessRuntimeRecovery runtimeRecovery) {
            this(bootId, runtimeRecovery, null, null);
        }
    }

    public record Admission(long lastEventId, String eventEpoch) {
    }

    public record SourceEvent(Long id, String type, Object data, String promptId,
            Map<String, Object> metadata) {
    }

    public interface SourceStream extends AutoCloseable {
        public String eventEpoch();

        public SourceEvent next();

        public default boolean recoveryBlocked(long afterEventId) {
            return false;
        }

        @Override
        public void close();
    }
}
