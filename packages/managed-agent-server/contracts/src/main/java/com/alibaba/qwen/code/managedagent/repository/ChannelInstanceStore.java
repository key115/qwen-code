package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

import java.util.List;
import java.util.Optional;

// 【補足】このファイルの役割: 「チャネル」（Slack や GitHub などの外部プラットフォームとエージェントを結ぶ接続）の
// 制御プレーン側の索引を読み書きするストアの契約（H5b/H5c）。扱うもの:
//   - 登録済みの接続（ChannelInstance）
//   - スコープ（送信者・チャット・スレッド）→ セッションへの経路（ChannelBinding）
//   - 外向き配送（エージェントの返答をプラットフォームへ送る処理）の処理権台帳（ChannelClaim）
// 実装は persistence の JdbcChannelInstanceStore。利用元は control-plane の ManagedChannelService
// （受信イベントのルーティングと配送のディスパッチ）と ManagedPrWatchService（PR 監視）。
// 【補足】配送の処理権（claim）の考え方:
//   1. ディスパッチャーが claim() で配送の処理権を取り、claimedAt（リース開始時刻）と claimGeneration（世代）を記録
//   2. 部分配送を再開するときは touchClaim() で世代を上げ、リースを取り直す（古い処理者の書き込みを無効化するフェンス）
//   3. リース期限を過ぎた未完了の配送は findExpiredClaims() で見つけ、reserveReconciliation() で「照合（reconcile）」
//      操作を予約してから結果不明として確定させる（自動では再送しない）
public interface ChannelInstanceStore {
    // 【補足】接続が報告する状態の一覧。
    public static final List<String> INSTANCE_STATES = List.of("connected",
            "disconnected");

    // 【補足】登録済みの接続 1 件。platform は接続先の種類、accountId / accountGeneration はプラットフォーム側の
    // アカウントとその世代（再登録で増え、後戻りしない）、actorId はこの接続で動く操作者、
    // workspaceId / cwdRelative はこの接続から作るセッションの作業場所、policyJson は受け付け方針の JSON。
    public record ChannelInstance(String tenantId, String channelId,
            String platform, String accountId, long accountGeneration,
            String state, String actorId, String workspaceId,
            String cwdRelative, String policyJson, long createdAt,
            long updatedAt) {
    }

    // 【補足】一覧のページング用カーソル（作成時刻と ID の組で一意な位置を表す）と、その結果ページ。
    public record InstanceCursor(long createdAt, String channelId) {
    }

    public record InstancePage(List<ChannelInstance> instances,
            boolean hasMore) {
    }

    // 【補足】経路（route）の紐付け 1 件。routeId で表される会話の範囲（scopeKind と senderId / chatId / threadId）を、
    // どのセッション（sessionId）が担当するかを表す。同じスレッドへの投稿は同じセッションへ届く。
    public record ChannelBinding(String tenantId, String channelId,
            String routeId, String sessionId, String scopeKind,
            String senderId, String chatId, String threadId,
            long createdAt) {
    }

    // 【補足】外向き配送 1 件の処理権。claimedAt はリース開始時刻、claimGeneration は取り直すたびに増える世代番号。
    public record ChannelClaim(String tenantId, String channelId,
            String deliveryId, String sessionId, long claimedAt, long claimGeneration) {
    }

    // 【補足】まだ配送が終わっていない配送記録（セッション側の投影から読む）。revision は記録のリビジョン、
    // deliveryState は配送状態、recordResourceId は配送内容を保存したリソースの ID。
    public record PendingDelivery(String sessionId, String deliveryId,
            long revision, String deliveryState, String recordResourceId) {
    }

    // 【補足】コミット済みの配送 1 件の状態（状態を問わない）。
    public record DeliveryRecordState(String deliveryState,
            String recordResourceId) {
    }

    // 【補足】接続を登録または更新する。accountGeneration は後戻りさせない。
    public ChannelInstance register(ChannelInstance candidate);

    // 【補足】接続の状態（connected / disconnected）を変更する。接続が無ければ空の Optional。
    public Optional<ChannelInstance> setState(String tenantId,
            String channelId, String state);

    public Optional<ChannelInstance> findInstance(String tenantId,
            String channelId);

    // 【補足】before より前（新しい順）の接続を最大 limit 件返す。hasMore で続きの有無が分かる。
    public InstancePage listInstances(String tenantId, InstanceCursor before,
            int limit);

    public Optional<ChannelBinding> findBinding(String tenantId,
            String channelId, String routeId);

    // 【補足】紐付けを挿入する。並行する受け付けが先に挿入していれば、その最初の紐付けを返す（先勝ち）。
    public ChannelBinding bind(ChannelBinding candidate);

    // 【補足】このチャネルで未配送が 1 件以上残っているセッションを、古い未配送から順に最大 limit 件返す。
    public List<String> listSessionsWithPendingDeliveries(String tenantId,
            String channelId, int limit);

    public Optional<DeliveryRecordState> findDeliveryRecord(String tenantId,
            String sessionId, String deliveryId);

    public List<PendingDelivery> findPendingDeliveries(String tenantId,
            String sessionId, int limit);

    // 【補足】インラインで保持されたリソース 1 件のテキスト。インライン保持でなければ null。
    public String readResource(String tenantId, String sessionId, String resourceId);

    // 【補足】未取得の配送の処理権を取る（世代 +1）。既に他セッションが取っていれば IllegalStateException。
    public ChannelClaim claim(String tenantId, String channelId,
            String deliveryId, String sessionId);

    // 【補足】部分配送の処理権を取り直す。リースを再開し、世代を上げ、予約済みの照合操作を解除する。
    public ChannelClaim touchClaim(String tenantId, String channelId,
            String deliveryId);

    public Optional<ChannelClaim> findClaim(String tenantId, String channelId,
            String deliveryId);

    // 【補足】照合操作の ID の接頭辞。この接頭辞を持つ操作は、コミット時に処理権が変わっていないか（フェンス）を確認される。
    public static final String RECONCILE_OPERATION_PREFIX = "channel-reconcile:";

    // 【補足】期限切れの処理権に対して照合操作を予約する。処理権（時刻・世代）が claim の時点から変わっておらず、
    // 配送が未完了（planned / sending / partial）のときだけ成功して true。別ワーカーが先に予約・再取得していれば false。
    public boolean reserveReconciliation(ChannelClaim claim);

    // 【補足】リース開始時刻が before より前で、まだ完了していない配送の処理権を古い順に返す。
    public List<ChannelClaim> findExpiredClaims(long before, int limit);

    // 【補足】公開セッションの状態（ACTIVE など）。無ければ null。
    public String sessionStatus(String tenantId, String sessionId);

    // 【補足】DB サーバーの現在時刻（エポックからのミリ秒）。複数サーバー間で時計がずれてもリース判定が狂わないよう、DB の時刻を基準にする。
    public long databaseNow();

    // 【補足】処理権から照合操作の ID を作る。テナント・チャネル・配送 ID・世代を含むので、世代が変われば別の ID になる。
    public static String reconciliationOperationId(ChannelClaim claim) {
        return RECONCILE_OPERATION_PREFIX + ManagedSchemaKeys.key(
                claim.tenantId(), claim.channelId(), claim.deliveryId(), Long.toString(claim.claimGeneration()));
    }
}
