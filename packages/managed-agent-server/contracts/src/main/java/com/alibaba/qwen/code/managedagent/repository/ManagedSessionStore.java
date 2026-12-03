package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RecoveryStateReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 「Managed Session Store」＝ Harness（Node.js 側）がセッションの会話状態（ジャーナル）を
// Java 側の DB に永続化するためのストアの契約。Harness はメモリだけで状態を持たず、ここにコミットすることで
// 再起動や別インスタンスへの移動後も復元（restore）できる。
// - 公開窓口: server の ManagedSessionStoreController（内部 API /internal/managed-session-store/v1/sessions/{id}/...）。
// - 実装: persistence の JdbcManagedSessionStore（内部で JournalWriterLifecycle / JournalCommit /
//   JournalHistoryQueries / JournalResourceWrites など役割別のクラスへ分割。docs/design/2026-11-02-managed-store-decomposition.md 参照）。
// 主な概念:
// - writer（書き込み権）: 1 セッションに同時に書き込めるのは 1 つの Harness プロセスだけ。acquireWriter で取得し、
//   renewWriter で延長、sealWriter で正常終了として封印する。writerToken は書き込み権の証明で、各操作で照合される
//   （フェンシング: 権利を失った古いプロセスの書き込みを拒否する）。
// - commit: ジャーナルのトランザクション（会話の追記・状態変更・リソース）を原子的に保存する。
// - authority（RuntimeLifecycleAuthority）: Workspace のライフサイクル（クローズ等）に関わる操作を行う権限。
//   引数に付く版は、ライフサイクル処理中でも許可された書き込みを行うためのもの。
public interface ManagedSessionStore {
    // 【補足】ライフサイクル操作（ワークスペースのクローズ手順など）を、この writer と authority で実行してよいか検証する。
    // authorizeOrdinary() は通常の（ライフサイクル以外の）実行を検証する版。許可されなければ例外。
    public void authorizeLifecycle(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            RuntimeLifecycleAuthority authority);

    public void authorizeOrdinary(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request);

    /** The Session's creator actor; empty when it has no creator key. （セッションの作成者の操作主体。作成者キーが無ければ空。） */
    public String creatorActor(String tenantId, String sessionId);

    // 【補足】セッションで選択されている承認モードなどの情報を、writer の検証付きで返す。
    public Map<String, Object> approvalSelection(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request);

    // 【補足】書き込み権を取得する。WriterGrant には世代（generation）や期限など、以後の操作に必要な情報が入る。
    public WriterGrant acquireWriter(String tenantId, String sessionId,
            String writerToken, AcquireWriterRequest request);

    public WriterGrant acquireWriter(String tenantId, String sessionId, String writerToken,
            AcquireWriterRequest request, RuntimeLifecycleAuthority authority);

    // 【補足】書き込み権の期限を延長する（ハートビート）。延長できなければ、その Harness はもう書き込めない。
    public WriterGrant renewWriter(String tenantId, String sessionId,
            String writerToken, RenewWriterRequest request);

    public WriterGrant renewWriter(String tenantId, String sessionId, String writerToken,
            RenewWriterRequest request, RuntimeLifecycleAuthority authority);

    // 【補足】書き込み権を封印（seal）する。ジャーナルを最後まで書き終えた「きれいな終了」を記録し、次の writer が安心して引き継げるようにする。
    public SealReceipt sealWriter(String tenantId, String sessionId,
            String writerToken, SealWriterRequest request);

    public SealReceipt sealWriter(String tenantId, String sessionId, String writerToken,
            SealWriterRequest request, RuntimeLifecycleAuthority authority);

    // 【補足】プル型配置（Harness 側がセッションを保有する方式）で、所有権を手放す準備に入る（quiesce）。
    // セッションの配置状態を QUIESCING にする。releaseOwnership() は、コミット済みの範囲の証明（commitProof）とともに
    // 実際に所有権を手放し、解放の受領記録を返す。
    public void quiesceOwnership(String tenant, String session, String token,
            ManagedSessionStoreModels.QuiesceOwnershipRequest request);

    public JsonNode releaseOwnership(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.ReleaseOwnershipRequest request);

    // 【補足】セッションの復旧状態を、ブロックされた状態（READY 以外）として記録する。
    // Harness が自動では復旧を進められないと判断したときに使う。
    public RecoveryStateReceipt blockRecovery(String tenantId,
            String sessionId, String writerToken,
            BlockRecoveryRequest request);

    // 【補足】ジャーナルのトランザクションを 1 つコミットする。リソース・各種投影・ジャーナル・ヘッド（最新位置）を
    // 1 つの DB トランザクションで原子的に更新し、同じトランザクションの重複コミットには前回の結果（位置）を返す。
    public CommitReceipt commit(String tenantId, String sessionId,
            String writerToken, CommitTransactionRequest request);

    public CommitReceipt commit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority);

    // 【補足】復元: Harness がセッションを再開するときに、ジャーナルの最新ヘッド（どこまでコミット済みか）を読む。
    public RestoreHead restore(String tenantId, String workspaceId,
            String sessionId, String writerToken);

    // 【補足】ジャーナルの履歴の読み取り。recentTransactions() は新しい側から、commandTransaction() は特定のコマンド ID の
    // トランザクションを、transactions() は afterRevision より後を古い順にページングで返す。
    public ManagedSessionStoreModels.RecentTransactionPage recentTransactions(String tenantId, String workspaceId,
            String sessionId, String writerToken, Long throughRevision, Long beforeRevision, int limit);

    public ManagedSessionStoreModels.CommandTransaction commandTransaction(String tenantId, String workspaceId,
            String sessionId, String writerToken, Long throughRevision, String operation, String commandId);

    public TransactionPage transactions(String tenantId, String workspaceId,
            String sessionId, String writerToken, long afterRevision,
            int limit);

    // 【補足】ジャーナルが作成直後のまま（まだ何もコミットされていない初期状態）か。
    public boolean hasPristineInitialJournal(String tenantId, String sessionId, String workspaceId);

    // 【補足】ジャーナルが参照するリソース（大きな本文を別保存したもの）を読む。readOwnerResource() は
    // 資格情報とリソース ID を検証してから同じ読み取りを行う版で、実行中の DB トランザクションの外から呼ぶ必要がある
    // （ネイティブのジャーナルスナップショットは専用の API で読む）。
    public StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken);

    public StoredResource readOwnerResource(
            String tenantId,
            String workspaceId,
            String sessionId,
            String resourceId,
            String writerToken);

    // 【補足】セッション開始前に、エージェントの指示文（システムプロンプト）・スキル一覧・親から継承する拡張リソースを
    // リソースとして公開し、その参照を返す（Harness は起動時にこの参照から読む）。
    public ToolResultResourceRef publishAgentInstructions(String tenantId,
            String workspaceId, String sessionId, String instructions);

    public ToolResultResourceRef publishAgentSkills(String tenantId,
            String workspaceId, String sessionId, List<Map<String, Object>> skills);

    public ToolResultResourceRef publishInheritedExtensionResource(String tenantId, String workspaceId, String sessionId, StoredResource source);

    // 【補足】ツール実行結果（大きな出力など）をリソースとして公開し、ジャーナルから参照できるようにする。
    public ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request);

    public ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request,
            RuntimeLifecycleAuthority authority);

    // 【補足】期限内の writer（書き込み中の Harness）がいるか。
    public boolean hasLiveWriter(String tenantId, String sessionId);

    /**
     * Authenticates an event-ingest request as the Session's current writer
     * and returns the head's committed sequence. The writer must be live; with
     * {@code sealed} it may instead be the incarnation of a clean seal.
     *
     * 日本語
     * イベント取り込み（event-ingest）要求を、セッションの現在の writer からのものとして認証し、ヘッドのコミット済み
     * sequence を返す。writer は有効（live）でなければならないが、{@code sealed} の場合は、きれいに封印された
     * 世代（incarnation）であってもよい。
     */
    public long authenticateEventIngest(String tenantId, String sessionId,
            String writerToken, String workspaceId, String writerId,
            long writerGeneration, boolean sealed);

    // 【補足】DB のキー列に使う、セッション範囲のキー。resourceKey() はその範囲内のリソースのキー。
    public static String sessionScopeKey(String tenantId, String sessionId) {
        return ManagedSchemaKeys.key(tenantId, sessionId);
    }

    public static String resourceKey(String scopeKey, String resourceId) {
        return ManagedSchemaKeys.key(scopeKey, resourceId);
    }
}
