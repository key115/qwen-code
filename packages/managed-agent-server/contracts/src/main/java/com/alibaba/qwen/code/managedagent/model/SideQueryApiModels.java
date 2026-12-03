package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: サイドクエリ（会話の横で行う btw 質問や recap 要約）の HTTP API の
// リクエスト／レスポンス用の型（DTO）。server の ManagedSideQueryController が使う。
// - Public*: 公開 API（/v1/agents/sessions/{sessionId}/side-queries...）用。JSON のキーは snake_case。
// - WebShell*: Web Shell 用 API（/api/agent/web-shell/v1/session-side-queries/...）用。キーは camelCase で、
//   セッション ID や冪等キーを本文に含める（公開 API では URL パスと Idempotency-Key ヘッダーで渡す）。
// - 内部型 ManagedSideQueryModels との相互変換（command() / from()）もここで行う。
// 【補足】@JsonNaming(SnakeCaseStrategy) は Jackson に「Java の camelCase フィールドを JSON では snake_case で
// 読み書きせよ」と指示するアノテーション。@NotBlank / @Size は Bean Validation で、コントローラーの @Valid で検査される。
public final class SideQueryApiModels {
    private SideQueryApiModels() { }

    // 【補足】公開 API の作成要求。冪等キーは Idempotency-Key ヘッダーから受け取り、command(key) で内部型に詰め替える。
    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicCreate(@NotBlank String kind, String trigger,
            @Size(max = 4096) String question, String expectedContentVersion,
            Long expectedMainInputBoundary) {
        public ManagedSideQueryModels.Create command(String key) {
            return new ManagedSideQueryModels.Create(kind, trigger, question, key,
                    expectedContentVersion, expectedMainInputBoundary);
        }
    }

    // 【補足】Web Shell の作成要求。セッション ID と冪等キーを本文に含む。requestId はクライアント側の要求追跡用。
    public record WebShellCreate(@NotBlank String sessionId, @NotBlank String kind,
            String trigger, @Size(max = 4096) String question, @NotBlank String idempotencyKey,
            String expectedContentVersion, Long expectedMainInputBoundary, String requestId) {
        public ManagedSideQueryModels.Create command() {
            return new ManagedSideQueryModels.Create(kind, trigger, question, idempotencyKey,
                    expectedContentVersion, expectedMainInputBoundary);
        }
    }

    // 【補足】Web Shell の取得・取り消し・ストリーム要求で共通に使う本文。
    // 【推測】afterRevision は結果リビジョンの途中から読むための項目と思われるが、現時点で ManagedSideQueryController は
    // この値を読んでいない（受け取っても無視される）。
    public record WebShellQuery(@NotBlank String sessionId, @NotBlank String queryId,
            Long afterRevision, String requestId) { }
    // 【補足】Web Shell の一覧要求（カーソル方式のページング）。
    public record WebShellList(@NotBlank String sessionId, String cursor, Integer limit, String requestId) { }

    // 【補足】以下の Public* は内部型を公開用 JSON に変換したもの。from() は内部型からの変換メソッド。
    // PublicPrefix はサイドクエリが対象にした会話の範囲（ManagedSideQueryModels.Prefix 参照）。
    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicPrefix(long journalRevision, long committedSequence,
            String lastCommitDigest, long completedTurnSequence, String contentVersion,
            long completedUserTurnCount, long mainInputBoundary) {
        static PublicPrefix from(ManagedSideQueryModels.Prefix value) {
            return new PublicPrefix(value.journalRevision(), value.committedSequence(), value.lastCommitDigest(),
                    value.completedTurnSequence(), value.contentVersion(), value.completedUserTurnCount(), value.mainInputBoundary());
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicQuery(String queryId, String sessionId, String kind, String trigger,
            String question, String status, String outcome, PublicPrefix source, long resultRevision,
            String text, Map<String, Object> usage, String errorCode, long createdAt, long updatedAt, long deadlineAt) {
        public static PublicQuery from(ManagedSideQueryModels.Query value) {
            return new PublicQuery(value.queryId(), value.sessionId(), value.kind(), value.trigger(), value.question(),
                    value.status(), value.outcome(), PublicPrefix.from(value.source()), value.resultRevision(), value.text(),
                    value.usage(), value.errorCode(), value.createdAt(), value.updatedAt(), value.deadlineAt());
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicContext(String actorScopeKey, String contentVersion, long completedUserTurnCount,
            long mainInputBoundary, boolean automaticEligible, boolean generationAvailable, String unavailableReason,
            String latestRecapContentVersion, Long latestRecapUserTurnCount) {
        public static PublicContext from(ManagedSideQueryModels.Context value) {
            return new PublicContext(value.actorScopeKey(), value.contentVersion(), value.completedUserTurnCount(),
                    value.mainInputBoundary(), value.automaticEligible(), value.generationAvailable(), value.unavailableReason(),
                    value.latestRecapContentVersion(), value.latestRecapUserTurnCount());
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicPage(List<PublicQuery> items, String nextCursor) {
        public static PublicPage from(ManagedSideQueryModels.Page value) {
            return new PublicPage(value.items().stream().map(PublicQuery::from).toList(), value.nextCursor());
        }
    }
}
