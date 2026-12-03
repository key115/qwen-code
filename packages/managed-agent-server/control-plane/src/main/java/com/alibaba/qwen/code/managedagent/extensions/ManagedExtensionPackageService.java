package com.alibaba.qwen.code.managedagent.extensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Catalog;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Operation;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Settings;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedSkillCatalogSource;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.binary.Hex;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

// 【補足】このファイルの役割: ワークスペース単位の拡張パッケージ（extension package: スキル・MCP サーバー・
// フック等をまとめた配布単位）のカタログ管理サービス。一覧・取得・公開（publish）・取り込み（import）・
// 外部ソースからの取り込み（source import）・設定値（settings）保存・セッションへの選択の認可を担う。
// 主な呼び出し元:
//   - server/.../api/ManagedExtensionPackageController（パッケージ管理 API）
//   - extensions/ManagedExtensionManagementService（セッションへの適用時の認可）
//   - extensions/ManagedRuntimeSkillImportService（ランタイムスキル取り込み時の preview / importPackage）
//   - server/.../config/runtime/EmbeddedRuntimeBroker（resolvePin() で実体アーカイブを解決）
// 関連: ExtensionPackageRepository（DB）、ExtensionArchives（アーカイブ保存先）、
//   ManagedExtensionSource（外部ソース提供者のプラグイン）、HarnessConnector（アーカイブの検査・コンパイル＝「準備」）。
// 共通の設計:
//   - 変更系操作は冪等性キーから決定的な operationId（"eop_..."）を作り、prepare → アーカイブ保存 → finish の
//     2 段階で記録する（途中で落ちても再送で続きから再開できる）
//   - 外部ソースやハーネスへの呼び出しは DB トランザクションの外で行う（長時間ロックを避けるため）
@Service
public class ManagedExtensionPackageService implements ExtensionPackages {
    private final ExtensionPackageRepository repository;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedAgentSettings properties;
    private final ExtensionArchives archives;
    private final ObjectMapper json;
    // 【補足】harness / sources / skillSources は final でなく、下のセッター注入（@Autowired メソッド）で後から設定される。
    // sourceStaging: 外部ソースのアーカイブを一時ファイルに取得する同時実行数の上限（4）。
    private HarnessConnector harness;
    private Map<String, ManagedExtensionSource> sources = Map.of();
    private List<ManagedSkillCatalogSource> skillSources = List.of();
    private final Semaphore sourceStaging = new Semaphore(4);

    // 【補足】HarnessConnector を @Lazy（遅延プロキシ）で注入する。HarnessConnector 側の構築が
    // このサービスに依存しているため、循環依存（circular dependency）を避ける目的と思われる【推測】。
    @Autowired
    public void configurePreparation(@Lazy HarnessConnector value) { harness = value; }

    // 【補足】外部ソース提供者（ManagedExtensionSource の実装 Bean）を登録する。1 つも無ければ呼ばれない（required = false）。
    // ID の形式と重複を検証し、そのうちスキルカタログも提供できるもの（ManagedSkillCatalogSource）を
    // ID 順（TreeMap で並べ替え）に skillSources として保持する。
    @Autowired(required = false)
    public void configureSources(List<ManagedExtensionSource> providers) {
        Map<String, ManagedExtensionSource> registry = new LinkedHashMap<>();
        for (ManagedExtensionSource source : providers) {
            if (source.id() == null || !source.id().matches("[a-z][a-z0-9-]{0,63}")
                    || registry.putIfAbsent(source.id(), source) != null) {
                throw new IllegalStateException("Invalid or duplicate Managed extension source ID");
            }
        }
        sources = Map.copyOf(registry);
        skillSources = new TreeMap<>(registry).values().stream().filter(ManagedSkillCatalogSource.class::isInstance)
                .map(ManagedSkillCatalogSource.class::cast).toList();
    }

    @Override
    public boolean hasSkillCatalog() { return !skillSources.isEmpty(); }

    // 【補足】既定スキルの自動インストールが可能か: 機能有効・セルフサービス可・ワークスペースの OPERATOR 以上・
    // 許可された操作者（allowedActors に含まれる、または "*"）であること。
    @Override
    public boolean defaultImportsSupported(String tenant, String actor, String workspace) {
        if (!supported() || !selfServiceSupported()) {
            return false;
        }
        WorkspaceAccess access = workspaces.accessOf(tenant, actor, workspace);
        return access.atLeast(WorkspaceAccess.OPERATOR)
                && (properties.getExtensions().getAllowedActors().contains(actor)
                        || properties.getExtensions().getAllowedActors().contains("*"));
    }

    public List<ManagedSkillCatalogSource.Entry> skillCatalog(String tenant, String actor, String workspace, String requestId) {
        return skillCatalog(context(tenant, actor, workspace, requestId));
    }

    // 【補足】全スキルソースからスキルカタログを集める。
    //   - DB トランザクション内での呼び出しは禁止（外部呼び出しでロックを長く握らないため）
    //   - 各ソースの呼び出し前後で期限（deadline、context() で 120 秒）を確認
    //   - 合計 256 件まで。参照の提供者 ID・種類・重複・名前/説明の長さ・対象プラットフォームを検証し、
    //     1 件でも不正ならカタログ全体を 409 extension_source_invalid とする
    private List<ManagedSkillCatalogSource.Entry> skillCatalog(ManagedExtensionSource.Context context) {
        requireAccess(context.tenantId(), context.actorId(), context.workspaceId(), false);
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Business skill discovery must run outside Managed SQL transactions");
        }
        var entries = new ArrayList<ManagedSkillCatalogSource.Entry>();
        var seen = new HashSet<ManagedExtensionSource.Reference>();
        try {
            for (var source : skillSources) {
                context.checkDeadline();
                var page = source.catalog(context);
                context.checkDeadline();
                if (page == null || page.size() > 256 - entries.size()) {
                    throw invalidSkillCatalog();
                }
                for (var entry : page) {
                    if (entry == null || entry.reference() == null || !source.id().equals(entry.reference().providerId())
                            || !"skill".equals(entry.reference().kind()) || !seen.add(entry.reference())
                            || entry.name() == null || entry.name().isBlank() || entry.name().length() > 128
                            || entry.description() == null || entry.description().length() > 4096 || !validTarget(entry.target())) {
                        throw invalidSkillCatalog();
                    }
                    entries.add(entry);
                }
            }
        } catch (ManagedExtensionSource.Failure error) {
            throw sourceFailure(error);
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "Skill discovery is unavailable.", error);
        }
        return List.copyOf(entries);
    }

    // 【補足】カタログのうち preinstall（既定でインストール）指定のスキルを取り込み、そのピン一覧を返す。
    // セッション作成時に既定スキルを準備するために使われる【推測】。最大 32 件・重複なし。
    // 冪等性キーにはコマンド内容の SHA-256 を使うので、同じスキルは何度呼んでも同じ操作になる。
    @Override
    public List<Pin> defaultSkillPins(String tenant, String actor, String workspace, String requestId) {
        var context = context(tenant, actor, workspace, requestId);
        var defaults = skillCatalog(context).stream().filter(ManagedSkillCatalogSource.Entry::preinstall).toList();
        if (defaults.size() > 32 || defaults.stream().map(entry -> List.of(entry.reference().providerId(),
                entry.reference().resourceId())).distinct().count() != defaults.size()) {
            throw invalidSkillCatalog();
        }
        var pins = new ArrayList<Pin>();
        try {
            for (var entry : defaults) {
                context.checkDeadline();
                var command = new ManagedExtensionPackages.SourceImport(entry.reference(), entry.target());
                pins.add(importSource(tenant, actor, workspace, DigestUtils.sha256Hex(encode(command)), command, context, true).pin());
            }
            context.checkDeadline();
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "Default Skills could not be installed.", error);
        }
        return List.copyOf(pins);
    }

    private static ManagedAgentException invalidSkillCatalog() {
        return new ManagedAgentException(409, "extension_source_invalid", "The Skill catalog contains invalid or conflicting entries.");
    }

    public ManagedExtensionPackageService(ExtensionPackageRepository repository,
            ManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties,
            ExtensionArchives archives, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.repository = repository;
        this.workspaces = workspaces;
        this.properties = properties;
        this.archives = archives;
        this.json = json;
    }
    // 【補足】ワークスペースのパッケージ一覧。外部ソース由来で見えなくなった（404）ものは除外し、
    // 機能の有効状態とセルフサービス可否を添えて返す。
    public Catalog list(String tenant, String actor, String workspace) {
        requireAccess(tenant, actor, workspace, false);
        var packages = repository.list(tenant, workspace).stream().filter(entry -> visible(tenant, actor, workspace, entry)).toList();
        boolean supported = selfServiceSupported();
        return new Catalog(properties.getExtensions().isEnabled() && archives.configured(), packages,
                new ManagedExtensionPackages.SelfService(supported, supported && canPublish(tenant, actor, workspace)));
    }

    public boolean supported() { return properties.getExtensions().isEnabled() && archives.configured(); }

    // 【補足】パッケージを一覧に出してよいか。ソース側で 404 なら非表示、その他のエラーはそのまま投げる。
    private boolean visible(String tenant, String actor, String workspace, Package entry) {
        try {
            authorizeSource(tenant, actor, workspace, entry);
            return true;
        } catch (ManagedAgentException error) {
            if (error.getStatus() == 404) {
                return false;
            }
            throw error;
        }
    }

    // 【補足】外部ソース由来のパッケージなら、ソース提供者に問い合わせて今もアクセス可能か、参照が変わっていないかを確認する。
    private void authorizeSource(String tenant, String actor, String workspace, Package entry) {
        if (entry.source() != null) {
            var resolved = resolveSource(context(tenant, actor, workspace, UUID.randomUUID().toString()), entry.source().reference());
            if (!entry.source().reference().equals(resolved.reference())) {
                throw new ManagedAgentException(409, "extension_source_changed", "The saved source identity has changed.");
            }
        }
    }

    // 【補足】外部ソース呼び出し用のコンテキスト（テナント・操作者・ワークスペース・要求 ID・期限 120 秒後）。
    private ManagedExtensionSource.Context context(String tenant, String actor, String workspace, String requestId) {
        return new ManagedExtensionSource.Context(tenant, actor, workspace, requestId, Instant.now().plusSeconds(120));
    }

    // 【補足】外部ソースの参照（提供者 ID・種類・リソース ID・リビジョン）を解決し、取得用のアーカイブ ID を得る。
    // 提供者が返した参照が要求と 1 項目でも違えば 409（すり替え防止）。期待ダイジェストがあれば形式を検証する。
    private ManagedExtensionSource.Resolved resolveSource(ManagedExtensionSource.Context context, ManagedExtensionSource.Reference reference) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Business extension sources must be resolved outside Managed SQL transactions");
        }
        var provider = sources.get(reference.providerId());
        if (provider == null) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source provider is unavailable.");
        }
        try {
            context.checkDeadline();
            var result = provider.resolve(context, reference);
            context.checkDeadline();
            if (result == null || result.reference() == null || result.archiveId() == null || result.archiveId().isBlank()
                    || !reference.providerId().equals(result.reference().providerId())
                    || !reference.kind().equals(result.reference().kind()) || !reference.resourceId().equals(result.reference().resourceId())
                    || !reference.revision().equals(result.reference().revision())) {
                throw new ManagedAgentException(409, "extension_source_invalid", "The extension source returned a different reference.");
            }
            if (result.expectedDigest() != null) {
                requireDigest(result.expectedDigest());
            }
            return result;
        } catch (ManagedExtensionSource.Failure error) {
            throw sourceFailure(error);
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source is unavailable.", error);
        }
    }

    // 【補足】ソース提供者の失敗理由を API エラーに変換する（switch 式: Java 14+ の値を返す switch）。
    private static ManagedAgentException sourceFailure(ManagedExtensionSource.Failure error) {
        return switch (error.reason()) {
            case NOT_FOUND -> new ManagedAgentException(404, "extension_package_not_found", "Extension package was not found.", error);
            case UNAVAILABLE -> new ManagedAgentException(503, "extension_source_unavailable", "The extension source is unavailable.", error);
            case INVALID_SOURCE -> new ManagedAgentException(409, "extension_source_invalid", "The extension source archive is invalid.", error);
        };
    }

    // 【補足】外部ソースからパッケージを取り込む公開 API。冪等性キーを検証して内部版に委譲する。
    public ManagedExtensionPackages.SourceImportResult importSource(String tenant, String actor, String workspace,
            String key, ManagedExtensionPackages.SourceImport command) throws IOException {
        ManagedAgentService.validateIdempotencyKey(key);
        return importSource(tenant, actor, workspace, key, command,
                context(tenant, actor, workspace, operationId(tenant, actor, workspace, "source-import", key)), false);
    }

    // 【補足】外部ソース取り込みの本体。手順:
    //   1. 実行権限とコマンド形式を検証（ダイジェストはダミー "0"*64 で形式だけ確認）
    //   2. operationId を算出し、取り込み要求を DB に記録（prepareSourceImport）。既に完了済みならその結果を返す
    //   3. ソースを解決し、同時実行枠を確保して一時ファイルへ 64KiB ずつダウンロード。
    //      期限・100MiB 上限を確認しながら SHA-256 を計算し、期待ダイジェストと照合
    //   4. ハーネスにパッケージの準備（preparePackage: 検査・コンパイル）を依頼し、マニフェストと対象プラットフォームを検証
    //   5. 拡張 ID はソースの識別情報から決定的に生成（同じソースの更新は同じ ID になる）。
    //      既存パッケージと名前空間（マニフェスト名）が違えば 409
    //   6. preparePublish → アーカイブ保存（archives.put）→ finishPublish で公開を確定
    // finally で一時ファイル削除と同時実行枠の返却を必ず行う。
    private ManagedExtensionPackages.SourceImportResult importSource(String tenant, String actor, String workspace,
            String key, ManagedExtensionPackages.SourceImport command, ManagedExtensionSource.Context context, boolean sessionDefault) throws IOException {
        requireExecutionAccess(tenant, actor, workspace);
        if (command == null || command.reference() == null || command.target() == null) {
            throw invalid();
        }
        decodeImportMetadata(encode(new ManagedExtensionPackages.ImportMetadata(command.reference().kind(), command.target(), "0".repeat(64), 1, null)));
        String requestDigest = DigestUtils.sha256Hex(encode(command));
        String operationId = operationId(tenant, actor, workspace, sessionDefault ? "skill-default" : "source-import", key);
        repository.prepareSourceImport(tenant, actor, workspace, operationId, requestDigest, command,
                write -> requireAccess(tenant, actor, workspace, write));
        Operation recorded = repository.findOperation(tenant, actor, workspace, operationId, requestDigest,
                write -> requireAccess(tenant, actor, workspace, write));
        if (recorded != null && "settled".equals(recorded.state())) {
            return sourceResult(tenant, workspace, recorded);
        }
        requireSelfService();
        var resolved = resolveSource(context, command.reference());
        if (!sourceStaging.tryAcquire()) {
            throw new ManagedAgentException(503, "extension_staging_busy", "Extension source staging is busy.");
        }
        Path temporary = null;
        try {
            temporary = Files.createTempFile("managed-extension-source-", ".archive");
            var hash = DigestUtils.getSha256Digest();
            long length = 0;
            try (var source = sources.get(resolved.reference().providerId()).open(context, resolved);
                    var output = Files.newOutputStream(temporary)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = source.read(buffer)) != -1) {
                    context.checkDeadline();
                    length += count;
                    if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                        throw new ManagedAgentException(413, "extension_package_too_large", "Extension source exceeds 100 MiB.");
                    }
                    hash.update(buffer, 0, count);
                    output.write(buffer, 0, count);
                }
                context.checkDeadline();
            } catch (IOException error) {
                throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source archive cannot be read.", error);
            }
            String sourceDigest = Hex.encodeHexString(hash.digest());
            if (length == 0 || resolved.expectedDigest() != null && !resolved.expectedDigest().equals(sourceDigest)) {
                throw new ManagedAgentException(409, "extension_source_changed", "The source archive does not match its revision.");
            }
            var input = decodeImportMetadata(encode(new ManagedExtensionPackages.ImportMetadata(
                    resolved.reference().kind(), command.target(), sourceDigest, 1, null)));
            try (var source = Files.newInputStream(temporary);
                    var prepared = prepareCall(() -> harness.preparePackage(envelope(tenant, actor, workspace, input), source))) {
                JsonNode descriptor = json.valueToTree(prepared.descriptor());
                String digest = descriptor.path("packageDigest").asText();
                requireDigest(digest);
                var manifest = decodeManifest(Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(json.writeValueAsBytes(descriptor.get("manifest"))));
                if (!command.target().equals(manifest.target())) {
                    throw new ManagedAgentException(409, "package_target_mismatch", "Prepared package target differs.");
                }
                var reference = resolved.reference();
                String id = "ext_" + UUID.nameUUIDFromBytes(ManagedSchemaKeys.key("source", tenant, workspace,
                        reference.providerId(), reference.kind(), reference.resourceId()).getBytes(StandardCharsets.UTF_8));
                var previous = repository.findLatestCatalogPackage(tenant, workspace, id);
                if (previous.isPresent() && !previous.get().manifest().name().equals(manifest.name())) {
                    throw new ManagedAgentException(409, "extension_namespace_conflict", "An update must retain the package namespace.");
                }
                var origin = new SourceOrigin(reference, sourceDigest, requestDigest);
                var skill = standaloneSkill(descriptor, reference.kind(), manifest);
                if (sessionDefault && skill == null) {
                    throw new ManagedAgentException(409, "extension_skill_unavailable", "The Harness must provide compiled default Skill metadata.");
                }
                var operation = repository.preparePublish(tenant, actor, workspace, previous.isPresent() ? id : null, id,
                        digest, operationId, requestDigest, encode(manifest), origin, skill, sessionDefault,
                        write -> requireAccess(tenant, actor, workspace, write));
                if (!"settled".equals(operation.state())) {
                    long bytes = archives.put(tenant, workspace, operation.packageDigest(), prepared.archive());
                    operation = repository.finishPublish(tenant, actor, workspace, id, operation.packageDigest(), operationId,
                            bytes, operation, write -> requireAccess(tenant, actor, workspace, write));
                }
                return sourceResult(tenant, workspace, operation);
            }
        } catch (ManagedExtensionSource.Failure error) {
            throw sourceFailure(error);
        } finally {
            try {
                if (temporary != null) {
                    Files.deleteIfExists(temporary);
                }
            } finally {
                sourceStaging.release();
            }
        }
    }

    // 【補足】ソース取り込み操作の受領状態を返す。まだ公開操作が記録されていなければ "pending"。
    public ManagedExtensionPackages.SourceImportResult sourceReceipt(String tenant, String actor, String workspace, String operationId) {
        var command = repository.sourceImport(tenant, actor, workspace, operationId,
                write -> requireAccess(tenant, actor, workspace, write));
        var operation = repository.findOperation(tenant, actor, workspace, operationId, DigestUtils.sha256Hex(encode(command)),
                write -> requireAccess(tenant, actor, workspace, write));
        return operation == null ? new ManagedExtensionPackages.SourceImportResult(operationId, "pending", command.reference(), null, null, null)
                : sourceResult(tenant, workspace, operation);
    }

    public ManagedExtensionPackages.SourceImportResult lookupSourceImport(String tenant, String actor, String workspace, String key) {
        ManagedAgentService.validateIdempotencyKey(key);
        return sourceReceipt(tenant, actor, workspace, operationId(tenant, actor, workspace, "source-import", key));
    }

    private ManagedExtensionPackages.SourceImportResult sourceResult(String tenant, String workspace, Operation operation) {
        Package saved = repository.publication(tenant, workspace, operation);
        if (saved.source() == null) {
            throw missing();
        }
        return new ManagedExtensionPackages.SourceImportResult(operation, saved.source(), saved.pin());
    }

    // 【補足】この操作者がワークスペースにパッケージを公開できるか（OPERATOR 以上・機能有効・許可された操作者）。
    public boolean canPublish(String tenant, String actor, String workspace) {
        return workspaces.accessOf(tenant, actor, workspace).atLeast(WorkspaceAccess.OPERATOR)
                && properties.getExtensions().isEnabled() && archives.configured()
                && (properties.getExtensions().getAllowedActors().contains(actor)
                || properties.getExtensions().getAllowedActors().contains("*"));
    }

    // 【補足】ハーネスの準備結果に含まれる「単体スキル」情報を取り出して検証する。無ければ null。
    // スキル種別のソースのみ許され、スキル名は "マニフェスト名:" で始まる必要がある（名前空間の衝突防止）。
    private static ManagedExtensionPackages.StandaloneSkill standaloneSkill(JsonNode descriptor, String kind, Manifest manifest) {
        JsonNode skill = descriptor.get("standaloneSkill");
        if (skill == null) {
            return null;
        }
        if (!"skill".equals(kind) || !skill.path("name").isTextual() || !skill.path("description").isTextual()
                || !skill.path("name").asText().startsWith(manifest.name() + ":") || !skill.path("userInvocable").isBoolean()
                || !skill.path("catalogEntryBytes").isIntegralNumber() || !skill.path("catalogEntryBytes").canConvertToInt()) {
            throw invalidSkillCatalog();
        }
        try {
            return new ManagedExtensionPackages.StandaloneSkill(skill.get("name").textValue(), skill.get("description").textValue(),
                    skill.get("userInvocable").booleanValue(), skill.get("catalogEntryBytes").intValue());
        } catch (IllegalArgumentException error) {
            throw invalidSkillCatalog();
        }
    }

    // 【補足】対象プラットフォームの検証（OS: linux/darwin、CPU: x64/arm64/any）。
    private static boolean validTarget(ManagedExtensionPackages.Target target) {
        return target != null && target.platform() != null && target.arch() != null
                && Set.of("linux", "darwin").contains(target.platform()) && Set.of("x64", "arm64", "any").contains(target.arch());
    }

    // 【補足】機能フラグ群: 準備（ハーネスでのパッケージ検査）対応 / セルフサービス有効 / ランタイムスキル取り込み有効。
    private boolean supportsPreparation() { return harness != null && harness.supportsPackagePreparation(); }

    public boolean selfServiceSupported() { return properties.getExtensions().isSelfServiceEnabled() && supportsPreparation(); }

    public boolean runtimeSkillImportEnabled() { return selfServiceSupported() && properties.getExtensions().isRuntimeSkillImportEnabled(); }

    private void requireSelfService() {
        if (!selfServiceSupported()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Managed self-service installation is unavailable.");
        }
    }

    // 【補足】取り込みメタデータ（JSON 文字列、16KiB 以下）を解析・検証する。
    // ソース種別（skill/extension/mcp）、コンパイラーバージョン 1、対象プラットフォーム、パッケージ名、ダイジェストを確認。
    public ManagedExtensionPackages.ImportMetadata decodeImportMetadata(String encoded) {
        try {
            if (encoded == null || encoded.length() > 16 * 1024) {
                throw invalid();
            }
            var input = json.readValue(encoded, ManagedExtensionPackages.ImportMetadata.class);
            if (input == null || input.sourceKind() == null || !Set.of("skill", "extension", "mcp").contains(input.sourceKind())
                    || input.compilerVersion() != 1 || !validTarget(input.target())
                    || input.packageName() != null && !input.packageName().matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")) {
                throw invalid();
            }
            requireDigest(input.sourceDigest());
            return input;
        } catch (IOException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    // 【補足】アップロードされたアーカイブ（InputStream）をハーネスで準備してから公開する。
    // extensionId 指定時は既存パッケージの更新（存在しなければ 404）、null なら新規作成。
    public Operation importPackage(String tenant, String actor, String workspace, String extensionId,
            String key, String encodedMetadata, InputStream source, long length) throws IOException {
        requireExecutionAccess(tenant, actor, workspace);
        requireSelfService();
        ManagedAgentService.validateIdempotencyKey(key);
        var input = decodeImportMetadata(encodedMetadata);
        if (extensionId != null) {
            requireId(extensionId);
            if (repository.findLatestCatalogPackage(tenant, workspace, extensionId).isEmpty()) {
                throw missing();
            }
        }
        if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw new ManagedAgentException(413, "payload_too_large", "Extension input exceeds 100 MiB.");
        }
        requirePreparation();
        try (var prepared = prepareCall(() -> harness.preparePackage(envelope(tenant, actor, workspace, input), source))) {
            JsonNode descriptor = json.valueToTree(prepared.descriptor());
            String digest = descriptor.path("packageDigest").asText();
            requireDigest(digest);
            var manifest = decodeManifest(Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(json.writeValueAsBytes(descriptor.get("manifest"))));
            if (!input.target().equals(manifest.target())) {
                throw new ManagedAgentException(409, "package_target_mismatch", "Prepared package target differs.");
            }
            return publish(tenant, actor, workspace, extensionId, digest, key, manifest, prepared.archive(),
                    standaloneSkill(descriptor, input.sourceKind(), manifest));
        }
    }

    // 【補足】保存済みパッケージの中身（ファイル一覧・スキル・MCP サーバー・設定項目）をハーネスに検査させて返す。
    // シンボリックリンクをたどらずに（NOFOLLOW_LINKS）アーカイブを開き、検査結果のマニフェストが保存済みのものと
    // 一致するかを確認する（不一致なら 409）。
    public JsonNode inspection(String tenant, String actor, String workspace, Pin pin) throws IOException {
        requireExecutionAccess(tenant, actor, workspace);
        requirePreparation();
        Package saved = get(tenant, actor, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
        var input = new ManagedExtensionPackages.ImportMetadata("extension", saved.manifest().target(), pin.packageDigest(), 1, null);
        try (var lease = archive(tenant, actor, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
                var source = Files.newInputStream(lease.path(), LinkOption.NOFOLLOW_LINKS)) {
            JsonNode result = json.valueToTree(prepareCall(() -> harness.inspectPackage(envelope(tenant, actor, workspace, input), source)));
            if (!result.isObject() || !result.path("files").isArray() || result.path("files").size() > 256
                    || !result.path("fileCount").canConvertToInt() || result.path("fileCount").asInt() < result.path("files").size()
                    || !json.valueToTree(saved.manifest()).equals(result.path("manifest"))
                    || !result.path("skills").isArray() || !result.path("mcpServers").isArray() || !result.path("settings").isArray()) {
                throw new ManagedAgentException(409, "extension_inspection_invalid", "Package inspection could not be verified.");
            }
            return result;
        }
    }

    // 【補足】公開前のアーカイブをハーネスで事前検査する（保存はしない）。ランタイムスキル取り込みの確認画面などで使う。
    public JsonNode preview(String tenant, String actor, String workspace, String encodedMetadata,
            InputStream source, long length) {
        requireExecutionAccess(tenant, actor, workspace);
        requireSelfService();
        var input = decodeImportMetadata(encodedMetadata);
        requirePreparation();
        if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw new ManagedAgentException(413, "payload_too_large", "Extension input exceeds 100 MiB.");
        }
        JsonNode result = json.valueToTree(prepareCall(() -> harness.previewPackage(envelope(tenant, actor, workspace, input), source)));
        if (!result.isObject() || !result.path("files").isArray() || result.path("files").size() > 256
                || !result.path("skills").isArray() || !result.path("mcpServers").isArray() || !result.path("settings").isArray()) {
            throw new ManagedAgentException(409, "extension_inspection_invalid", "Package preview could not be verified.");
        }
        return result;
    }

    // 【補足】ハーネスに渡す要求の封筒（envelope）。操作者 ID は SHA-256 にしてから渡す。
    private Map<String, Object> envelope(String tenant, String actor, String workspace, ManagedExtensionPackages.ImportMetadata input) {
        return Map.of("tenantId", tenant, "workspaceId", workspace, "actorKey", DigestUtils.sha256Hex(actor),
                "input", json.convertValue(input, json.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
    }

    private void requirePreparation() {
        if (!supportsPreparation()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Managed package preparation is unavailable.");
        }
    }

    // 【補足】ハーネス呼び出しの例外変換（4xx かつ安全な形式のコードはそのまま、それ以外は 503）。
    private <T> T prepareCall(Supplier<T> call) {
        try {
            return call.get();
        } catch (HarnessHttpFailure error) {
            int status = error.getStatusCode();
            String code = error.getErrorCode();
            if (status >= 400 && status < 500 && code != null && code.matches("[a-z][a-z0-9_]{0,127}")) {
                throw new ManagedAgentException(status, code, "Managed package preparation was refused.");
            }
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Managed package preparation is unavailable.");
        } catch (HarnessFailure error) {
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Managed package preparation is unavailable.");
        }
    }

    public void requireExecutionAccess(String tenant, String actor, String workspace) {
        requireAccess(tenant, actor, workspace, true);
    }

    // 【補足】パッケージ選択の確認（事前認可なし版）。
    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins) {
        requireSelection(tenant, actor, workspace, pins, null);
    }

    // 【補足】事前認可済みの選択内容を凍結したもの。Selection インターフェースを実装し、呼び出し側には中身を見せない。
    // 有効期限（deadline）は認可から 120 秒。
    private record AuthorizedSelection(String tenant, String actor, String workspace, List<Pin> pins,
            List<Package> packages, List<ManagedExtensionPackages.StandaloneSkill> standaloneSkills, Instant deadline) implements Selection { }

    // 【補足】セッションに適用するパッケージ選択を認可する。外部ソース由来のものはソースに再確認し、
    // 単体スキル情報も集めて AuthorizedSelection として返す。
    // ManagedExtensionManagementService.submit() などから、外部呼び出しを伴う認可を先に済ませるために使われる。
    public Selection authorizeSelection(String tenant, String actor, String workspace, List<Pin> pins) {
        var saved = selection(tenant, actor, workspace, pins);
        var skills = new ArrayList<ManagedExtensionPackages.StandaloneSkill>();
        for (Package entry : saved) {
            authorizeSource(tenant, actor, workspace, entry);
            var skill = repository.standaloneSkill(tenant, workspace, entry.pin());
            if (skill != null) {
                skills.add(skill);
            }
        }
        return new AuthorizedSelection(tenant, actor, workspace, List.copyOf(pins), saved, List.copyOf(skills), Instant.now().plusSeconds(120));
    }

    // 【補足】選択を受け入れる直前の確認（DB トランザクション内から呼ばれる想定【推測】）。
    //   - 事前認可（authorization）が同じテナント・操作者・ワークスペース・ピン・パッケージ内容で、期限内なら OK
    //   - 事前認可が無くても、外部ソース由来のパッケージを含まなければ OK
    //   - それ以外（認可後に内容が変わった、期限切れ、ソース由来なのに未認可）は 409 extension_selection_changed
    // instanceof のパターンマッチ（authorization instanceof AuthorizedSelection frozen）は Java 16+ の構文。
    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins, Selection authorization) {
        var saved = selection(tenant, actor, workspace, pins);
        if (authorization instanceof AuthorizedSelection frozen && tenant.equals(frozen.tenant()) && actor.equals(frozen.actor())
                && workspace.equals(frozen.workspace()) && pins.equals(frozen.pins()) && saved.equals(frozen.packages())
                && Instant.now().isBefore(frozen.deadline())) {
            return;
        }
        if (authorization != null || saved.stream().anyMatch(entry -> entry.source() != null)) {
            throw new ManagedAgentException(409, "extension_selection_changed", "Authorize the complete extension selection before admission.");
        }
    }

    // 【補足】ピン一覧を検証（最大 32 件、null なし、拡張 ID の重複なし）し、対応する保存済みパッケージを取得する。
    // 設定リビジョンが指定されていれば、その設定が存在することも確認する。
    private List<Package> selection(String tenant, String actor, String workspace, List<Pin> pins) {
        requireExecutionAccess(tenant, actor, workspace);
        if (pins == null || pins.size() > 32 || pins.stream().anyMatch(Objects::isNull)
                || pins.stream().map(Pin::extensionId).distinct().count() != pins.size()) {
            throw invalid();
        }
        var saved = new ArrayList<Package>();
        for (Pin pin : pins) {
            saved.add(repository.get(tenant, workspace, pin));
            if (pin.settingsRevision() != null && !repository.hasSettings(tenant, workspace, pin)) {
                throw missing();
            }
        }
        return List.copyOf(saved);
    }

    // 【補足】Base64URL エンコードされたマニフェストを解析・検証する。
    // 先にエンコード後の長さで上限を確認してからデコードする（巨大入力でメモリを消費させないため）。
    // スキーマ/コンパイラーバージョン、名前・バージョン形式、対象プラットフォーム、コンポーネント（重複なし・既知のもの）、
    // ソース種別とソースリビジョン（両方あるか両方無いか、制御文字なし）を検証する。
    public Manifest decodeManifest(String encoded) {
        try {
            if (encoded == null || encoded.length() > ((ManagedExtensionPackages.MAX_MANIFEST_BYTES + 2) / 3) * 4) {
                throw invalid();
            }
            byte[] bytes = Base64.getUrlDecoder().decode(encoded);
            if (bytes.length > ManagedExtensionPackages.MAX_MANIFEST_BYTES) {
                throw invalid();
            }
            Manifest manifest = json.readValue(bytes, Manifest.class);
            if (manifest == null || manifest.schemaVersion() != 1 || manifest.compilerVersion() != 1
                    || manifest.name() == null || !manifest.name().matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
                    || manifest.version() == null || manifest.version().isBlank() || manifest.version().length() > 128
                    || !validTarget(manifest.target())
                    || manifest.components() == null || manifest.components().size() > ManagedExtensionPackages.COMPONENTS.size()
                    || manifest.components().stream().anyMatch(Objects::isNull)
                    || !ManagedExtensionPackages.COMPONENTS.containsAll(manifest.components())
                    || Set.copyOf(manifest.components()).size() != manifest.components().size()
                    || (manifest.sourceType() == null) != (manifest.sourceRevision() == null)
                    || manifest.sourceType() != null && (!Set.of("git", "github-release", "npm", "directory", "archive",
                            "archive-url", "link", "snapshot").contains(manifest.sourceType())
                    || manifest.sourceRevision().isBlank() || manifest.sourceRevision().length() > 256
                    || manifest.sourceRevision().chars().anyMatch(Character::isISOControl))) {
                throw invalid();
            }
            return manifest;
        } catch (IOException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    // 【補足】準備済みアーカイブをそのまま公開する公開 API（単体スキル情報なし）。
    public Operation publish(String tenant, String actor, String workspace, String extensionId,
            String digest, String idempotencyKey, Manifest manifest, InputStream archive) throws IOException {
        return publish(tenant, actor, workspace, extensionId, digest, idempotencyKey, manifest, archive, null);
    }

    // 【補足】公開の本体。手順:
    //   1. 冪等性キー・ダイジェストを検証。更新（extensionId あり）の場合は既存パッケージを確認し、
    //      外部ソース由来なら 409（ソース取り込み経由で更新する必要がある）、名前空間が違えば 409
    //   2. operationId と拡張 ID（新規なら operationId から決定的に生成）を決める
    //   3. preparePublish で公開を記録。既に完了済み（settled）なら結果を返す（冪等）
    //   4. アーカイブを保存し、finishPublish で確定
    private Operation publish(String tenant, String actor, String workspace, String extensionId,
            String digest, String idempotencyKey, Manifest manifest, InputStream archive,
            ManagedExtensionPackages.StandaloneSkill skill) throws IOException {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireDigest(digest);
        if (extensionId != null) {
            requireExecutionAccess(tenant, actor, workspace);
            Package previous = repository.findLatestCatalogPackage(tenant, workspace, extensionId)
                    .orElseThrow(ManagedExtensionPackageService::missing);
            if (previous.source() != null) {
                throw new ManagedAgentException(409, "extension_source_conflict", "Source-bound extensions require a source import.");
            }
            if (!previous.manifest().name().equals(manifest.name())) {
                throw new ManagedAgentException(409, "extension_namespace_conflict", "An update must retain the package namespace.");
            }
        }
        String operationId = operationId(tenant, actor, workspace, "publish", idempotencyKey);
        String id = extensionId == null ? "ext_" + UUID.nameUUIDFromBytes(operationId.getBytes(StandardCharsets.UTF_8)) : extensionId;
        requireId(id);
        String encodedManifest = encode(manifest);
        String requestDigest = DigestUtils.sha256Hex(encode(List.of(id, digest, manifest)));
        Operation operation = repository.preparePublish(tenant, actor, workspace, extensionId, id, digest,
                operationId, requestDigest, encodedManifest, null, skill, false, write -> requireAccess(tenant, actor, workspace, write));
        if ("settled".equals(operation.state())) {
            return operation;
        }
        long length = archives.put(tenant, workspace, digest, archive);
        return repository.finishPublish(tenant, actor, workspace, id, digest, operationId, length, operation,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    // 【補足】操作 ID で公開/設定/ソース取り込み操作の状態を照会する。lookup() は冪等性キーと種類から操作 ID を算出して照会する。
    public Operation operation(String tenant, String actor, String workspace, String operationId) {
        return repository.operation(tenant, actor, workspace, operationId,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    public Operation lookup(String tenant, String actor, String workspace, String kind, String key) {
        ManagedAgentService.validateIdempotencyKey(key);
        if (kind == null || !Set.of("publish", "settings", "source-import").contains(kind)) {
            throw invalid();
        }
        return operation(tenant, actor, workspace, operationId(tenant, actor, workspace, kind, key));
    }

    // 【補足】特定リビジョン・ダイジェストのパッケージを取得する（読み取り権限とソース側の認可を確認）。
    public Package get(String tenant, String actor, String workspace, String extensionId, long revision, String digest) {
        requireAccess(tenant, actor, workspace, false);
        Package saved = repository.get(tenant, workspace, new Pin(extensionId, revision, digest, null));
        authorizeSource(tenant, actor, workspace, saved);
        return saved;
    }

    // 【補足】パッケージのアーカイブ実体を、保存先で整合性（ダイジェスト・長さ）を検証したうえで取得する。
    public ExtensionArchives.Archive archive(String tenant, String actor, String workspace, String extensionId, long revision,
            String digest) throws IOException {
        Package saved = get(tenant, actor, workspace, extensionId, revision, digest);
        return archives.verify(tenant, workspace, digest, saved.byteLength());
    }

    // 【補足】パッケージの設定値（環境変数のようなキー/値）を取得する。
    public Settings settings(String tenant, String actor, String workspace, String extensionId) {
        authorizeExtension(tenant, actor, workspace, extensionId);
        return repository.settings(tenant, actor, workspace, extensionId,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    // 【補足】パッケージの設定値を保存する（冪等）。キーは識別子形式、最大 128 件、シリアライズ後 8KiB 以下。
    // TreeMap でキー順に並べてからエンコードし、同じ内容なら同じバイト列になるようにしている。
    // expectedRevision は楽観的ロック（他の人の更新と衝突したら失敗させる仕組み）用の期待リビジョン。
    public Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String idempotencyKey, SettingsCommand command) {
        requireAccess(tenant, actor, workspace, true);
        authorizeExtension(tenant, actor, workspace, extensionId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireId(extensionId);
        if (command == null || command.expectedRevision() < 0 || command.expectedRevision() >= 9_007_199_254_740_991L
                || command.values() == null || command.values().size() > 128
                || command.values().entrySet().stream().anyMatch(entry -> entry.getKey() == null
                        || !entry.getKey().matches("[A-Za-z_][A-Za-z0-9_]{0,127}") || entry.getValue() == null)) {
            throw invalid();
        }
        byte[] plaintext = encode(new TreeMap<>(command.values())).getBytes(StandardCharsets.UTF_8);
        if (plaintext.length > ManagedExtensionPackages.MAX_SETTINGS_BYTES) {
            throw new ManagedAgentException(413, "extension_settings_too_large",
                    "Extension settings exceed 8 KiB.");
        }
        String operationId = operationId(tenant, actor, workspace, "settings", idempotencyKey);
        String requestDigest = DigestUtils.sha256Hex(encode(List.of(extensionId, command.expectedRevision())));
        return repository.saveSettings(tenant, actor, workspace, extensionId, operationId, requestDigest, command, plaintext,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    // 【補足】パッケージ単位の操作前の確認（読み取り権限・最新パッケージの存在・ソース側の認可）。
    private void authorizeExtension(String tenant, String actor, String workspace, String extensionId) {
        requireAccess(tenant, actor, workspace, false);
        Package saved = repository.findLatestCatalogPackage(tenant, workspace, extensionId)
                .orElseThrow(ManagedExtensionPackageService::missing);
        authorizeSource(tenant, actor, workspace, saved);
    }

    // 【補足】ピンから、実行環境に配布するためのパッケージ・検証済みアーカイブ・設定値を解決する。
    // 権限確認をしないのは、呼び出し元（EmbeddedRuntimeBroker 等）が既に認可済みのセッション構成を扱うため【推測】。
    public ResolvedPackage resolvePin(String tenant, String workspace, Pin pin) throws IOException {
        Package saved = repository.get(tenant, workspace, pin);
        Map<String, String> settings = pin.settingsRevision() == null ? Map.of()
                : repository.settingsValues(tenant, workspace, pin.extensionId(), pin.settingsRevision());
        return new ResolvedPackage(saved, archives.verify(tenant, workspace, pin.packageDigest(), saved.byteLength()), settings);
    }

    // 【補足】ワークスペースの権限確認。読めなければ 404（存在を隠す）。write=true なら、OPERATOR 以上・
    // 拡張機能有効・アーカイブ保存先設定済み・許可された操作者であることを要求し、満たさなければ 403。
    private void requireAccess(String tenant, String actor, String workspace, boolean write) {
        WorkspaceAccess access = workspaces.accessOf(tenant, actor, workspace);
        if (!access.canRead()) {
            throw missing();
        }
        if (write && (!access.atLeast(WorkspaceAccess.OPERATOR)
                || !properties.getExtensions().isEnabled() || !archives.configured()
                || !(properties.getExtensions().getAllowedActors().contains(actor)
                || properties.getExtensions().getAllowedActors().contains("*")))) {
            throw new ManagedAgentException(403, "extension_management_forbidden",
                    "Extension management requires a Workspace operator and deployment permission.");
        }
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new IllegalStateException("Cannot encode extension record", error);
        }
    }

    // 【補足】冪等性キー等から決定的な操作 ID（"eop_" + キー）を作る。同じ入力なら必ず同じ ID になる。
    private static String operationId(String tenant, String actor, String workspace, String kind, String key) {
        return "eop_" + ManagedSchemaKeys.key(tenant, actor, workspace, kind, key);
    }

    private static void requireId(String id) {
        if (id == null || !id.matches("ext_[a-f0-9-]{36}")) {
            throw invalid();
        }
    }

    private static void requireDigest(String digest) {
        if (digest == null || !digest.matches("[a-f0-9]{64}")) {
            throw invalid();
        }
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid extension package request.");
    }

    private static ManagedAgentException missing() {
        return new ManagedAgentException(404, "extension_package_not_found", "Extension package was not found.");
    }
}
