package com.alibaba.qwen.code.managedagent.contracts.extensions;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 管理対象の拡張機能パッケージ（skills / commands / agents / context /
// mcp / hooks / settings をまとめたもの）に関する定数とデータ型（record）を集めたクラス。
// API の入出力（JSON）や DB 保存値として、control-plane/.../extensions/ManagedExtensionPackageService、
// adapters/.../extensions/ManagedExtensionArchiveStore などで使われる。
// 多くの record は @JsonAnySetter で未知フィールドを拒否し、@JsonInclude(NON_NULL) で null 項目を出力しない。
public final class ManagedExtensionPackages {
    // 【補足】サイズ上限: アーカイブ 100MiB、マニフェスト 64KiB、設定 8KiB。
    public static final long MAX_ARCHIVE_BYTES = 100L * 1024 * 1024;
    public static final int MAX_MANIFEST_BYTES = 64 * 1024;
    public static final int MAX_SETTINGS_BYTES = 8 * 1024;
    // 【補足】パッケージが含みうる構成要素の種類。
    public static final List<String> COMPONENTS =
            List.of("skills", "commands", "agents", "context", "mcp", "hooks", "settings");

    private ManagedExtensionPackages() { }

    // 【補足】エージェント定義などから参照する「どの拡張機能のどの版か」の固定（pin）。
    // packageRevision と packageDigest で内容を特定し、settingsRevision で設定値の版も固定できる。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Pin(String extensionId, long packageRevision, String packageDigest,
            Long settingsRevision) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension pin field");
        }
    }

    // 【補足】パッケージの対象プラットフォーム（OS と CPU アーキテクチャ）。ネイティブ部分を含む場合に区別する。
    public record Target(String platform, String arch) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension target field");
        }
    }

    // 【補足】コンパイル済みの単独スキルのメタデータ。コンパクトコンストラクタ（引数リストのない
    // コンストラクタ。record の Java 特有の構文）で名前・説明の妥当性とカタログ上のサイズを検証する。
    public record StandaloneSkill(String name, String description, boolean userInvocable, int catalogEntryBytes) {
        public StandaloneSkill {
            if (!AgentDefinitionExtensions.validSkillMetadata(name, description) || catalogEntryBytes <= 0) {
                throw new IllegalArgumentException("Invalid compiled Skill metadata");
            }
        }
    }

    // 【補足】パッケージ内のマニフェスト（パッケージの名前・版・対象・含む構成要素など）。
    // sourceType / sourceRevision は取り込み元の情報で、省略版コンストラクタでは null になる。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Manifest(int schemaVersion, int compilerVersion, String name, String version,
            Target target, List<String> components, String sourceType, String sourceRevision) {
        public Manifest(int schemaVersion, int compilerVersion, String name, String version,
                Target target, List<String> components) {
            this(schemaVersion, compilerVersion, name, version, target, components, null, null);
        }

        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension manifest field");
        }
    }

    // 【補足】カタログに載る 1 パッケージ（pin・マニフェスト・サイズ・取り込み元）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Package(Pin pin, Manifest manifest, long byteLength, SourceOrigin source) {
        public Package(Pin pin, Manifest manifest, long byteLength) { this(pin, manifest, byteLength, null); }
    }

    // 【補足】外部ソース（ManagedExtensionSource.Reference）から取り込んだ場合の出所情報。
    public record SourceOrigin(ManagedExtensionSource.Reference reference, String sourceDigest, String requestDigest) { }

    public record SourceImport(ManagedExtensionSource.Reference reference, Target target) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension source import field");
        }
    }

    // 【補足】ソース取り込みの結果。非同期操作なので operation の state で進捗を表し、
    // 完了（"settled"）したときだけ pin を返す（未完了の段階で未確定の pin を見せない）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SourceImportResult(String operationId, String state, ManagedExtensionSource.Reference reference,
            Operation operation, SourceOrigin source, Pin pin) {
        public SourceImportResult(Operation operation, SourceOrigin source, Pin pin) {
            this(operation.operationId(), operation.state(), source.reference(), operation, source,
                    "settled".equals(operation.state()) ? pin : null);
        }
    }

    // 【補足】利用者自身による公開（セルフサービス）の可否。Catalog の省略版コンストラクタでは両方 false。
    public record SelfService(boolean supported, boolean canPublish) { }

    public record Catalog(boolean supported, List<Package> extensions, SelfService selfService) {
        public Catalog(boolean supported, List<Package> extensions) { this(supported, extensions, new SelfService(false, false)); }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ImportMetadata(String sourceKind, Target target, String sourceDigest, int compilerVersion, String packageName) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension import field");
        }
    }

    // 【補足】拡張機能の設定。値そのもの（秘密情報を含みうる）は返さず、設定済みのキー名だけを返す。
    public record Settings(long settingsRevision, List<String> configuredKeys) {
    }

    // 【補足】設定更新の要求。expectedRevision による楽観的排他制御で、他者の更新との競合を検出する。
    // toString() を上書きして values を "redacted" と表示し、ログに秘密値が出ないようにしている。
    public record SettingsCommand(long expectedRevision, Map<String, String> values) {
        @Override
        public String toString() {
            return "SettingsCommand[expectedRevision=" + expectedRevision + ", values=redacted]";
        }

        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown extension settings field");
        }
    }

    // 【補足】パッケージに対する非同期操作（取り込み・公開など）の状態。
    public record Operation(String operationId, String extensionId, String kind,
            String state, long revision, String packageDigest) {
    }
}
