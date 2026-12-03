package com.alibaba.qwen.code.managedagent.contracts.sidequery;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 「サイドクエリ（side query）」機能の内部データ型をまとめたクラス。
// サイドクエリとは、メインの会話（ターン）を進めずに、セッションの内容について別途モデルへ問い合わせる機能:
// - kind="btw": 利用者が会話の横で質問する（by the way）。利用者ごとの非公開の質問履歴（privateHistory）を持つ
// - kind="recap": これまでの会話の要約を作る。同じ内容版（contentVersion）なら過去の結果を再利用できる
// 流れ: control-plane の ManagedSideQueryService.create() → ManagedSideQueries.admit()（persistence の
// ManagedSideQueryStore が受け付けと記録）→ Harness に実行を依頼 → 結果を ResultUpdate で書き戻す。
// API 用の公開型は model パッケージの SideQueryApiModels にあり、そこからこの型へ変換される。
public final class ManagedSideQueryModels {
    // 【補足】処理方式の版。入力の凍結（FrozenInput）に記録し、方式が変わった結果を誤って再利用しないようにする。
    public static final String PROCESSING_VERSION = "side-query/1";
    // 【補足】1 件のサイドクエリの締め切り（5 分）。これを過ぎたものは失敗として扱う。
    public static final long DEADLINE_MILLIS = 300_000;

    private ManagedSideQueryModels() {}

    // 【補足】作成要求。trigger は "manual" か "automatic"（自動実行は recap のみ）、question は btw の質問文
    // （recap では null 必須）、idempotencyKey は二重作成防止のキー。
    // expectedContentVersion / expectedMainInputBoundary は自動実行時の楽観的チェック用で、
    // 呼び出し側が見ていた会話の状態から変わっていれば受け付けない。
    public record Create(String kind, String trigger, String question,
            String idempotencyKey, String expectedContentVersion,
            Long expectedMainInputBoundary) {}

    // 【補足】サイドクエリが対象とした会話の範囲（メイン会話の「先頭からここまで」）。
    // journalRevision / committedSequence / lastCommitDigest でジャーナル上の位置を、contentVersion で内容の版を、
    // completedUserTurnCount で完了したユーザーターン数を、mainInputBoundary でメイン入力の境界を表す。
    public record Prefix(long journalRevision, long committedSequence,
            String lastCommitDigest, long completedTurnSequence,
            String contentVersion, long completedUserTurnCount,
            long mainInputBoundary) {}

    // 【補足】UI に返す、現在のセッションでサイドクエリが使えるかの情報。
    // actorScopeKey: 利用者ごとの非公開範囲を表すキー、automaticEligible: 自動 recap を実行してよいか、
    // generationAvailable / unavailableReason: 生成可能か、不可ならその理由、
    // latestRecap*: 直近の recap がどの版・何ターン目時点のものか（再生成が必要かの判断用）。
    public record Context(String actorScopeKey, String contentVersion,
            long completedUserTurnCount, long mainInputBoundary,
            boolean automaticEligible, boolean generationAvailable,
            String unavailableReason, String latestRecapContentVersion,
            Long latestRecapUserTurnCount) {}

    // 【補足】サイドクエリ 1 件の状態。status は preparing / running（実行中）か終端状態、outcome は結果の種類、
    // source は対象とした会話範囲、resultRevision は結果の更新回数、text は回答、usage はトークン使用量など。
    public record Query(String queryId, String sessionId, String kind,
            String trigger, String question, String status, String outcome,
            Prefix source, long resultRevision, String text,
            Map<String, Object> usage, String errorCode,
            long createdAt, long updatedAt, long deadlineAt) {
        public boolean terminal() {
            return !"preparing".equals(status) && !"running".equals(status);
        }
    }

    // 【補足】受け付け結果。replayed=true は同じ冪等キーの既存クエリを返したこと、dispatch=true は新たに
    // Harness へ実行を依頼すべきことを示す。
    public record Admission(Query query, boolean replayed, boolean dispatch) {}
    // 【補足】一覧のページ。nextCursor が null なら最後のページ。
    public record Page(List<Query> items, String nextCursor) {}
    // 【補足】実行権（claim）。どの Java インスタンス（instanceId / bootId）が、何世代目（generation）として
    // 実行しているかを token とともに記録し、別インスタンスによる二重実行や古い実行者の書き込みを防ぐ。
    public record Claim(String instanceId, String bootId, long generation, String token) {}
    // 【補足】btw の非公開履歴 1 往復分（質問と回答）。
    public record Pair(String question, String text) {}
    // 【補足】Harness へ渡す入力を受け付け時点で「凍結」したもの。後から会話が進んでも同じ入力で実行・再実行できる。
    // inputResourceId / inputDigest は、凍結した入力を保存したリソースとそのハッシュ。
    public record FrozenInput(String queryId, String tenantId, String sessionId, String workspaceId,
            String kind, String question, Prefix source, List<Pair> privateHistory,
            String processingVersion, String modelConfigDigest, long deadlineAt,
            String inputResourceId, String inputDigest) {}
    // 【補足】凍結入力をリソースとして公開（保存）した結果。resourceIds は関連する全リソースの ID。
    public record InputPublication(String resourceId, String digest, List<String> resourceIds) {}
    // 【補足】実行結果の書き戻し内容。
    public record ResultUpdate(String status, String outcome, String text,
            Map<String, Object> usage, String errorCode) {}
}
