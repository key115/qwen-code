package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ArtifactReadLease;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

// 【補足】このファイルの役割: ツール実行の出力（stdout/stderr）として公開された成果物（Artifact）のバイト列を、
// 検証付きで読み出す ManagedArtifactReader の実装。実データの読み取りは ToolPublicationDataStore に委譲する。
// 主な呼び出し元: control-plane の ManagedArtifactService（成果物ダウンロード API）、
// ManagedToolResultProjector（プレビュー作成時の verified()/readRange()）。
// 読み取りの安全性:
// - 読み取りリース（ArtifactReadLease）を取り、読み取り中に Session の GC が走ってデータが消されないようにする。
// - 読み取りの節目ごとに「リースが有効か」「呼び出し元の guard」「成果物がまだ公開済みとして参照されているか（check）」を確認。
// - ストリームのサイズ・識別情報（テナント・セッション・ターン・呼び出し ID 等）が記述子と一致するかを検証。
@Component
public class ToolPublicationArtifactReader
        implements ManagedArtifactReader {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ObjectProvider<ToolPublicationDataStore> publications;

    public ToolPublicationArtifactReader(ObjectProvider<ToolPublicationDataStore> publications) {
        this.publications = publications;
    }

    // 【補足】公開データストア（オブジェクトストレージ）が構成されているときだけ成果物を読める。
    public boolean supported() { return publications.getIfAvailable() != null; }

    public boolean available(Artifact artifact) {
        return availability(List.of(artifact)).get(artifact.descriptor().path("id").asText());
    }

    // 【補足】複数の成果物について「まだ読めるか」を一括判定する。Session ごとにグループ化して公開行をまとめて問い合わせ、
    // N+1 クエリを避けている。戻り値は 成果物 ID → 利用可否。ストアが無ければすべて false 扱いになる。
    public Map<String, Boolean> availability(List<Artifact> artifacts) {
        Map<String, Boolean> result = new HashMap<>();
        var data = publications.getIfAvailable();
        for (var group : artifacts.stream().collect(Collectors.groupingBy(
                artifact -> artifact.source().sessionKey().toString())).values()) {
            var rows = data == null ? Map.<String, Map<String, Object>>of()
                    : data.referencedPublications(group.getFirst().source().sessionKey(),
                            group.stream().map(Artifact::publicationId).distinct().toList());
            for (var artifact : group) {
                var source = artifact.source();
                result.put(artifact.descriptor().path("id").asText(), ToolPublicationDataStore.referenced(
                        rows.get(artifact.publicationId()), source.outcomeRef(),
                        source.journalRevision(), source.receiptSequence()));
            }
        }
        return result;
    }

    public InputStream open(Artifact artifact) {
        return open(artifact, () -> {});
    }

    // 【補足】リースを自前で取得して開くストリーム版。返す InputStream を close() したときにリースも解放されるよう
    // FilterInputStream の匿名サブクラスで包んでいる（try (lease) はリースを AutoCloseable として閉じる構文）。
    // 開く途中で例外が出た場合は、ここでリースを閉じてから例外を再送出する（リソースリーク防止）。
    public InputStream open(Artifact artifact, Runnable guard) {
        var lease = lease(artifact);
        try {
            var input = open(artifact, lease, guard);
            return new FilterInputStream(input) {
                @Override
                public void close() throws IOException {
                    try (lease) {
                        super.close();
                    }
                }
            };
        } catch (RuntimeException error) {
            try {
                lease.close();
            } catch (RuntimeException cleanup) {
                error.addSuppressed(cleanup);
            }
            throw error;
        }
    }

    // 【補足】呼び出し元が持つリースで開く版。リースのスコープがこの成果物の Session と一致することを確認し、
    // 読み取り中に毎回実行する protectedGuard（リース確認 + 呼び出し元 guard + 参照確認）を組み立てる。
    public InputStream open(Artifact artifact, ArtifactReadLease lease, Runnable guard) {
        lease.requireScope(artifact.source().sessionKey());
        Runnable protectedGuard = () -> {
            lease.check();
            guard.run();
            check(artifact);
        };
        return verified(artifact, lease, protectedGuard).open(protectedGuard);
    }

    public byte[] readRange(Artifact artifact, long offset, int length) {
        return readRange(artifact, offset, length, () -> {});
    }

    public byte[] readRange(Artifact artifact, long offset, int length, Runnable guard) {
        try (var lease = lease(artifact)) {
            return readRange(artifact, offset, length, lease, guard);
        }
    }

    // 【補足】成果物の一部（offset から length バイト）を読む。範囲が負・1MB 超・成果物サイズ外なら拒否する。
    public byte[] readRange(Artifact artifact, long offset, int length,
            ArtifactReadLease lease, Runnable guard) {
        ToolPublicationContract.require(offset >= 0 && length >= 0 && length <= 1024 * 1024
                        && offset <= artifact.descriptor().path("byte_length").asLong()
                        && length <= artifact.descriptor().path("byte_length").asLong() - offset,
                "Artifact range is invalid");
        lease.requireScope(artifact.source().sessionKey());
        Runnable protectedGuard = () -> {
            lease.check();
            guard.run();
            check(artifact);
        };
        return verified(artifact, lease, protectedGuard).readRange(offset, length, protectedGuard);
    }

    // 【補足】既に検証済みのストリームから範囲読み取りする（Projector のプレビュー用。検証を二重に行わない）。
    byte[] readRange(Artifact artifact, ToolPublicationDataStore.VerifiedStream stream,
            long offset, int length, Runnable guard) {
        return stream.readRange(offset, length, () -> {
            guard.run();
            check(artifact);
        });
    }

    public ArtifactReadLease lease(Artifact artifact) {
        return data().readLease(artifact.source().sessionKey());
    }

    // 【補足】成果物の参照先ストリームを開き、検証済みストリームとして返す。
    // 識別情報（identity）を binding から組み立て、マニフェスト側の記録と一致するかをデータストアに検証させる。
    // 最後にストリームのサイズが記述子の byte_length と一致することも確認する。
    ToolPublicationDataStore.VerifiedStream verified(Artifact artifact,
            ArtifactReadLease lease, Runnable guard) {
        guard.run();
        var source = artifact.source();
        var binding = artifact.binding();
        var identity = JSON.createObjectNode();
        identity.put("tenantId", source.tenantId()).put("sessionId", source.sessionId());
        for (String field : List.of("turnId", "executionCallId", "bindingGeneration", "captureId", "revision")) {
            identity.set(field, binding.path(field));
        }
        identity.set("callId", binding.path("reference").path("callId"));
        identity.set("invocationDigest", binding.path("reference").path("argsDigest"));
        ToolPublicationContract.require(artifact.manifestRef().equals(source.resultRef()),
                "Artifact source conflicts");
        var stream = data().openReferencedStream(source.sessionKey(), artifact.publicationId(),
                source.outcomeRef(), artifact.manifestRef(), identity, artifact.streamId(),
                source.journalRevision(), source.receiptSequence(), lease, guard);
        ToolPublicationContract.require(stream.size() == artifact.descriptor().path("byte_length").asLong(-1),
                "Artifact length conflicts");
        return stream;
    }

    // 【補足】公開記録がまだ「同じ受領から参照されている」状態かを確認する。削除・差し替えがあれば例外になる。
    private void check(Artifact artifact) {
        var source = artifact.source();
        data().requireReferenced(source.sessionKey(), artifact.publicationId(), source.outcomeRef(),
                source.journalRevision(), source.receiptSequence());
    }

    // 【補足】データストアが無い構成では 503 artifact_unavailable を返す。
    private ToolPublicationDataStore data() {
        var data = publications.getIfAvailable();
        if (data == null) {
            throw new ManagedAgentException(503, "artifact_unavailable",
                    "Artifact storage is unavailable.");
        }
        return data;
    }
}
