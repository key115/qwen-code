package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactAccess;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ToolResultResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpRange;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: エージェントのツール実行で生成された成果物（artifact: ファイル出力など）の
// メタデータ取得・一覧（ページング）・本体バイト列のダウンロードを提供するサービス。
// 呼び出し元: server/.../api/ManagedArtifactController
//   （GET .../items/{itemId}/tool-result、.../artifacts、.../artifacts/{artifactId}、.../artifacts/{artifactId}/content、
//    および Web Shell 向けの POST .../tool-results/get、.../artifacts/get、.../artifacts/query、.../workspaces/artifacts/query）。
// 主な関連クラス:
//   - ManagedToolResultStore: ツール結果と artifact 記述子（descriptor）の DB 側の保存先
//   - ManagedArtifactReader: 実バイト列の保存先（オブジェクトストレージ等）からの読み出し・可用性判定
//   - ManagedArtifactPolicy: 「元のバイト列を読んでよいか」の認可判定
// 認可の考え方: メタデータは「セッションを読める人」なら見られるが、本体（content）は policy.readOriginal() が
// true の人だけが読める。可否は ArtifactAccess.canReadContent として応答に含める。
@Service
public class ManagedArtifactService {
    // 【補足】RANGE_LIMIT: Range リクエスト 1 回で返せる最大バイト数（1 MiB）。
    // ARTIFACT_ID: artifact ID の形式（"artifact_" + SHA-256 の 16 進 64 文字）。カーソル検証に使う。
    // RANGE: "bytes=開始-終了" 形式の単一範囲だけを許す正規表現。
    // readers: 同時に実行できる本体読み出し数を制限するセマフォ（Semaphore: 同時実行数を数える仕組み）。
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Logger LOG = LoggerFactory.getLogger(ManagedArtifactService.class);
    private static final int RANGE_LIMIT = 1024 * 1024;
    private static final Pattern ARTIFACT_ID = Pattern.compile("artifact_[0-9a-f]{64}");
    private static final Pattern RANGE = Pattern.compile("^bytes=([0-9]*)-([0-9]*)$");
    private final ManagedAgentService sessions;
    private final ManagedToolResultStore results;
    private final ManagedArtifactReader reader;
    private final ManagedArtifactPolicy policy;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedAgentSettings.Artifacts settings;
    private final Semaphore readers;

    public ManagedArtifactService(ManagedAgentService sessions, ManagedToolResultStore results,
            ManagedArtifactReader reader, ManagedArtifactPolicy policy, ManagedAgentSettings properties,
            ManagedWorkspaceRegistry workspaces) {
        this.sessions = sessions;
        this.results = results;
        this.reader = reader;
        this.policy = policy;
        this.workspaces = workspaces;
        this.settings = properties.getArtifacts();
        if (settings.getMaxConcurrentReads() < 1 || settings.getReadTimeout() == null
                || settings.getReadTimeout().isNegative() || settings.getReadTimeout().isZero()) {
            throw new IllegalArgumentException("Artifact reader limits must be positive");
        }
        readers = new Semaphore(settings.getMaxConcurrentReads());
    }

    // 【補足】1 つのツール結果（itemId）と、それが参照する全 artifact の表示用情報を返す。
    //   1. セッションの閲覧可否を確認
    //   2. ツール結果を取得し、deepCopy() で複製（後で書き換えるため、ストア側のオブジェクトを汚さない）
    //   3. 参照されている artifact を全部取得（1 つでも欠けていれば 404）
    //   4. 本体を読む権限（sessionRead）と、各 artifact の可用性（availability: 保存先に実体があるか）を一括取得
    //   5. 結果 JSON 内の各 artifact 参照に availability などを上書きマージ（setAll）
    //   6. 1 つでも本体を読めるなら canRead=true
    public ToolResultResponse result(TenantContext tenant, String sessionId, String itemId) {
        SessionRecord session = session(tenant, sessionId);
        var result = results.findResult(tenant.tenantId(), sessionId, itemId)
                .orElseThrow(ManagedArtifactService::notFound).deepCopy();
        List<Artifact> artifacts = new ArrayList<>();
        for (var reference : result.path("artifacts")) {
            artifacts.add(results.findArtifact(tenant.tenantId(), sessionId,
                    reference.path("id").asText()).orElseThrow(ManagedArtifactService::notFound));
        }
        boolean sessionRead = !artifacts.isEmpty() && policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                session.workspace().getWorkspaceId(), session.sessionId());
        var availability = reader.availability(artifacts);
        boolean canRead = false;
        for (int index = 0; index < artifacts.size(); index++) {
            var artifact = artifacts.get(index);
            var view = view(artifact, availability.get(artifact.descriptor().path("id").asText()), sessionRead);
            ((ObjectNode) result.path("artifacts").get(index)).setAll((ObjectNode) view.artifact());
            canRead |= view.access().canReadContent();
        }
        return new ToolResultResponse(result, new ArtifactAccess(canRead));
    }

    public ArtifactResponse artifact(TenantContext tenant, String sessionId, String artifactId) {
        return view(tenant, session(tenant, sessionId), stored(tenant, sessionId, artifactId));
    }

    // 【補足】セッション内の artifact をカーソル方式（cursor-based pagination）で一覧する。
    // カーソルは JSON を Base64URL エンコードした不透明な文字列で、中身は
    //   {v:1, tenant, session, watermark, before, id}
    //   - watermark: 1 ページ目取得時点の最大シーケンス。以降のページでも同じ基準で読むことで、
    //     途中で新しい artifact が増えてもページがずれないようにする
    //   - before / id: 前ページ最後の要素の作成シーケンスと ID（ここより前から続きを読む）
    // カーソルの tenant/session が現在のリクエストと一致しない、形式不正などはすべて 400 invalid_cursor。
    // これにより他テナント・他セッションのカーソル流用を防ぐ。
    // 【補足】一覧中に可用性 false のものがあった場合 session() を再度呼ぶのは、セッションが削除中になり
    // 実体が消えた可能性があるため、その場合は 404 にする意図【推測】。
    public WebShellPage<ArtifactResponse> page(TenantContext tenant, String sessionId,
            String cursor, int limit) {
        SessionRecord session = session(tenant, sessionId);
        if (limit < 1 || limit > 100) {
            throw badRequest("invalid_limit", "Limit must be between 1 and 100.");
        }
        Long watermark = null;
        Long before = null;
        String beforeId = null;
        if (StringUtils.isNotBlank(cursor)) {
            try {
                if (cursor.length() > 2048) {
                    throw new IllegalArgumentException();
                }
                var decoded = JSON.readTree(Base64.getUrlDecoder().decode(cursor));
                if (decoded.size() != 6 || decoded.path("v").asInt() != 1
                        || !tenant.tenantId().equals(decoded.path("tenant").asText())
                        || !sessionId.equals(decoded.path("session").asText())
                        || !decoded.path("watermark").canConvertToLong()
                        || !decoded.path("before").canConvertToLong()
                        || !ARTIFACT_ID.matcher(decoded.path("id").asText()).matches()) {
                    throw new IllegalArgumentException();
                }
                watermark = decoded.path("watermark").longValue();
                before = decoded.path("before").longValue();
                beforeId = decoded.path("id").asText();
                if (watermark < 0 || before < 0 || before > watermark) {
                    throw new IllegalArgumentException();
                }
            } catch (IOException | IllegalArgumentException error) {
                throw badRequest("invalid_cursor", "Artifact cursor is invalid.");
            }
        }
        var page = results.listArtifacts(tenant.tenantId(), sessionId, watermark, before, beforeId, limit);
        String next = null;
        if (page.hasMore()) {
            var last = page.artifacts().getLast();
            var position = JSON.createObjectNode().put("v", 1).put("tenant", tenant.tenantId())
                    .put("session", sessionId).put("watermark", page.watermark())
                    .put("before", last.creationSequence()).put("id", last.descriptor().path("id").asText());
            next = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    position.toString().getBytes(StandardCharsets.UTF_8));
        }
        boolean sessionRead = !page.artifacts().isEmpty()
                && policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                        session.workspace().getWorkspaceId(), session.sessionId());
        var availability = reader.availability(page.artifacts());
        if (availability.containsValue(false)) {
            session(tenant, sessionId);
        }
        return new WebShellPage<>(page.artifacts().stream().map(a -> view(a,
                availability.get(a.descriptor().path("id").asText()), sessionRead)).toList(), next, page.hasMore());
    }

    // 【補足】ワークスペース単位（複数セッションにまたがる）で artifact を一覧する。page() のワークスペース版。
    // セッション単位と異なる点:
    //   - 権限確認は workspaces.canRead()（ワークスペースを読めるか）。読めなければ存在を隠して 404
    //   - カーソルに actor（操作者）と workspace を含め、他人のカーソルを流用できないようにする
    //   - 本体読み出し権限は artifact の出どころのセッションごとに判定し、computeIfAbsent でキャッシュして
    //     同じセッションについて何度も policy を呼ばないようにしている
    public WebShellPage<ArtifactResponse> workspacePage(TenantContext tenant, String workspaceId,
            String cursor, int limit) {
        String actor = tenant.requireActorId();
        if (!workspaces.canRead(tenant.tenantId(), actor, workspaceId)) {
            throw workspaceNotFound();
        }
        if (!settings.isEnabled() || !reader.supported()) {
            throw notFound();
        }
        if (limit < 1 || limit > 100) {
            throw badRequest("invalid_limit", "Limit must be between 1 and 100.");
        }
        Long watermark = null;
        Long before = null;
        if (StringUtils.isNotBlank(cursor)) {
            try {
                if (cursor.length() > 2048) {
                    throw new IllegalArgumentException();
                }
                var decoded = JSON.readTree(Base64.getUrlDecoder().decode(cursor));
                if (decoded.size() != 6 || decoded.path("v").asInt() != 1
                        || !tenant.tenantId().equals(decoded.path("tenant").asText())
                        || !actor.equals(decoded.path("actor").asText())
                        || !workspaceId.equals(decoded.path("workspace").asText())
                        || !decoded.path("watermark").canConvertToLong()
                        || !decoded.path("before").canConvertToLong()) {
                    throw new IllegalArgumentException();
                }
                watermark = decoded.path("watermark").longValue();
                before = decoded.path("before").longValue();
                if (watermark < 0 || before < 0 || before > watermark) {
                    throw new IllegalArgumentException();
                }
            } catch (IOException | IllegalArgumentException error) {
                throw badRequest("invalid_cursor", "Workspace artifact cursor is invalid.");
            }
        }
        var page = results.listWorkspaceArtifacts(tenant.tenantId(),
                ManagedWorkspaceRegistry.actorKey(tenant.tenantId(), actor), workspaceId,
                watermark, before, limit);
        String next = null;
        if (page.hasMore()) {
            var position = JSON.createObjectNode().put("v", 1).put("tenant", tenant.tenantId())
                    .put("actor", actor).put("workspace", workspaceId)
                    .put("watermark", page.watermark()).put("before", page.lastId());
            next = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    position.toString().getBytes(StandardCharsets.UTF_8));
        }
        Map<String, Boolean> sessionRead = new HashMap<>();
        for (Artifact artifact : page.artifacts()) {
            sessionRead.computeIfAbsent(artifact.source().sessionId(),
                    session -> policy.readOriginal(tenant.tenantId(), actor, workspaceId, session));
        }
        var availability = reader.availability(page.artifacts());
        if (availability.containsValue(false)
                && !workspaces.canRead(tenant.tenantId(), actor, workspaceId)) {
            throw workspaceNotFound();
        }
        return new WebShellPage<>(page.artifacts().stream().map(a -> view(a,
                availability.get(a.descriptor().path("id").asText()),
                sessionRead.get(a.source().sessionId()))).toList(), next, page.hasMore());
    }

    // 【補足】単一 artifact の表示用情報を作る。実体が無ければ、元セッションがまだ読めるかを再確認する
    // （削除中なら session() が 404 を投げる）。
    private ArtifactResponse view(TenantContext tenant, SessionRecord session, Artifact artifact) {
        boolean available = reader.available(artifact);
        if (!available) {
            session(tenant, artifact.source().sessionId());
        }
        return view(artifact, available, policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                session.workspace().getWorkspaceId(), session.sessionId()));
    }

    // 【補足】記述子を複製して availability（"available"/"unavailable"）を付け、
    // 本体を読めるのは「実体がある」かつ「読む権限がある」ときだけ、という ArtifactAccess を添える。
    private static ArtifactResponse view(Artifact artifact, boolean available, boolean sessionRead) {
        var descriptor = (ObjectNode) artifact.descriptor().deepCopy();
        descriptor.put("availability", available ? "available" : "unavailable");
        return new ArtifactResponse(descriptor, new ArtifactAccess(available && sessionRead));
    }

    // 【補足】artifact 系 API 共通の前提チェック。操作者 ID 必須・セッション閲覧可・機能有効・
    // リーダーが対応・ワークスペース割り当て済み・削除中でないこと。どれかを満たさなければ 404 で存在を隠す。
    private SessionRecord session(TenantContext tenant, String sessionId) {
        tenant.requireActorId();
        SessionRecord session = sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId);
        if (!settings.isEnabled() || !reader.supported() || session.workspace() == null
                || "DELETING".equals(session.status())) {
            throw notFound();
        }
        return session;
    }

    private Artifact stored(TenantContext tenant, String sessionId, String artifactId) {
        return results.findArtifact(tenant.tenantId(), sessionId, artifactId)
                .orElseThrow(ManagedArtifactService::notFound);
    }

    // 【補足】本体読み出しの前提: 読む権限があり、かつ保存先に実体があること。実体が無ければ 503。
    private void requireContent(TenantContext tenant, Artifact artifact) {
        requireContentAccess(tenant, artifact);
        if (!reader.available(artifact)) {
            session(tenant, artifact.source().sessionId());
            throw unavailable();
        }
    }

    // 【補足】本体を読む権限の確認。artifact の出どころのワークスペースが現在のセッションのものと
    // 一致しない場合は 404、ポリシーで拒否されたら 403。ストリーミング中にも guard から定期的に呼ばれる。
    private void requireContentAccess(TenantContext tenant, Artifact artifact) {
        var source = artifact.source();
        SessionRecord session = session(tenant, source.sessionId());
        if (!source.workspaceId().equals(session.workspace().getWorkspaceId())) {
            throw notFound();
        }
        if (!policy.readOriginal(tenant.tenantId(), tenant.actorId(), source.workspaceId(), source.sessionId())) {
            throw new ManagedAgentException(403, "artifact_content_forbidden",
                    "The current actor cannot read original artifact bytes.");
        }
    }

    // 【補足】artifact 本体のダウンロード（HTTP の Range / If-Match / If-Range に対応）。手順:
    //   1. セッション・artifact の存在と本体を読む権限を確認
    //   2. revision（固定リビジョン）が必須で、記述子のリビジョンと一致しなければ 404
    //   3. ETag は SHA-256 をダブルクォートで囲んだもの。If-Match が一致しなければ 412、
    //      If-Range が一致しなければ Range を無視して全体を返す（HTTP 仕様どおり）
    //   4. select() で Range を解釈。範囲外（416）なら Content-Range: bytes */size を付けて返す
    //   5. セマフォで同時読み出し数を制限。上限なら 429 + Retry-After: 1
    //   6. reader.lease() で実体を一時的に確保（読み出し中に削除されないようにする【推測】）し、
    //      部分取得は readRange()、全体は 64KiB ずつストリーミングで書き出す
    //   7. 読み出し中は guard で「タイムアウト超過」と「権限の再検証」を行い、lease.check() で確保の有効性も確認
    // outcome 変数は監査ログ（artifact_read ...）用で、denied → rejected → interrupted → completed と進む。
    // finally で必ずセマフォを返却し、ログを出す。
    public void content(TenantContext tenant, String sessionId, String artifactId, String revision,
            String range, String ifMatch, String ifRange, HttpServletResponse response) throws IOException {
        boolean acquired = false;
        long sent = 0;
        String outcome = "denied";
        try {
            session(tenant, sessionId);
            Artifact artifact = stored(tenant, sessionId, artifactId);
            requireContent(tenant, artifact);
            outcome = "rejected";
            if (StringUtils.isBlank(revision)) {
                throw badRequest("revision_required", "A fixed revision is required.");
            }
            var descriptor = artifact.descriptor();
            if (!revision.equals(descriptor.path("revision").asText())) {
                throw notFound();
            }
            String etag = "\"" + descriptor.path("sha256").asText() + "\"";
            if (ifMatch != null && !matches(ifMatch, etag)) {
                throw new ManagedAgentException(412, "artifact_revision_mismatch",
                        "The artifact validator does not match.");
            }
            if (ifRange != null && !etag.equals(ifRange.trim())) {
                range = null;
            }
            long size = descriptor.path("byte_length").longValue();
            Selection selection;
            try {
                selection = select(range, size);
            } catch (ManagedAgentException error) {
                if (error.getStatus() == 416) {
                    response.setHeader("Content-Range", "bytes */" + size);
                }
                throw error;
            }
            if (!readers.tryAcquire()) {
                response.setHeader("Retry-After", "1");
                throw new ManagedAgentException(429, "artifact_read_limit",
                        "The artifact reader limit has been reached.");
            }
            acquired = true;
            outcome = "interrupted";
            long started = System.nanoTime();
            long timeout = settings.getReadTimeout().toNanos();
            long revalidation = settings.getReadRevalidationInterval()
                    .toNanos();
            try (var lease = reader.lease(artifact)) {
                // Access was verified before streaming; re-verify at most once
                // per revalidation window instead of on every chunk. MIN_VALUE,
                // not 0: nanoTime may be negative, and the first guard call must
                // always re-verify.
                // アクセス権はストリーミング開始前に確認している。チャンクごとに検査せず、再検証期間ごとに
                // 最大1回確認する。nanoTime は負になり得るため、初回のガードで必ず再検証するよう初期値には
                // 0 ではなく MIN_VALUE を使う。
                long[] nextAccessCheck = {Long.MIN_VALUE};
                Runnable guard = () -> {
                    long now = System.nanoTime();
                    if (now - started > timeout) {
                        throw unavailable();
                    }
                    if (now >= nextAccessCheck[0]) {
                        requireContentAccess(tenant, artifact);
                        nextAccessCheck[0] = now + revalidation;
                    }
                };
                if (selection.partial()) {
                    byte[] bytes = reader.readRange(artifact, selection.offset(), (int) selection.length(), lease, guard);
                    lease.check();
                    guard.run();
                    headers(response, artifact, etag, selection, size);
                    response.getOutputStream().write(bytes);
                    sent = bytes.length;
                } else {
                    try (var input = reader.open(artifact, lease, guard)) {
                        byte[] buffer = new byte[64 * 1024];
                        int count = input.read(buffer);
                        lease.check();
                        guard.run();
                        headers(response, artifact, etag, selection, size);
                        response.flushBuffer();
                        while (count != -1) {
                            lease.check();
                            guard.run();
                            response.getOutputStream().write(buffer, 0, count);
                            sent += count;
                            count = input.read(buffer);
                        }
                    }
                }
            // 【補足】読み出し中の失敗処理:
            //   - 既にレスポンスを送り始めている（committed）ならステータスを変えられないので、IOException にして
            //     接続を切る（Connection: close と組み合わせ、クライアントに不完全なダウンロードと分かるようにする）
            //   - セッション終了・読み出し期限切れの場合は、セッションが読めるかを再確認してから 503
            //   - その他の API 例外はそのまま、それ以外の実行時例外は 503
            } catch (RuntimeException error) {
                if (response.isCommitted()) {
                    throw new IOException("Artifact stream interrupted", error);
                }
                if (error instanceof ManagedAgentException api) {
                    if ("tool_output_session_retired".equals(api.getCode())
                            || "tool_output_read_expired".equals(api.getCode())) {
                        session(tenant, sessionId);
                        throw unavailable();
                    }
                    throw api;
                }
                throw unavailable();
            }
            outcome = "completed";
        } finally {
            if (acquired) {
                readers.release();
            }
            LOG.info("artifact_read tenant={} actor={} session={} artifact={} outcome={} bytes={}",
                    tenant.tenantId(), tenant.actorId(), sessionId, artifactId, outcome, sent);
        }
    }

    // 【補足】ダウンロード応答のヘッダーを設定する。206（部分）/200（全体）、ETag、Range 対応表明、
    // キャッシュ禁止（private, no-store）、MIME スニッフィング禁止（nosniff）、添付ファイルとして保存させる
    // Content-Disposition、内容のハッシュ（Repr-Digest: SHA-256 を Base64 化）など。
    private static void headers(HttpServletResponse response, Artifact artifact, String etag,
            Selection selection, long size) {
        response.setStatus(selection.partial() ? 206 : 200);
        response.setContentType("application/octet-stream");
        response.setContentLengthLong(selection.length());
        if (!selection.partial()) {
            // End committed download failures without waiting for the keep-alive timeout.
            // レスポンスの送信開始後にダウンロードが失敗したら、keep-alive のタイムアウトを待たずに終了
            // する。
            response.setHeader("Connection", "close");
        }
        response.setHeader("ETag", etag);
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cache-Control", "private, no-store, no-transform");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Disposition", "attachment; filename=\""
                + artifact.streamId() + ".bin\"");
        response.setHeader("Repr-Digest", "sha-256=:" + Base64.getEncoder().encodeToString(
                HexFormat.of().parseHex(artifact.descriptor().path("sha256").asText())) + ":");
        if (selection.partial()) {
            response.setHeader("Content-Range", "bytes " + selection.offset() + "-"
                    + (selection.offset() + selection.length() - 1) + "/" + size);
        }
    }

    // 【補足】返すバイト範囲（開始位置・長さ・部分取得かどうか）。record は Java 16+ の不変データクラス。
    record Selection(long offset, long length, boolean partial) { }

    // 【補足】Range ヘッダーを解釈する。Range なしなら全体。複数範囲（カンマ区切り）は非対応で 400。
    // 自前の正規表現で厳密な形式を先に検証してから Spring の HttpRange で解析する（下の英語コメント参照）。
    // 例: size=1000 で "bytes=-100" → 末尾 100 バイト（900〜999）、"bytes=500-" → 500〜999。
    // 範囲が実体と重ならなければ 416、1 MiB 超なら 400。
    static Selection select(String range, long size) {
        if (range == null) {
            return new Selection(0, size, false);
        }
        if (range.contains(",")) {
            throw badRequest("unsupported_range", "Only one byte range is supported.");
        }
        String value = range.trim();
        // HttpRange also accepts signs and whitespace inside the range.
        // HttpRange 自体は範囲指定内の符号や空白も受け入れる。
        var matcher = RANGE.matcher(value);
        if (!matcher.matches() || matcher.group(1).isEmpty() && matcher.group(2).isEmpty()) {
            throw badRequest("invalid_range", "Invalid byte range.");
        }
        HttpRange parsed;
        try {
            parsed = HttpRange.parseRanges(value).getFirst();
        } catch (IllegalArgumentException error) {
            throw badRequest("invalid_range", "Invalid byte range.");
        }
        long start = parsed.getRangeStart(size);
        long end = parsed.getRangeEnd(size);
        if (size == 0 || start >= size || end < start) {
            throw new ManagedAgentException(416, "range_not_satisfiable",
                    "The range does not intersect this representation.");
        }
        long length = end - start + 1;
        if (length > RANGE_LIMIT) {
            throw badRequest("range_too_large", "A range may contain at most 1048576 bytes.");
        }
        return new Selection(start, length, true);
    }

    // 【補足】If-Match の値（カンマ区切りの ETag 列、または "*"）に etag が含まれるか判定する。
    static boolean matches(String condition, String etag) {
        for (String candidate : condition.split(",")) {
            if ("*".equals(candidate.trim()) || etag.equals(candidate.trim())) {
                return true;
            }
        }
        return false;
    }

    private static ManagedAgentException badRequest(String code, String message) {
        return new ManagedAgentException(400, code, message);
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "artifact_not_found", "The resource was not found.");
    }

    private static ManagedAgentException workspaceNotFound() {
        return new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "artifact_unavailable", "Artifact content is unavailable.");
    }
}
