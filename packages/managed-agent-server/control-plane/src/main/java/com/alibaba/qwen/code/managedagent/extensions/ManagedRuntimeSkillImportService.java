package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedRuntimeSkills;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.binary.Hex;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.Base64;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 実行中のセッション（ランタイム）のワークスペース内で作られたスキル
// （.qwen/skills/ や .agents/skills/ 配下）を、ワークスペースの拡張パッケージとして取り込む（import）サービス。
// 呼び出し元: server/.../api/ManagedRuntimeSkillController。
// 3 段階の API:
//   1. candidates(): ランタイム内の取り込み候補スキル一覧を取得
//   2. snapshot(): 指定スキルをハーネス側でアーカイブ化（スナップショット）させ、ダウンロードして内容を事前確認（preview）
//   3. importSnapshot(): スナップショットを再ダウンロードし、拡張パッケージとして正式に登録
// ハーネスからの応答は信頼境界の外のデータなので、owner（ランタイムの束縛 ID と世代）やダイジェストが
// 途中で変わっていないかを毎回検証し、変化していれば 409 source_changed にする。
@Service
public class ManagedRuntimeSkillImportService {
    private final ManagedExtensionPackageService packages;
    private final SessionPolicyStore sessions;
    private final HarnessConnector harness;
    private final ObjectMapper json;
    // 【補足】同時ダウンロード数の上限（4）。一時ファイルとハーネス負荷を抑えるため。
    private final Semaphore downloads = new Semaphore(4);

    public ManagedRuntimeSkillImportService(ManagedExtensionPackageService packages, SessionPolicyStore sessions,
            HarnessConnector harness, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.packages = packages;
        this.sessions = sessions;
        this.harness = harness;
        this.json = json;
    }

    // 【補足】取り込み候補一覧。ハーネスの応答を verified() で検証してから返す。
    public JsonNode candidates(String tenant, String actor, String sessionId) {
        requireSession(tenant, actor, sessionId);
        return verified(tenant, actor, sessionId, runtimeCall(() -> harness.runtimeSkillCandidates(tenant, sessionId)), null);
    }

    // 【補足】スキルのスナップショットを作って中身を確認する。手順:
    //   1. セッション条件・owner・取り込み先（target）メタデータを検証（この時点ではダミーのダイジェスト "a"*64 で形式だけ確認）
    //   2. path の検証: .qwen/skills/ か .agents/skills/ で始まり、バックスラッシュ・NUL 文字・空セグメント・
    //      "." や ".."（ディレクトリトラバーサル: 親ディレクトリへの脱出）を含まないこと。digest は SHA-256 の 16 進
    //   3. 新しい operationId を発行し、harness.runtimeSkillSnapshot() でアーカイブを準備させる
    //   4. 応答の operationId と owner が要求と一致するか確認し、取り込み要求（ImportRequest）を組み立てて検証
    //   5. download() で一時ファイルにダウンロードし、packages.preview() でパッケージ内容を検査
    //   6. 応答にスナップショット情報・取り込み先・検査結果を詰めて返す
    // finally で一時ファイルを削除し、download() が確保したセマフォの許可を返却する。
    public JsonNode snapshot(String tenant, String actor, String sessionId, ManagedRuntimeSkills.SnapshotRequest request) throws IOException {
        SessionRecord session = requireSession(tenant, actor, sessionId);
        if (request == null) {
            throw invalid();
        }
        requireOwner(request.owner());
        String metadata = metadata(request.target(), "a".repeat(64));
        packages.decodeImportMetadata(metadata);
        if (request.path() == null || request.digest() == null || !request.digest().matches("[a-f0-9]{64}")
                || !(request.path().startsWith(".qwen/skills/") || request.path().startsWith(".agents/skills/"))
                || request.path().contains("\\") || request.path().indexOf('\0') >= 0 || request.path().length() > 4096
                || Arrays.stream(request.path().split("/", -1)).anyMatch(segment -> segment.isEmpty() || segment.equals(".") || segment.equals(".."))) {
            throw invalid();
        }
        String operationId = UUID.randomUUID().toString();
        JsonNode descriptor = verified(tenant, actor, sessionId, runtimeCall(() -> harness.runtimeSkillSnapshot(tenant, sessionId,
                Map.of("operationId", operationId, "owner", ownerMap(request.owner()), "path", request.path(), "digest", request.digest()))), request.owner());
        if (!operationId.equals(descriptor.path("operationId").asText())) {
            throw changed();
        }
        var input = new ManagedRuntimeSkills.ImportRequest(request.owner(), operationId,
                descriptor.path("preparationId").asText(), descriptor.path("sourceDigest").asText(),
                descriptor.path("byteLength").asLong(-1), request.target(), null);
        validateImport(input);
        Path archive = download(tenant, actor, sessionId, input);
        try (var source = Files.newInputStream(archive)) {
            JsonNode inspection = packages.preview(tenant, actor, session.workspace().getWorkspaceId(),
                    metadata(request.target(), input.sourceDigest()), source, input.byteLength());
            ObjectNode result = (ObjectNode) descriptor.deepCopy();
            result.put("operationId", operationId);
            result.set("target", json.valueToTree(request.target()));
            result.set("inspection", inspection);
            return result;
        } finally {
            try {
                Files.deleteIfExists(archive);
            } finally {
                downloads.release();
            }
        }
    }

    // 【補足】スナップショットを拡張パッケージとして取り込む（冪等）。手順:
    //   1. セッション条件・冪等性キー・取り込み要求を検証
    //   2. 同じキーでの公開（publish）操作が既に完了していれば、その内容（ソースダイジェスト・取り込み先・拡張 ID）が
    //      今回の要求と一致するか確認し、一致すれば既存結果を返す（違えば 409）。404 は「まだ無い」なので続行
    //   3. アーカイブをダウンロードし、packages.importPackage() で登録する
    public ManagedExtensionPackages.Operation importSnapshot(String tenant, String actor, String sessionId,
            String key, ManagedRuntimeSkills.ImportRequest request) throws IOException {
        SessionRecord session = requireSession(tenant, actor, sessionId);
        ManagedAgentService.validateIdempotencyKey(key);
        validateImport(request);
        try {
            var existing = packages.lookup(tenant, actor, session.workspace().getWorkspaceId(), "publish", key);
            if ("settled".equals(existing.state())) {
                var saved = packages.get(tenant, actor, session.workspace().getWorkspaceId(), existing.extensionId(), existing.revision(), existing.packageDigest());
                if (!request.sourceDigest().equals(saved.manifest().sourceRevision()) || !request.target().equals(saved.manifest().target())
                        || request.extensionId() != null && !request.extensionId().equals(existing.extensionId())) {
                    throw new ManagedAgentException(409, "idempotency_conflict", "The import key names another snapshot.");
                }
                return existing;
            }
        } catch (ManagedAgentException error) {
            if (error.getStatus() != 404) {
                throw error;
            }
        }
        Path archive = download(tenant, actor, sessionId, request);
        try (var source = Files.newInputStream(archive)) {
            return packages.importPackage(tenant, actor, session.workspace().getWorkspaceId(), request.extensionId(), key,
                    metadata(request.target(), request.sourceDigest()), source, request.byteLength());
        } finally {
            try {
                Files.deleteIfExists(archive);
            } finally {
                downloads.release();
            }
        }
    }

    // 【補足】ランタイムスキル取り込みの前提条件: 拡張管理の権限、ワークスペース割り当て、シェルまたは MCP 系の
    // 対応ツールプロファイル、機能の有効化とハーネスの対応、ワークスペースでの実行権限。
    private SessionRecord requireSession(String tenant, String actor, String sessionId) {
        SessionRecord session = sessions.requireExtensionManagement(tenant, actor, sessionId, null, true);
        if (session.workspace() == null || !Set.of("hosted-workspace-shell/1", "hosted-workspace-shell/3", "hosted-workspace-shell/4", "hosted-workspace-mcp/1").contains(session.toolProfile())
                || !packages.runtimeSkillImportEnabled() || !harness.supportsRuntimeSkillImport()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Runtime Skill import is unavailable.");
        }
        packages.requireExecutionAccess(tenant, actor, session.workspace().getWorkspaceId());
        return session;
    }

    // 【補足】ハーネス応答の共通検証。呼び出しの前後で権限が変わっていないか再確認し、sessionId と owner の形式、
    // および期待した owner（expected、null なら比較しない）と一致するかを確認する。
    // owner が変わっている＝ランタイムが再起動・別インスタンスに替わった可能性があるので 409。
    private JsonNode verified(String tenant, String actor, String sessionId, Map<String, Object> value, ManagedRuntimeSkills.Owner expected) {
        requireSession(tenant, actor, sessionId);
        JsonNode result = json.valueToTree(value);
        if (!sessionId.equals(result.path("sessionId").asText())) {
            throw changed();
        }
        var owner = json.convertValue(result.path("owner"), ManagedRuntimeSkills.Owner.class);
        requireOwner(owner);
        if (expected != null && !expected.equals(owner)) {
            throw changed();
        }
        return result;
    }

    // 【補足】アーカイブを一時ファイル（qwen-runtime-skill-*.tar.gz）にダウンロードする。
    // セマフォの許可を取得して返る点に注意: 成功時は許可を保持したままファイルパスを返し、
    // 呼び出し側の finally でファイル削除と許可の返却（downloads.release()）を行う。
    // 失敗時はここで一時ファイルを消して許可を返す。上限に達していたら 503 runtime_skill_import_busy。
    private Path download(String tenant, String actor, String sessionId, ManagedRuntimeSkills.ImportRequest request) throws IOException {
        if (!downloads.tryAcquire()) {
            throw new ManagedAgentException(503, "runtime_skill_import_busy", "Runtime Skill import is busy; try again.");
        }
        Path file;
        try {
            file = Files.createTempFile("qwen-runtime-skill-", ".tar.gz");
        } catch (IOException error) {
            downloads.release();
            throw error;
        }
        boolean complete = false;
        try {
            download(tenant, actor, sessionId, request, file);
            complete = true;
            return file;
        } finally {
            if (!complete) {
                try {
                    Files.deleteIfExists(file);
                } finally {
                    downloads.release();
                }
            }
        }
    }

    // 【補足】ハーネスからチャンク単位（Base64 で最大 256KiB）にアーカイブを取得し、ファイルに書き出す。
    //   - 全体で 10 分の期限、またはスレッド割り込みで中断
    //   - 各チャンクの preparationId・offset・totalBytes が期待どおりか、サイズが範囲内かを検証
    //     （349528 は 256KiB を Base64 化した長さの上限）
    //   - 書き込みながら SHA-256 を逐次計算し、最後に sourceDigest と一致しなければ 409（改ざん・変化の検出）
    private void download(String tenant, String actor, String sessionId, ManagedRuntimeSkills.ImportRequest request, Path file) throws IOException {
        try (var output = Files.newOutputStream(file)) {
            var digest = DigestUtils.getSha256Digest();
            long offset = 0;
            long deadline = System.nanoTime() + Duration.ofMinutes(10).toNanos();
            while (offset < request.byteLength()) {
                if (System.nanoTime() > deadline || Thread.currentThread().isInterrupted()) {
                    throw new IOException("Runtime Skill download expired");
                }
                long chunkOffset = offset;
                JsonNode chunk = verified(tenant, actor, sessionId, runtimeCall(() -> harness.runtimeSkillArchive(tenant, sessionId,
                        Map.of("operationId", request.operationId(), "preparationId", request.preparationId(),
                                "owner", ownerMap(request.owner()), "offset", chunkOffset))), request.owner());
                if (!request.preparationId().equals(chunk.path("preparationId").asText())
                        || chunk.path("offset").asLong(-1) != offset || chunk.path("totalBytes").asLong(-1) != request.byteLength()
                        || !chunk.path("base64").isTextual() || chunk.path("base64").asText().length() > 349528) {
                    throw changed();
                }
                byte[] bytes;
                try {
                    bytes = Base64.getDecoder().decode(chunk.get("base64").asText());
                } catch (IllegalArgumentException error) {
                    throw changed();
                }
                if (bytes.length < 1 || bytes.length > 256 * 1024 || offset + bytes.length > request.byteLength()) {
                    throw changed();
                }
                digest.update(bytes);
                output.write(bytes);
                offset += bytes.length;
            }
            if (!request.sourceDigest().equals(Hex.encodeHexString(digest.digest()))) {
                throw changed();
            }
        }
    }

    // 【補足】ハーネス呼び出しの例外変換。4xx かつ安全な形式のコードならそのまま伝え、それ以外は 503。
    // <T> はジェネリックメソッドの型パラメーター（呼び出し側の戻り値型に合わせて推論される）。
    private <T> T runtimeCall(Supplier<T> call) {
        try {
            return call.get();
        } catch (HarnessHttpFailure error) {
            int status = error.getStatusCode();
            String code = error.getErrorCode();
            if (status >= 400 && status < 500 && code != null && code.matches("[a-z][a-z0-9_]{0,127}")) {
                throw new ManagedAgentException(status, code, "Runtime Skill import was refused.");
            }
            throw unavailable();
        } catch (HarnessFailure error) {
            throw unavailable();
        }
    }

    // 【補足】取り込み要求の検証: owner、operationId と preparationId が正規形の UUID、ソースダイジェストが SHA-256、
    // バイト長が 1 以上かつアーカイブ上限以下、取り込み先メタデータが妥当であること。
    private void validateImport(ManagedRuntimeSkills.ImportRequest input) {
        if (input == null) {
            throw invalid();
        }
        requireOwner(input.owner());
        try {
            if (!UUID.fromString(input.operationId()).toString().equals(input.operationId())
                    || !UUID.fromString(input.preparationId()).toString().equals(input.preparationId())) {
                throw invalid();
            }
        } catch (IllegalArgumentException | NullPointerException error) {
            throw invalid();
        }
        if (input.sourceDigest() == null || !input.sourceDigest().matches("[a-f0-9]{64}")
                || input.byteLength() < 1 || input.byteLength() > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw invalid();
        }
        packages.decodeImportMetadata(metadata(input.target(), input.sourceDigest()));
    }

    // 【補足】パッケージ取り込み用メタデータ（種類 "skill"、取り込み先、ソースダイジェスト、形式バージョン 1）を JSON 文字列にする。
    private String metadata(ManagedExtensionPackages.Target target, String digest) {
        try {
            return json.writeValueAsString(new ManagedExtensionPackages.ImportMetadata("skill", target, digest, 1, null));
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】owner（ランタイムの束縛 ID と世代番号）の形式検証。世代は先頭 0 なしの正の整数で、JS の安全な整数上限以下。
    private static void requireOwner(ManagedRuntimeSkills.Owner owner) {
        if (owner == null || owner.bindingId() == null || !owner.bindingId().matches("[A-Za-z0-9._:-]{1,128}")
                || owner.generation() == null || !owner.generation().matches("[1-9][0-9]{0,15}")
                || Long.parseLong(owner.generation()) > 9_007_199_254_740_991L) {
            throw invalid();
        }
    }

    private static Map<String, Object> ownerMap(ManagedRuntimeSkills.Owner owner) {
        return Map.of("bindingId", owner.bindingId(), "generation", owner.generation());
    }

    // 【補足】このサービスで使うエラー応答の生成関数（400 入力不正 / 409 取り込み元の変化 / 503 利用不可）。
    private static ManagedAgentException invalid() { return new ManagedAgentException(400, "invalid_request", "Invalid Runtime Skill import."); }
    private static ManagedAgentException changed() { return new ManagedAgentException(409, "source_changed", "The Runtime Skill source or owner changed."); }
    private static ManagedAgentException unavailable() { return new ManagedAgentException(503, "runtime_skill_import_unavailable", "Runtime Skill import is unavailable."); }
}
