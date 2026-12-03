package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Optional;

// 【補足】このファイルの役割: ツール実行結果の「投影（projection）」と成果物（artifact）の一覧を管理するストアの契約。
// Harness がジャーナルにコミットしたツール実行の受領記録（receipt）を元に、バックグラウンド処理が
// 表示用の結果と成果物の記録を作る。
// - 実装は persistence の JdbcManagedToolResultStore。
// - 投影処理: persistence の ManagedToolResultProjector が定期的に claim() で未処理の結果を 1 件取り、
//   verifySource() で元データを検証、成功なら complete()、失敗なら fail()（RETRYABLE / QUARANTINED / UNSUPPORTED など）で確定する。
// - 読み取り: findResult / findArtifact / listArtifacts / listWorkspaceArtifacts（API や ManagedArtifactReader から）。
public interface ManagedToolResultStore {
    // 【補足】投影の元になるツール実行結果。executionCallId は実行環境側の呼び出し ID、journalRevision / receiptSequence は
    // ジャーナル上の位置、outcomeRef / resultRef / resources はリソースへの参照、sourceDigest は元データのハッシュ。
    public record Source(String id, String tenantId, String workspaceId, String sessionId,
            String executionCallId, long journalRevision, long receiptSequence,
            JsonNode outcomeRef, JsonNode resultRef, JsonNode resources, String sourceDigest) {
        // 【補足】リソースや読み取りリースのスコープ指定に使う {tenantId, workspaceId, sessionId} の JSON。
        public JsonNode sessionKey() {
            return Codec.JSON.createObjectNode().put("tenantId", tenantId).put("workspaceId", workspaceId)
                    .put("sessionId", sessionId);
        }
    }

    // 【補足】投影処理の処理権。generation は取得のたびに増える世代番号で、古い処理者の書き込みを拒否するのに使う。
    public record Claim(Source source, long generation) { }

    // 【補足】成果物 1 件。descriptor は公開用の記述（id・byte_length など）、publicationId / binding / manifestRef は
    // 保存先の公開物への参照、streamId は出力ストリーム、creationSequence はセッション内での作成順。
    public record Artifact(JsonNode descriptor, Source source, String publicationId,
            JsonNode binding, JsonNode manifestRef, String streamId, long creationSequence) { }

    // 【補足】成果物一覧のページ。watermark は一覧の基準となる位置（ページをまたいで同じ一覧を見るための上限）。
    public record ArtifactPage(List<Artifact> artifacts, long watermark, boolean hasMore) { }

    // 【補足】投影の結果。結果の記述と、それに付随する成果物の一覧、適用した成果物ポリシーの版。
    public record Projection(JsonNode descriptor, String publicationId, JsonNode binding,
            JsonNode manifestRef, List<Artifact> artifacts, String policyVersion) { }

    // 【補足】処理すべき結果を 1 件取る（無ければ空）。
    public Optional<Claim> claim();

    // 【補足】投影の失敗を state（RETRYABLE / QUARANTINED / UNSUPPORTED / SUPPRESSED など）と code で記録する。
    public void fail(Claim claim, String state, String code);

    // 【補足】元データがジャーナル上の記録と一致するか検証する（不一致なら例外）。
    public void verifySource(Source source);

    // 【補足】投影を保存して確定する。セッションが退役済みなど、保存できない状況なら false。
    public boolean complete(Claim claim, Projection projection, String currentPolicyVersion);

    // 【補足】会話項目（itemId）に対応するツール結果の投影を読む。
    public Optional<JsonNode> findResult(String tenant, String session, String itemId);

    public Optional<Artifact> findArtifact(String tenant, String session, String artifactId);

    public ArtifactPage listArtifacts(String tenant, String session, Long watermark, Long beforeSequence,
            String beforeId, int limit);

    // 【補足】Workspace 全体の成果物一覧。actorKey は閲覧者の識別キーで、閲覧できる成果物に絞り込むのに使う。
    public WorkspaceArtifactPage listWorkspaceArtifacts(String tenant, byte[] actorKey, String workspace,
            Long watermark, Long beforeId, int limit);

    /** Workspace page position is the global artifact row id, not a per-session sequence. （Workspace 一覧のページ位置は、セッション内の順番ではなく、成果物行の全体で一意な ID で表す。） */
    public record WorkspaceArtifactPage(List<Artifact> artifacts, long watermark, boolean hasMore,
            long lastId) { }

    // 【補足】複数の値から決定的な ID（prefix + "_" + SHA-256）を作る。各値の前に 4 バイトの長さを付けて連結するので、
    // ("ab","c") と ("a","bc") のように区切り位置だけが違う入力が同じ ID になることはない。
    public static String identity(String prefix, String... values) {
        var digest = new ByteArrayOutputStream();
        for (String value : values) {
            byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
            digest.writeBytes(ByteBuffer.allocate(4).putInt(bytes.length).array());
            digest.writeBytes(bytes);
        }
        return prefix + "_" + ToolPublicationContract.sha256(digest.toByteArray());
    }
    // 【補足】インターフェースに private static フィールドを置けないため、ObjectMapper の入れ物として入れ子クラスを使う。
    final class Codec {
        private static final ObjectMapper JSON = new ObjectMapper();

        private Codec() { }
    }
}
