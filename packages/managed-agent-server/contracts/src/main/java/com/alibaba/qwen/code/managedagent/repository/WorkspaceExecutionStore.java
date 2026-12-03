package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.nio.file.Path;

// 【補足】このファイルの役割: Workspace のストレージ上でツールを実行してよいか（実行権限）を判定し、
// 実行中のランタイムセッションが「どのストレージを使用中か」を DB 上で保持・解放する（排他制御する）ストアの契約。
// - 実装は persistence の JdbcWorkspaceExecutionStore。
// - 利用元: control-plane の ManagedRuntimeCoordinator / WorkspaceRuntimeProvisioner / WorkspaceRuntimeTransport
//   （ランタイムの起動・ツール実行の前後）、SessionWorktreeService（worktree の Git 操作中の保守用保持）。
// メソッドの分類:
// - authorize*: セッションの操作（通常実行・ライフサイクル・取り消し・承認応答など）ごとに、実行してよいかを検証する。
//   許可されなければ workspace_unavailable などの例外を投げる
// - claim / isHeld / assertHeld / release*: ランタイムセッションによるストレージの使用（保持）を記録・確認・解放する
// - holdForMaintenance / releaseMaintenance / releaseStaleMaintenance: Git 操作など物理的な保守中に、他の実行を締め出す保持
// - *Rewind: 巻き戻し（rewind）操作中の印を付け外しし、結果不明の巻き戻しを検出する
// - EXTERNAL 系（RuntimeBindingRecord / RuntimeBindingRepository を取る版）: 利用者が登録した外部ストレージの場合の版
public interface WorkspaceExecutionStore {
    // 【補足】作成済みストレージのルートパス（ストレージガードが無い構成では null）。
    public Path createdStorageRoot(String tenantId, String storageId);

    // 【補足】ストレージの識別情報による検証付き復旧（ストレージガード）が有効か。
    public boolean verifiedRecoveryEnabled();

    // 【補足】通常のツール実行を許可してよいか（外部実行の可否・接続の妥当性・マウントの検証）。
    public void authorize(SessionRecord session);

    // 【補足】ライフサイクル操作中の実行を、authority（ライフサイクル操作の処理権）付きで許可してよいか。
    public void authorizeLifecycle(SessionRecord session, RuntimeLifecycleAuthority authority);

    // 【補足】旧方式のクローズを許可してよいか。
    public void authorizeLegacyClose(SessionRecord session);

    // 【補足】W2 の確定前チェック用に、マウントだけを検証する（セッション側の条件は見ない）。
    // 一時的な I/O 障害は再試行可能、構造上の拒否は終端として扱う。
    public void verifyMountForProbe(ContextBinding binding);

    // 【補足】以下は操作ごとの許可判定。passive attachment は既存の接続を受け身で使うだけの場合、cancellation は取り消し、
    // recovery cancellation は復旧中のターンの取り消し（turnId と送信担当者 dispatchOwner を確認）、
    // committed stop は停止要求済みの実行のメッセージ停止、action response は承認応答の配送。
    public void authorizePassiveAttachment(SessionRecord session);

    public void authorizeCancellation(SessionRecord session);

    public void authorizeRecoveryCancellation(SessionRecord session,
            String turnId, String dispatchOwner);

    public void authorizeCommittedStop(SessionRecord session);

    public void authorizeActionResponse(SessionRecord session);

    // 【補足】ランタイムセッションがこのストレージを使い始めることを記録する（マウントが READY でなければ workspace_unavailable）。
    public void claim(ContextBinding binding, RuntimeSessionRecord session);

    /** Claims the registered EXTERNAL Workspace member for a saved original binding. （保存済みの元のバインディングについて、登録済み EXTERNAL Workspace のメンバーとして使用を記録する。） */
    public void claim(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    /** Held-state read that also checks the EXTERNAL Workspace member row. （EXTERNAL Workspace のメンバー行も確認する、保持状態の読み取り。） */
    public boolean isHeld(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    // 【補足】assertHeld は保持していなければ例外、release は保持を解放する（いずれも EXTERNAL 版）。
    public void assertHeld(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void release(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    // 【補足】元の EXTERNAL バインディングのままであることを確認する。releaseStopped は停止済みの実行の保持を解放する。
    public void assertOriginalExternal(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void releaseStopped(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    // 【補足】巻き戻し（Workspace のファイルを過去の状態に戻す操作）の開始・終了の印。beginRewind は印を付ける前に、
    // 以前の巻き戻しの結果が未確認なら workspace_rewind_recovery_required で拒否する。hasPendingRewind はその印が残っているか。
    public void beginRewind(ContextBinding binding, RuntimeSessionRecord session);

    public void endRewind(ContextBinding binding, RuntimeSessionRecord session);

    public boolean hasPendingRewind(RuntimeSessionRecord session);

    // 【補足】通常（非 EXTERNAL）の保持の確認・解放。releaseMount はマウントに関する保持を解放する。
    public void assertHeld(ContextBinding binding, RuntimeSessionRecord session);

    public boolean isHeld(ContextBinding binding, RuntimeSessionRecord session);

    public void release(ContextBinding binding, RuntimeSessionRecord session);

    public void releaseMount(ContextBinding binding, RuntimeSessionRecord session);

    // 【補足】物理的な保守（子 Workspace の Git 操作、worktree の作成・削除など）のためにストレージを保持する。
    // maintenanceId は保守操作の ID、claimGeneration はその処理権の世代で、別の世代は保持を引き継げない。
    // 戻り値は保持を表す ID（releaseMaintenance の executionId に渡す）。
    public String holdForMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration);

    // 【補足】この処理権が取得した保守用の保持だけを解放する。
    public void releaseMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration, String executionId);

    // 【補足】期限切れの保守用保持を解放する。ただし処理権の期限切れだけでは元のプロセスが止まった証明にならないので、
    // 再開可能な猶予（resumableGraceMillis）を考慮する。戻り値は解放した件数。
    public int releaseStaleMaintenance(long now, long resumableGraceMillis);

    // 【補足】このランタイムバインディングに、ストレージを使用中のランタイムセッションがあるか。
    public boolean hasHolder(RuntimeBindingRecord saved);

    // 【補足】ドレイン（新規受付停止）済みのバインディングを停止してよいか（処理権が有効で、未確定のツール実行が無いこと）。
    public boolean canStopDrained(RuntimeBindingRecord saved);

    /** Whether the drained original may stop: EXTERNAL members keep their provider row. （ドレイン済みの元のバインディングを停止してよいか。EXTERNAL のメンバーはプロバイダーの行を保持し続ける。） */
    public boolean canStopExternalDrained(RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    // 【補足】失われた（LOST）バインディングの保持を解放する。
    public void releaseLost(RuntimeBindingRecord saved);

    // 【補足】バインディングが外部ストレージのものか。authorizeExternal / requireExternalExecution は外部実行の許可判定。
    public boolean isExternal(ContextBinding binding);

    public void authorizeExternal(SessionRecord session,
            RuntimeLifecycleAuthority authority);

    public void requireExternalExecution(ContextBinding binding);

    // 【補足】以下は全て 409 workspace_unavailable の RuntimeBrokerException を作るファクトリ。最後の引数（retryable）が
    // false なら終端（再試行しても直らない）、true なら一時的（マウント確認の一時失敗や、権限・登録の変更中）。
    public static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace execution authority is unavailable.", false);
    }

    public static RuntimeBrokerException unavailable(Throwable cause) {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace execution authority is unavailable.", false, cause);
    }

    public static RuntimeBrokerException unavailableTransient(
            Throwable cause) {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace mount cannot be verified right now.", true,
                cause);
    }

    public static RuntimeBrokerException unavailablePendingGrant() {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace access grant or registry state is changing.", true);
    }
}
