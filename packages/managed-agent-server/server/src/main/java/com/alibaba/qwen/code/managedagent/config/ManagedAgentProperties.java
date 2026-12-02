package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import jakarta.annotation.PostConstruct;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.Setter;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.NestedConfigurationProperty;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.convert.DurationUnit;
import org.springframework.boot.web.server.Ssl;
import org.springframework.context.EnvironmentAware;
import org.springframework.core.env.Environment;

import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

@ConfigurationProperties("qwen.managed-agent")
@Getter
@Setter
public class ManagedAgentProperties
        implements EnvironmentAware,
                ManagedAgentSettings {
    private static final Logger LOG = LoggerFactory.getLogger(
            ManagedAgentProperties.class);

    // The keys the Harness reads from its environment file, which both of
    // its readers must take the same way. NONE: the configuration metadata
    // would otherwise list the constant as a setting, under the class's
    // @Getter.
    //
    // 日本語
    // Harness が環境ファイルから読むキー。
    // 2 種類の読み取り側で解釈を一致させる。NONE を
    // 指定しないと、クラスの @Getter により、
    // この定数が設定項目として構成メタデータに載ってしまう。
    @Getter(AccessLevel.NONE)
    private static final Set<String> STRICT_HARNESS_KEYS = Set.of("QWEN_SERVER_TOKEN",
            "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", "QWEN_MANAGED_RUNTIME_BROKER_URL",
            "QWEN_MANAGED_RUNTIME_BROKER_TOKEN");
    // `-` stays last, where it is literal inside the character class.
    //
    // 日本語
    // `-` は文字クラスの末尾に置き、リテラルとして扱う。
    private static final String CREDENTIAL_PUNCTUATION = "._:/+=-";
    private static final Pattern PLAIN_CREDENTIAL =
            Pattern.compile("[A-Za-z0-9" + CREDENTIAL_PUNCTUATION + "]*");
    // A URL may also bracket an IPv6 literal; both readers take `[` and `]`
    // literally in a value.
    //
    // 日本語
    // URL 中の IPv6 アドレスは角括弧で囲める。どちらの読み取り側も、
    // 値に含まれる `[` と `]` は文字どおりに解釈する。
    private static final String BROKER_URL_KEY = "QWEN_MANAGED_RUNTIME_BROKER_URL";
    private static final Pattern PLAIN_URL =
            Pattern.compile("[A-Za-z0-9\\[\\]" + CREDENTIAL_PUNCTUATION + "]*");

    private final Harness harness = new Harness();
    private final SessionStore sessionStore = new SessionStore();
    private final ClientFiles clientFiles = new ClientFiles();
    private final Memory memory = new Memory();
    private final ToolPublication toolPublication = new ToolPublication();
    private final SessionResources sessionResources = new SessionResources();
    private final SessionResourceGc sessionResourceGc = new SessionResourceGc();
    private final ObjectStorage objectStorage = new ObjectStorage();
    private final Artifacts artifacts = new Artifacts();
    private final Extensions extensions = new Extensions();
    private final ManagedExtensions managedExtensions = new ManagedExtensions();
    private final Dispatch dispatch = new Dispatch();
    private final Events events = new Events();
    private final RuntimeBroker runtimeBroker = new RuntimeBroker();
    private final Auth auth = new Auth();
    private final InternalServer internalServer = new InternalServer();
    private final Automation automation = new Automation();
    private final Channels channels = new Channels();
    private final EventTransport eventTransport = new EventTransport();
    private String agentRevision = "1";
    private boolean sideQueriesEnabled;
    // The tool profiles a stored AgentDefinition may select (D8c-1).
    // hosted-workspace-files/2 joins only after the #13166 glob rollout.
    //
    // 日本語
    // 保存済みの AgentDefinition で選べるツールプロファイル（D8c-1）。
    // hosted-workspace-files/2 の追加は #13166 の glob 対応を展開した後とする。
    private List<String> definitionToolProfiles =
            List.of("hosted-workspace-files/1");
    private List<String> definitionModels = List.of();
    private List<ModelOption> modelCatalog = List.of();
    private List<String> modelConfigBaseUrls = List.of();
    private String trustedActorHeader = "";
    // The account the server runs as; preflight checks file access as it.
    //
    // 日本語
    // サーバーを実行するアカウント。事前チェックではこのアカウントとしてファイルアクセスを確認する。
    private String serviceUser = "";
    // Validation may run more than once; the file is read only the first time.
    //
    // 日本語
    // 検証を複数回行う場合も、ファイルは初回だけ読み取る。
    @Getter(AccessLevel.NONE)
    @Setter(AccessLevel.NONE)
    private boolean harnessCredentialsApplied;
    @Getter(AccessLevel.NONE)
    @Setter(AccessLevel.NONE)
    private String harnessBrokerUrl = "";
    // Null on a plain `new`; the sweep then falls back to magnitude bands.
    //
    // 日本語
    // 通常の `new` では null。この場合は値の大きさを基準に判定する。
    @Getter(AccessLevel.NONE)
    private Environment environment;

    @Getter
    @Setter
    public static class Memory {
        private boolean enabled;
        private String endpoint;
        private String apiKey;
    }

    @Override
    public boolean isMemoryEnabled() {
        return memory.isEnabled();
    }

    public boolean admitsPublicChildAgents() {
        // D5′: public children ride the parent's Workspace on a session-scoped
        // worker, so the durable local-process arm and the SSH arm (the same
        // capability expression sshFiles uses) both admit them. CSI resident
        // stays excluded structurally: these provisioner arms never match a
        // resident Workspace, and isPublicShell refuses its files-only
        // profile — there is no resident admission gate.
        //
        // 日本語
        // D5′：公開の子セッションは、セッション単位のワーカーで親の
        // Workspace を使う。永続的なローカルプロセス構成と SSH
        // 構成の両方で受け入れる。SSH の機能条件は sshFiles と同じ。
        // CSI 常駐構成は構造上対象外である。これらのプロビジョナーは常駐
        // Workspace に一致せず、isPublicShell もその
        // ファイル専用プロファイルを拒否するため、常駐構成用の受け付け条件は設けない。
        return harness.isWorkspaceChildAgentsEnabled() && harness.isWorkspaceShellEnabled()
                && "session".equals(runtimeBroker.getBoundSessionIsolationClass())
                && (runtimeBroker.isDurableLocalProcess()
                        && RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                || RuntimeProviderKinds.SSH_PROCESS.equals(runtimeBroker.getProvisioner())
                        && !runtimeBroker.getSsh().getNodes().isEmpty()
                        && "session".equals(runtimeBroker.getIsolationClass()));
    }

    public void setModelCatalog(List<ModelOption> modelCatalog) {
        this.modelCatalog = List.copyOf(modelCatalog);
    }

    @Getter
    @Setter
    public static class ModelOption
            implements ManagedAgentSettings
                    .ModelOption {
        private String modelId;
        private String label;
    }

    public void setServiceUser(String serviceUser) {
        this.serviceUser = serviceUser == null ? "" : serviceUser.strip();
    }

    @Override
    public void setEnvironment(Environment environment) {
        this.environment = environment;
    }

    /** Runs the startup validation without a Spring context. （Spring コンテキストなしで起動時の検証を行う。） */
    public void validateForPreflight() {
        applyHarnessCredentialsFile();
        validateRuntimeProvider();
        validateWorkspaceFiles();
    }

    // The Harness's own environment file is the one copy of the shared
    // credentials. Its values reach this configuration only, never this
    // process's environment, which Runtime workers would inherit.
    //
    // 日本語
    // 共有認証情報を置くのは Harness 自身の環境ファイルだけである。
    // 値はこの設定にだけ取り込み、Runtime ワーカーに
    // 継承されるこのプロセスの環境変数には入れない。
    private void applyHarnessCredentialsFile() {
        String file = harness.getCredentialsFile();
        if (!harness.isEnabled() || harnessCredentialsApplied || StringUtils.isBlank(file)) {
            return;
        }
        if (StringUtils.isNotBlank(harness.getToken()) || StringUtils.isNotBlank(harness.getCapabilityDigest())) {
            throw new IllegalStateException("Configure the Hosted Harness token and capability digest either in"
                    + " harness.credentials-file or directly, not both");
        }
        Map<String, String> values = readHarnessEnvironmentFile(file);
        String token = credential(values, "QWEN_SERVER_TOKEN", file);
        String digest = credential(values, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", file);
        // The Harness takes an empty value as set, and then refuses to start
        // without the other half of the pair.
        //
        // 日本語
        // Harness は空の値も設定済みとみなす。
        // ペアのもう一方がない場合は起動を拒否する。
        for (String key : List.of(BROKER_URL_KEY, "QWEN_MANAGED_RUNTIME_BROKER_TOKEN")) {
            if ("".equals(values.get(key))) {
                throw new IllegalStateException("Hosted Harness credentials file " + file + " sets " + key
                        + " to an empty value, which the Hosted Harness refuses; set it or remove the line");
            }
        }
        // Optional: a text-only deployment has no Broker to share a token with.
        //
        // 日本語
        // テキスト専用のデプロイにはトークンを共有する Broker がないため、省略できる。
        String brokerToken = values.get("QWEN_MANAGED_RUNTIME_BROKER_TOKEN");
        boolean sharesBrokerToken = StringUtils.isNotBlank(brokerToken);
        // The Harness takes the URL and token together or not at all.
        //
        // 日本語
        // Harness に URL とトークンを渡す場合は両方を指定し、使わない場合は両方を省略する。
        if (sharesBrokerToken != StringUtils.isNotBlank(values.get(BROKER_URL_KEY))) {
            throw new IllegalStateException("Set QWEN_MANAGED_RUNTIME_BROKER_URL and"
                    + " QWEN_MANAGED_RUNTIME_BROKER_TOKEN together in harness.credentials-file, or neither");
        }
        if (sharesBrokerToken && StringUtils.isNotBlank(runtimeBroker.getToken())) {
            throw new IllegalStateException("Configure the Runtime Broker token either in"
                    + " harness.credentials-file or directly, not both");
        }
        harness.setToken(token);
        harness.setCapabilityDigest(digest);
        if (sharesBrokerToken) {
            runtimeBroker.setToken(brokerToken);
        }
        harnessBrokerUrl = values.getOrDefault(BROKER_URL_KEY, "");
        harnessCredentialsApplied = true;
    }

    /** Whether startup validation has bound the credentials from the Harness credentials file. （起動時の検証で、Harness の認証情報ファイルから認証情報をバインドしたかどうか。） */
    public boolean harnessCredentialsApplied() {
        return harnessCredentialsApplied;
    }

    /** The Broker URL the Harness credentials file gives the Harness, or empty; read with the credentials. （Harness の認証情報ファイルが Harness に渡す Broker URL。指定がなければ空。認証情報と一緒に読み取る。） */
    public String harnessBrokerUrl() {
        return harnessBrokerUrl;
    }

    // systemd and a shell `source` both read this file for the Harness, so
    // accept only lines both read the way this parser does and refuse the
    // rest, instead of silently taking a different value.
    //
    // 日本語
    // Harness のこのファイルは systemd とシェルの
    // `source` の両方で読む。解釈の違いで別の値を暗黙に使うことを防ぐため、
    // 両者がこのパーサーと同じ値として読む行だけを許可し、ほかは拒否する。
    private static Map<String, String> readHarnessEnvironmentFile(String file) {
        String[] lines;
        try {
            lines = Files.readString(Path.of(file), StandardCharsets.UTF_8).split("\n", -1);
        } catch (IOException | RuntimeException error) {
            throw new IllegalStateException("Hosted Harness credentials file " + file + " cannot be read ("
                    + error.getClass().getSimpleName() + ")");
        }
        Map<String, String> values = new LinkedHashMap<>();
        for (int index = 0; index < lines.length; index++) {
            // A shell keeps a carriage return in the value.
            //
            // 日本語
            // シェルは復帰文字を値の一部として保持する。
            if (lines[index].indexOf('\r') >= 0) {
                throw unsupportedCredentialLine(file, index, "a carriage return");
            }
            String line = lines[index].strip();
            if (line.endsWith("\\")) {
                throw unsupportedCredentialLine(file, index, "a line continuation");
            }
            // systemd skips a `;` comment, but a shell refuses it and stops
            // reading the file there, wherever it falls.
            //
            // 日本語
            // systemd は `;` のコメントを読み飛ばすが、
            // シェルではファイルのどこにあってもその行でエラーになり、以後は読み込まれない。
            if (line.startsWith(";")) {
                throw unsupportedCredentialLine(file, index, "a comment starting with `;` instead of `#`");
            }
            int separator = line.indexOf('=');
            if (line.startsWith("#") || separator < 0) {
                continue;
            }
            String key = line.substring(0, separator).strip();
            String value = line.substring(separator + 1);
            // systemd ignores `export KEY=value`, which a shell assigns, and a
            // shell runs `NAME KEY=value` as a command.
            //
            // 日本語
            // systemd は `export KEY=value` を無視するが、シェルは値を
            // 代入する。またシェルは `NAME KEY=value` をコマンドとして実行する。
            if (key.chars().anyMatch(Character::isWhitespace)) {
                throw unsupportedCredentialLine(file, index, "a key that is not a bare variable name");
            }
            boolean strict = STRICT_HARNESS_KEYS.contains(key);
            // A shell runs `KEY = value` or `KEY= value` as a command instead.
            //
            // 日本語
            // シェルは `KEY = value` や `KEY= value` もコマンドとして実行する。
            if (strict && (key.length() != separator || !value.equals(value.stripLeading()))) {
                throw unsupportedCredentialLine(file, index, "whitespace around `=` in " + key);
            }
            value = value.strip();
            char quote = value.isEmpty() ? 0 : value.charAt(0);
            if (quote == '"' && value.indexOf('\\') >= 0) {
                throw unsupportedCredentialLine(file, index, "an escape inside double quotes");
            }
            if (quote == '"' || quote == '\'') {
                int close = value.indexOf(quote, 1);
                if (close < 0) {
                    throw unsupportedCredentialLine(file, index, "an unterminated quote");
                }
                if (close != value.length() - 1) {
                    throw unsupportedCredentialLine(file, index, "text after a closing quote");
                }
                value = value.substring(1, close);
            }
            // Both readers take these characters literally anywhere in a
            // value; a shell gives others, such as `;`, `&` or `~`, meaning.
            //
            // 日本語
            // ここに挙げた文字は、値のどこにあっても両方の読み取り側がリテラルとして扱う。
            // `;`、`&`、`~` など、それ以外にはシェルで特別な意味を持つ文字がある。
            boolean url = BROKER_URL_KEY.equals(key);
            if (strict && !(url ? PLAIN_URL : PLAIN_CREDENTIAL).matcher(value).matches()) {
                throw unsupportedCredentialLine(file, index, "a character other than letters, digits"
                        + (url ? ", `[`, `]`" : "") + " and `" + CREDENTIAL_PUNCTUATION + "` in " + key);
            }
            values.put(key, value);
        }
        return values;
    }

    // Names the line, never its content: the line may hold a credential.
    //
    // 日本語
    // 行には認証情報が含まれ得るので、行だけを特定し、その内容は表示しない。
    private static IllegalStateException unsupportedCredentialLine(String file, int index, String construct) {
        return new IllegalStateException("Hosted Harness credentials file " + file + " line " + (index + 1)
                + " uses " + construct + "; write KEY=value without continuations, escapes, expansions"
                + " or trailing text");
    }

    private static String credential(Map<String, String> values, String key, String file) {
        String value = values.get(key);
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Hosted Harness credentials file " + file + " does not set " + key);
        }
        return value;
    }

    // On a single host the Harness reaches the store routes on this
    // server's loopback listener, and the store scope is the Runtime
    // Broker's workspace identity, so neither needs its own setting.
    //
    // 日本語
    // 単一ホストでは Harness はこのサーバーのループバックリスナーからストア経路に接続し、
    // ストアのスコープには Runtime Broker の
    // ワークスペース識別情報を使う。どちらも個別の設定は不要である。
    private void applySessionStoreDefaults() {
        if (!sessionStore.isEnabled()) {
            return;
        }
        if (StringUtils.isBlank(sessionStore.getBaseUrl()) && environment != null) {
            sessionStore.setBaseUrl(localStoreBaseUrl());
        }
        if (StringUtils.isNotBlank(sessionStore.getWorkspaceId())) {
            return;
        }
        String provisioner = runtimeBroker.getProvisioner();
        if (StringUtils.isNotBlank(runtimeBroker.getWorkspaceId())) {
            sessionStore.setWorkspaceId(runtimeBroker.getWorkspaceId());
        } else if (StringUtils.isNotBlank(runtimeBroker.getWorkspaceCwd())
                && RuntimeProviderKinds.LOCAL_PROCESS.equals(provisioner)) {
            sessionStore.setWorkspaceId(EmbeddedRuntimeBroker.workspaceId(runtimeBroker));
        }
    }

    // The Harness reaches the relay MCP endpoint on this server's internal
    // listener, so the relay URL derives from it the way the store URL does.
    // Enabling the feature with no derivable URL fails the boot rather than
    // answering 503 on every registration with no diagnostic.
    //
    // 日本語
    // Harness はこのサーバーの内部リスナーを通じて中継 MCP
    // エンドポイントに接続するため、中継 URL はストア URL と同様に
    // リスナーから導く。機能を有効にしても URL を決められない場合は、
    // 登録のたびに理由を示さず 503 を返す事態を避けるため、起動を失敗させる。
    private void applyClientFilesDefaults() {
        if (!clientFiles.isEnabled()) {
            return;
        }
        // Range-check the numeric settings at boot: a zero queue-depth would
        // otherwise refuse every admission and silently disable the feature,
        // and a non-positive TTL or payload bound breaks the relay's lifecycle.
        //
        // 日本語
        // 起動時に数値設定の範囲を検証する。キューの深さが 0 ならすべての
        // 登録を拒否して機能を暗黙に無効化してしまい、
        // TTL やペイロード上限が正の値でなければ中継のライフサイクルが成り立たない。
        if (clientFiles.getQueueDepth() < 1) {
            throw new IllegalStateException("client-files.queue-depth must be at least 1");
        }
        if (clientFiles.getMaxPayloadBytes() < 1) {
            throw new IllegalStateException("client-files.max-payload-bytes must be at least 1");
        }
        if (clientFiles.getRequestTtl() == null || clientFiles.getRequestTtl().isNegative()
                || clientFiles.getRequestTtl().isZero()) {
            throw new IllegalStateException("client-files.request-ttl must be positive");
        }
        if (clientFiles.getBindingTtl() == null || clientFiles.getBindingTtl().isNegative()
                || clientFiles.getBindingTtl().isZero()) {
            throw new IllegalStateException("client-files.binding-ttl must be positive");
        }
        if (StringUtils.isBlank(clientFiles.getRelayUrl()) && environment != null) {
            clientFiles.setRelayUrl(localStoreBaseUrl());
        }
        if (StringUtils.isBlank(clientFiles.getRelayUrl())) {
            throw new IllegalStateException("client-files.enabled requires client-files.relay-url"
                    + " (or an internal listener to derive it from)");
        }
    }

    private String localStoreBaseUrl() {
        boolean internal = internalServer.getPort() > 0;
        int port = internal ? internalServer.getPort()
                : environment.getProperty("server.port", Integer.class, 8080);
        String address = internal ? internalServer.getAddress()
                : environment.getProperty("server.address", "");
        // The internal listener is always plaintext; a TLS public listener
        // needs a URL whose certificate the Harness accepts.
        //
        // 日本語
        // 内部リスナーの通信は常に平文。公開リスナーが TLS を使う場合は、
        // Harness が証明書を受け入れられる URL が必要である。
        if (port <= 0 || !internal
                && Ssl.isEnabled(Binder.get(environment).bind("server.ssl", Ssl.class).orElse(null))) {
            return "";
        }
        return switch (address) {
            case "", "0.0.0.0", "::", "127.0.0.1" -> "http://127.0.0.1:" + port;
            case "::1" -> "http://[::1]:" + port;
            default -> "";
        };
    }

    @PostConstruct
    void validateWorkspaceFiles() {
        applySessionStoreDefaults();
        applyClientFilesDefaults();
        applyHarnessCredentialsFile();
        if (environment != null
                && environment.getProperty("qwen.managed-agent.action-parking.enabled", Boolean.class, false)
                && !environment.getProperty("qwen.managed-agent.wake-dispatch.enabled", Boolean.class, false)) {
            throw new IllegalStateException(
                    "qwen.managed-agent.action-parking.enabled requires qwen.managed-agent.wake-dispatch.enabled");
        }
        // The sweep runs first, so a bare milliseconds-style override
        // warns with the unit hint before the range check below fails the
        // boot, and the refusal message itself names the convention.
        //
        // 日本語
        // 単位を調べる処理が先に走るので、従来のミリ秒表記で単位を付けずに
        // 指定した値には、後続の範囲検証で起動が失敗する前に、
        // 単位を案内する警告を出せる。拒否メッセージにも想定する単位を示す。
        warnOnSecondScaleOverrides();
        if (runtimeBroker.getSsh().isEnabled() && (!harness.isWorkspaceFilesEnabled()
                || runtimeBroker.getSsh().getNodes().isEmpty())) {
            throw new IllegalStateException("SSH Runtime requires Workspace files and configured nodes");
        }
        runtimeBroker.getRetention().validate();
        runtimeBroker.getMcpParking().validate();
        long timeout = harness.getApprovalTimeout().toMillis();
        if (timeout < 1000 || timeout > 86400000) {
            throw new IllegalStateException("Hosted approval timeout must be between 1s and 24h;"
                    + " a suffix-less number binds as seconds, so write 300s rather than 300000");
        }
        String mode = harness.getApprovalMode();
        boolean sshFiles = RuntimeProviderKinds.SSH_PROCESS
                .equals(runtimeBroker.getProvisioner())
                && !runtimeBroker.getSsh().getNodes().isEmpty()
                && "session".equals(runtimeBroker.getIsolationClass())
                && "session".equals(runtimeBroker.getBoundSessionIsolationClass());
        if (harness.isWorkspaceShellEnabled()
                && (!harness.isWorkspaceFilesEnabled()
                        || mode == null
                        || !Set.of("default", "auto-edit").contains(mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException("Hosted Workspace Shell requires Workspace files"
                    + " and default or auto-edit approval mode");
        }
        // External foreground Shell (#15512 slice C) is its own switch on top
        // of external files: it never enables the local Shell surface, and it
        // cannot run under yolo because every command must reach approval.
        //
        // 日本語
        // 外部フォアグラウンド Shell（#15512 段階 C）には外部ファイル機能とは
        // 別のスイッチがある。これを有効にしてもローカル Shell の経路は有効にならない。
        // すべてのコマンドを承認に回す必要があるため、yolo では動作させない。
        if (harness.isExternalWorkspaceShellEnabled()
                && (!isExternalWorkspaceFilesConfigured()
                        || !toolPublication.isEnabled()
                        || mode == null
                        || !Set.of("default", "auto-edit").contains(mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException("External Workspace Shell requires configured"
                    + " external-workspace files, tool publication, and default or auto-edit"
                    + " approval mode");
        }
        if (harness.isWorkspaceFilesEnabled()
                && (!harness.isEnabled()
                        || !sessionStore.isEnabled()
                        || !runtimeBroker.isEnabled()
                        || !sshFiles && !isExternalWorkspaceFilesConfigured()
                        && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                        || !WorkspaceExecutionProfile.admitsIsolationClass(runtimeBroker.getIsolationClass())
                        || (runtimeBroker.getWorkspaceMounts().isEmpty()
                                && runtimeBroker.getWorkspaceCreationRoot().isBlank()
                                && !runtimeBroker.isVerifiedWorkspaceRecoveryEnabled()
                                && runtimeBroker.getSsh().getNodes().isEmpty()))
                        || mode == null
                        || !Set.of("yolo", "default", "auto-edit")
                                .contains(
                                        mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException(
                    "Hosted Workspace files require"
                            + " a supported Harness, Session Store and Session-isolated"
                            + " local-process Broker with Workspace mounts or an SSH-only Broker");
        }
        String boundSessionIsolation = runtimeBroker.getBoundSessionIsolationClass();
        if (!"session".equals(boundSessionIsolation) && !"workspace".equals(boundSessionIsolation)) {
            throw new IllegalStateException("Bound-Session isolation must be session or workspace");
        }
        if ("workspace".equals(boundSessionIsolation)
                && !ExternalRuntimeKinds.isWorkspace(runtimeBroker.getProvisioner())
                && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                        || !runtimeBroker.isDurableLocalProcess()
                        || runtimeBroker.isChildWorkspacesEnabled())) {
            throw new IllegalStateException("Workspace-isolated bound Sessions require a"
                    + " durable local-process or external-workspace Broker and cannot"
                    + " combine with child Workspaces");
        }
        // Under Session isolation, which SSH-bound Sessions always use, a
        // create warm would start one worker per unused Session and
        // disqualify its never-initialized close receipt.
        //
        // 日本語
        // SSH に紐付いた Session は常に Session 単位で分離される。
        // この構成で作成時にウォームアップすると、未使用 Session ごとにワーカーが
        // 1 つ起動し、「初期化されなかった」ことを示すクローズ結果の適用条件を満たさなくなる。
        if (runtimeBroker.isSessionCreateWarm() && (!"workspace".equals(boundSessionIsolation)
                || !runtimeBroker.getSsh().getNodes().isEmpty())) {
            throw new IllegalStateException("Session-create warm requires Workspace-isolated"
                    + " bound Sessions and no SSH nodes");
        }
        if ((!runtimeBroker.getWorkspaceCreationRoot().isBlank() || runtimeBroker.isLocalDirectoryImportEnabled())
                && (!harness.isWorkspaceFilesEnabled()
                        || !runtimeBroker.isDurableLocalProcess()
                        || !runtimeBroker.isVerifiedWorkspaceRecoveryEnabled())) {
            throw new IllegalStateException("Workspace creation requires Workspace files, durable"
                    + " local-process execution and verified Workspace recovery");
        }
        // A definition Session publishes its instructions through the
        // Session Store at Harness create, so the Harness implies the
        // Store even when Workspace files are off (D8c-2).
        //
        // 日本語
        // 定義に基づく Session は Harness の作成時に Session
        // Store 経由で指示を公開するため、Workspace のファイル機能が無効でも、
        // Harness を使うなら Store が必要になる（D8c-2）。
        if (harness.isEnabled() && !sessionStore.isEnabled()) {
            throw new IllegalStateException(
                    "Hosted Harness requires the Managed Session Store");
        }
        if (automation.isEnabled()) {
            // A non-positive value fails at tick time, nearly silently:
            // 0 slots per tick stops every scheduled fire behind one
            // warn line, and 0 concurrency refuses every allow slot.
            //
            // 日本語
            // 正の値でなければ定期処理時にほとんど兆候のないまま失敗する。
            // 1 回の処理枠が 0 なら警告 1 行だけですべての定期実行が止まり、
            // 同時実行数が 0 なら許可対象の枠もすべて拒否される。
            if (automation.getMaxSlotsPerTick() < 1) {
                throw new IllegalStateException(
                        "Automation max-slots-per-tick must be a positive count.");
            }
            if (automation.getConcurrency() < 1) {
                throw new IllegalStateException(
                        "Automation concurrency must be a positive count.");
            }
            if (automation.getScannerThreads() < 1) {
                throw new IllegalStateException(
                        "Automation scanner-threads must be a positive count.");
            }
            if (!(automation.getScanDelay().toMillis() > 0)
                    || !(automation.getLease().toMillis() > 0)
                    || !(automation.getLateTolerance().toMillis() > 0)
                    || !(automation.getLookback().toMillis() > 0)) {
                throw new IllegalStateException(
                        "Automation scan-delay, lease, late-tolerance and lookback must be positive durations.");
            }
        }
        // Snapshot children (#13753 I3) are read-only child Workspaces: they
        // need the capability itself. Their switch is separate so it can be
        // turned on once every replica runs a relay that knows the mode.
        //
        // 日本語
        // スナップショットの子（#13753 I3）は読み取り専用の子 Workspace であり、
        // 子 Workspace 機能自体も必要になる。すべてのレプリカにこの
        // モードを理解する中継を配備してから有効にできるよう、スイッチを独立させる。
        if (runtimeBroker.isChildSnapshotsEnabled() && !runtimeBroker.isChildWorkspacesEnabled()) {
            throw new IllegalStateException("Child snapshots require child Workspaces");
        }
        // The child Workspace capability (#13753 I1) runs Git in this
        // control plane against an administrator mount, so it needs the
        // local-process Broker that mounts the storage here.
        //
        // 日本語
        // 子 Workspace 機能（#13753 I1）は管理者がマウントしたストレージに
        // 対してこのコントロールプレーンで Git を実行する。そのストレージを
        // ここにマウントできるローカルプロセスの Broker が必要である。
        if (runtimeBroker.isChildWorkspacesEnabled()) {
            // A merge runs once the child Session is closed (#13753 I2), and
            // only a durable local-process Broker can close one.
            //
            // 日本語
            // 子 Session を閉じてからマージを実行する（#13753 I2）。
            // これを閉じられるのは永続的なローカルプロセスの Broker だけである。
            if (!runtimeBroker.isEnabled()
                    || !RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                    || !"session".equals(runtimeBroker.getIsolationClass())
                    || !runtimeBroker.isDurableLocalProcess()
                    || (runtimeBroker.getWorkspaceMounts().isEmpty()
                                && runtimeBroker.getWorkspaceCreationRoot().isBlank())) {
                throw new IllegalStateException("Child Workspaces require a Session-isolated"
                        + " durable local-process Broker with Workspace mounts");
            }
            // A suffix-less number binds as milliseconds: refuse it here,
            // naming the key, rather than time out every Git command.
            //
            // 日本語
            // 接尾辞のない数値はミリ秒としてバインドされる。すべての Git
            // コマンドがタイムアウトするのを避けるため、ここでキーを示して拒否する。
            Duration gitTimeout = runtimeBroker.getChildWorkspaceGitTimeout();
            if (gitTimeout == null || gitTimeout.compareTo(Duration.ofSeconds(1)) < 0
                    || gitTimeout.compareTo(Duration.ofHours(1)) > 0) {
                throw new IllegalStateException("child-workspace-git-timeout must be between 1s and 1h");
            }
            if (!childWorkspacesSupportedOn(System.getProperty("os.name", ""))) {
                throw new IllegalStateException("Child Workspaces are not supported on Windows");
            }
            // The steps name the files Git reports: a JVM whose file names
            // are not UTF-8 (a C or POSIX locale) cannot spell most of them.
            //
            // 日本語
            // 各ステップは Git が報告するファイル名を使う。ファイル名のエンコーディングが
            // UTF-8 以外の JVM（C または POSIX ロケール）では、その多くを表現できない。
            if (!utf8FileNames(System.getProperty("sun.jnu.encoding", ""))) {
                throw new IllegalStateException("Child Workspaces need UTF-8 file names; run the server"
                        + " under a UTF-8 locale (sun.jnu.encoding is "
                        + System.getProperty("sun.jnu.encoding") + ")");
            }
        }
    }

    /** Static configuration eligibility, never negotiated readiness or worker proof. （静的な設定が対象条件を満たすかだけを示す。ネゴシエーション後の準備完了やワーカーによる実証を示すものではない。） */
    public boolean isExternalWorkspaceFilesConfigured() {
        if (!ExternalRuntimeKinds.isWorkspace(runtimeBroker.getProvisioner())
                || !harness.isWorkspaceFilesEnabled() || !harness.isEnabled()
                || !sessionStore.isEnabled() || !runtimeBroker.isEnabled()) {
            return false;
        }
        try {
            new RuntimeProviderRegistry()
                    .require(runtimeBroker.getProvisioner())
                    .validate(this);
            return harness.getApprovalMode() != null
                    && Set.of("yolo", "default", "auto-edit").contains(harness.getApprovalMode().toLowerCase(Locale.ROOT));
        } catch (IllegalStateException | IllegalArgumentException invalid) {
            return false;
        }
    }

    /**
     * Static configuration eligibility for the external foreground-Shell
     * profile (#15512 slice C): its own switch, external files already
     * eligible, durable tool publication, and an approval mode that can
     * actually ask. Never a readiness or worker-proof verdict.
     *
     * 日本語
     * 外部フォアグラウンド Shell のプロファイル（#15512 段階 C）の静的な適用条件。専用スイッチが有効で、外部ファイルの
     * 条件を満たし、ツール結果を永続的に公開でき、実際に承認を求められるモードであること。準備完了やワーカーによる実証は別途判断する。
     */
    public boolean isExternalWorkspaceShellConfigured() {
        if (!harness.isExternalWorkspaceShellEnabled()
                || !toolPublication.isEnabled()
                || !isExternalWorkspaceFilesConfigured()) {
            return false;
        }
        return harness.getApprovalMode() != null
                && Set.of("default", "auto-edit")
                        .contains(harness.getApprovalMode().toLowerCase(Locale.ROOT));
    }

    public void validateRuntimeProvider() {
        if (runtimeBroker.isEnabled()) {
            new RuntimeProviderRegistry()
                    .validateSelected(this);
        }
    }

    static boolean utf8FileNames(String encoding) {
        return "UTF-8".equalsIgnoreCase(encoding) || "UTF8".equalsIgnoreCase(encoding);
    }

    /** Child Workspaces run their Git steps on POSIX hosts only. （子 Workspace の Git 処理を実行するのは POSIX ホストに限る。） */
    static boolean childWorkspacesSupportedOn(String osName) {
        return !osName.toLowerCase(Locale.ROOT).startsWith("windows");
    }

    // A suffix-less override bound milliseconds before the @DurationUnit
    // sweep and now binds seconds, and the written shape is the signal:
    // with an Environment (every Spring boot) the sweep reads each
    // seconds-convention field's raw property text, warns when it is a
    // bare integer and stays quiet on a suffixed value. With no
    // Environment (a plain `new`) the magnitude bands are the fallback:
    // a bound value at 1000x its field default or more is that flip's
    // signature, the mirror band catches the other direction — a bare
    // value meant in a larger unit binds at least 10x below the default
    // (zero is unambiguous and never trips) — and a required field ships
    // no default to compare against, so it warns from one hour up
    // instead. Warn, never refuse: a deliberate value must still boot.
    //
    // 日本語
    // 接尾辞のない上書き値は @DurationUnit の
    // 一括見直し前はミリ秒、現在は秒としてバインドされる。
    // Environment がある場合（Spring の各起動時）は、
    // 秒を使う各フィールドの元のプロパティ表記を調べ、
    // 整数だけなら警告し、接尾辞があれば警告しない。
    // Environment がない通常の `new` では値の
    // 大きさから判断する。バインドされた値がそのフィールドの既定値の
    // 1000 倍以上なら、単位が入れ替わった兆候である。逆方向では、
    // 大きな単位を意図した裸の数値は既定値の 10 分の 1 以下に
    // なる（0 は単位に依存せず警告しない）。比較できる既定値が
    // ない必須フィールドでは 1 時間以上を警告の目安とする。
    // 意図した指定であれば起動できるよう、警告だけを出し拒否はしない。
    private void warnOnSecondScaleOverrides() {
        warnOnSecondScaleOverrides("qwen.managed-agent.", this,
                new ManagedAgentProperties(), environment);
    }

    private static void warnOnSecondScaleOverrides(String prefix,
            Object bound, Object initial, Environment environment) {
        for (Field field : bound.getClass().getDeclaredFields()) {
            if (Modifier.isStatic(field.getModifiers())) {
                continue;
            }
            // Only Duration fields can carry the flipped unit, and only
            // the nested groups can hold one; both expose getXxx getters
            // (the boolean isXxx getters belong to fields skipped here).
            //
            // 日本語
            // 単位が変わり得るのは Duration 型のフィールドだけで、
            // それを含み得るのはネストされた設定グループだけである。どちらも getXxx ゲッターを持つ。
            // 真偽値の isXxx ゲッターはここでは対象外のフィールドに対応する。
            boolean duration = field.getType() == Duration.class;
            boolean group = field.getType().getEnclosingClass()
                    == ManagedAgentProperties.class;
            if (!duration && !group) {
                continue;
            }
            Object value;
            Object basis;
            try {
                Method getter = bound.getClass().getMethod("get"
                        + Character.toUpperCase(field.getName().charAt(0))
                        + field.getName().substring(1));
                value = getter.invoke(bound);
                basis = getter.invoke(initial);
            } catch (NoSuchMethodException | IllegalAccessException
                    | InvocationTargetException error) {
                throw new IllegalStateException(error);
            }
            String property = prefix + field.getName()
                    .replaceAll("([A-Z])", "-$1")
                    .toLowerCase(Locale.ROOT);
            if (duration) {
                DurationUnit unit = field.getAnnotation(DurationUnit.class);
                Duration basisDefault = basis instanceof Duration basisDuration
                        ? basisDuration : null;
                if (unit != null && unit.value() == ChronoUnit.SECONDS
                        && value instanceof Duration boundValue) {
                    String written = environment == null ? null
                            : environment.getProperty(property);
                    if (written != null) {
                        // A bare integer is the stale milliseconds-style
                        // override; a suffixed value never flips units.
                        //
                        // 日本語
                        // 整数だけの指定は旧来のミリ秒表記の上書き値の可能性がある。
                        // 接尾辞があれば解釈する単位は変わらない。
                        String text = written.trim();
                        if (text.matches("-?\\d+")) {
                            LOG.warn("{}={} binds as {} (seconds); before"
                                    + " the @DurationUnit sweep the same"
                                    + " suffix-less value bound as"
                                    + " milliseconds ({}). Write an"
                                    + " explicit suffix (for example"
                                    + " 1800000ms or 30m) to confirm"
                                    + " the intent.",
                                    property, text, boundValue,
                                    Duration.ofMillis(Long.parseLong(text)));
                        }
                    } else if (environment == null && basisDefault != null
                            && boundValue.compareTo(
                                    basisDefault.multipliedBy(1000)) >= 0) {
                        LOG.warn("{} resolved to {}, at least 1000x its"
                                + " default ({}) — the signature of a stale"
                                + " milliseconds-style override: a"
                                + " suffix-less number now binds as"
                                + " seconds. Write an explicit suffix"
                                + " (for example 1800000ms) to confirm"
                                + " the intent.",
                                property, boundValue, basisDefault);
                    } else if (environment == null && basisDefault != null
                            && !boundValue.isZero()
                            && !boundValue.isNegative()
                            && boundValue.compareTo(
                                    basisDefault.dividedBy(10)) <= 0) {
                        LOG.warn("{} resolved to {}, at least 10x below its"
                                + " default ({}) — a suffix-less number"
                                + " now binds as seconds, so a value meant"
                                + " in a larger unit shrinks this far."
                                + " Write an explicit suffix (for example"
                                + " 30m) to confirm the intent.",
                                property, boundValue, basisDefault);
                    } else if (environment == null && basisDefault == null
                            && boundValue.compareTo(Duration.ofHours(1))
                                    >= 0) {
                        LOG.warn("{} resolved to {} — this required setting"
                                + " ships no default to compare against: a"
                                + " suffix-less number now binds as"
                                + " seconds, and this scale is the"
                                + " signature of a stale milliseconds-style"
                                + " override. Write an explicit suffix"
                                + " (for example 1800000ms) to confirm"
                                + " the intent.",
                                property, boundValue);
                    }
                }
            } else if (value != null) {
                warnOnSecondScaleOverrides(property + ".", value, basis,
                        environment);
            }
        }
    }

    @Getter
    @Setter
    public static class Harness
            implements ManagedAgentSettings.Harness {
        private final HarnessPool pool = new HarnessPool();

        private boolean enabled;
        private boolean workspaceFilesEnabled;
        private boolean workspaceShellEnabled;
        private boolean externalWorkspaceShellEnabled;
        private boolean workspaceChildAgentsEnabled = true;
        private String baseUrl = "http://127.0.0.1:4170";
        private String token = "";
        private String capabilityDigest = "";
        private String credentialsFile = "";
        private String approvalMode = "yolo";
        // Unit-less operator overrides must bind in the annotated unit; an
        // un-annotated Duration silently binds milliseconds.
        //
        // 日本語
        // 運用者による単位なしの上書き値は、アノテーションが指定する単位でバインドする必要がある。
        // アノテーションのない Duration は暗黙にミリ秒でバインドされる。
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration approvalTimeout = Duration.ofMinutes(10);

        @DurationUnit(ChronoUnit.SECONDS)
        private Duration connectTimeout = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration requestTimeout = Duration.ofSeconds(30);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration loadTimeout = Duration.ofSeconds(120);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration heartbeatInterval = Duration.ofSeconds(30);
        /**
         * Turn-level deadline passed to the Harness at prompt admission. An
         * admitted Turn outliving it is settled by the Harness as a
         * classified deadline failure, so a stalled model stream cannot pin
         * a Session forever.
         *
         * 日本語
         * プロンプト受け付け時に Harness に渡す Turn 単位の期限。受理済みの Turn がこの期限を超えれば
         * Harness が期限超過として確定するので、モデルのストリームが止まっても無期限に Session を保持しない。
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration turnDeadline = Duration.ofMinutes(30);
    }

    @Getter
    @Setter
    public static class HarnessPool
            implements ManagedAgentSettings
                    .HarnessPool {
        private boolean enabled;
        private String discovery = "static";
        private List<HarnessInstance> instances = new ArrayList<>();
        private String keyStoreFile = "";
        private String keyStorePasswordFile = "";
        private String trustStoreFile = "";
        private String trustStorePasswordFile = "";
    }

    @Getter
    @Setter
    public static class HarnessInstance
            implements ManagedAgentSettings
                    .HarnessInstance {
        private String instanceId = "";
        private String baseUrl = "";
    }

    @Getter
    @Setter
    public static class SessionStore
            implements ManagedAgentSettings
                    .SessionStore {
        private boolean enabled;
        private String baseUrl = "";
        private String workspaceId = "";
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration writerLeaseDuration = Duration.ofSeconds(60);
        private String bindingKey = "";
        private boolean allowInsecureHttp;
    }

    @Getter
    @Setter
    public static class ClientFiles
            implements ManagedAgentSettings
                    .ClientFiles {
        private boolean enabled;
        private int queueDepth = 32;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration requestTtl = Duration.ofSeconds(25);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration bindingTtl = Duration.ofHours(8);
        // A literal (not 60 * 1024) so the configuration-metadata processor
        // carries the default into the generated reference page.
        //
        // 日本語
        // 構成メタデータのプロセッサーが生成するリファレンスのページに既定値を
        // 反映できるよう、60 * 1024 の式でなくリテラルを使う。
        private int maxPayloadBytes = 61440;
        private String relayUrl = "";
    }

    @Getter
    @Setter
    public static class Auth {
        private String mode = "auto";
        private String signingKey = "";
        // MILLIS, deliberately against the sweep's SECONDS: a stale
        // milliseconds-style override (300000) must keep binding the
        // documented 5m — under SECONDS it would silently widen the
        // signature-replay window to ~83h and still pass BrokerSecurity's
        // 1s floor.
        //
        // 日本語
        // 一括見直し時の SECONDS と意図的に異なり、
        // ここは MILLIS を使う。従来のミリ秒指定（300000）は
        // 文書どおり 5m として解釈し続ける必要がある。SECONDS に
        // すると署名の再利用を許す時間枠が約 83h に延びても、
        // BrokerSecurity の 1s の下限チェックを通ってしまう。
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration allowedDrift = Duration.ofMinutes(5);
        private boolean allowInsecureBind;
        private long maxSignedBodyBytes = 10 * 1024 * 1024;
    }

    @Getter
    @Setter
    public static class InternalServer {
        private int port;
        private String address = "127.0.0.1";

        // A blank value comes from an unset template variable; both the
        // startup guard and the connector must read it as the default.
        //
        // 日本語
        // 空の値はテンプレート変数の未設定を示す。
        // 起動時のチェックとコネクターの両方が既定値として扱う必要がある。
        public String getAddress() {
            return StringUtils.isBlank(address) ? "127.0.0.1"
                    : address;
        }
    }

    @Getter
    @Setter
    public static class ToolPublication
            implements ManagedAgentSettings
                    .ToolPublication {
        private boolean enabled;
        private String ossEndpoint = "";
        private String ossRegion = "";
        private String ossBucket = "";
        private String serviceBaseUrl = "";
        private Long executionBytes;
        private Long sessionBytes;
        private Long tenantBytes;
        private Long activeCaptures;
        private Integer entryConcurrency;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration operationTimeout;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimTimeout;
        private Long verificationBytesPerSecond;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration maxVerificationTimeout;
        private boolean gcEnabled;
        private int verificationConcurrency = 2;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration deletionGrace = Duration.ofHours(24);
    }

    @Getter
    @Setter
    public static class SessionResources
            implements ManagedAgentSettings
                    .SessionResources {
        private boolean enabled;
        private String ossKeyPrefix = "session-resources/";
        private boolean packJobEnabled;
        private boolean deletionEnabled;
        private long packTargetBytes = 16L * 1024 * 1024;
        private int packMaxTransactions = 4096;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration deletionGrace = Duration.ofHours(72);
    }

    @Getter
    @Setter
    public static class SessionResourceGc {
        private boolean enabled;
        private boolean workerEnabled = true;
        private String endpoints = "";
        private String topic = "";
        private String consumerGroup = "";
    }

    @Getter
    @Setter
    public static class ObjectStorage {
        private boolean enabled;
    }

    @Getter
    @Setter
    public static class ManagedExtensions
            implements ManagedAgentSettings
                    .ManagedExtensions {
        private boolean enabled;
        private String mode = "linux-cgroup";
        private String cacheDirectory = "";
        private String cgroupRoot = "";
    }

    @Getter
    @Setter
    public static class Extensions
            implements ManagedAgentSettings.Extensions {
        private boolean enabled;
        private boolean selfServiceEnabled;
        private boolean runtimeSkillImportEnabled;
        private String artifactDirectory = "";
        private List<String> allowedActors = List.of();

        public void setAllowedActors(List<String> value) { allowedActors = List.copyOf(value); }
    }

    @Getter
    @Setter
    public static class Artifacts
            implements ManagedAgentSettings.Artifacts {
        private boolean enabled;
        private boolean publishOriginal;
        private boolean publishPreview;
        private int maxConcurrentReads = 4;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readTimeout = Duration.ofMinutes(2);
        /** How often a download re-verifies content access; PT0S checks on every chunk. （ダウンロード中に内容へのアクセス権を再確認する間隔。PT0S ではチャンクごとに確認する。） */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readRevalidationInterval = Duration.ofSeconds(5);
    }

    @Getter
    @Setter
    public static class Dispatch
            implements ManagedAgentSettings.Dispatch {
        // No typed scan-delay field. The deployed default comes from
        // application.yml (`dispatch.scan-delay: '1s'`); the same
        // "${...scan-delay:1s}" fallback is repeated by four @Scheduled
        // methods — ActionResponseCoordinator.recover,
        // HarnessCoordinator.recoverExpiredTurns,
        // SessionLifecycleCoordinator.recoverOperations and
        // HostedCleanupRetryCoordinator.retryOwedCleanup — and @Scheduled
        // reads a bare number as milliseconds, not seconds.
        //
        // 日本語
        // 型付きの scan-delay フィールドはない。デプロイ時の既定値は
        // application.yml の `dispatch.scan-delay: '1s'` にあり、
        // HostedCleanupRetryCoordinator.retryOwedCleanup の
        // 4 つの @Scheduled メソッドが同じ "${...scan-delay:1s}" を
        // フォールバックに使う。@Scheduled は単位なしの数値を秒ではなくミリ秒として読む。
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration leaseDuration = Duration.ofSeconds(60);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration leaseRenewInterval = Duration.ofSeconds(20);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration retryInitialDelay = Duration.ofSeconds(1);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration retryMaxDelay = Duration.ofMinutes(1);
        private int maxPreAdmissionRetries = 5;
        private int maxPostAdmissionRetries = 10;
        private int maxOperationRetries = 10;
    }

    @Getter
    @Setter
    public static class Events
            implements ManagedAgentSettings.Events {
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration pollInterval = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration heartbeatInterval = Duration.ofSeconds(15);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration streamTimeout = Duration.ofMinutes(30);
        /**
         * How often a stream re-verifies the subscriber's read grant; PT0S
         * checks before every event.
         *
         * 日本語
         * ストリームが購読者の読み取り権限を再検証する間隔。PT0S はイベントの送信前に毎回確認する。
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readGrantRecheckInterval = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration batchInterval = Duration.ofMillis(75);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration materializeInterval = Duration.ofMillis(100);
        private int batchMaxEvents = 64;
        private int batchMaxBytes = 65536;
        /**
         * Whether the scheduled pass raises each Session's replay floor as
         * far as its Snapshot proves safe. Disabled by default; events are
         * never deleted here either way.
         *
         * 日本語
         * 定期処理で各 Session の再生可能範囲の下限を、その Snapshot で安全性が確認で
         * きた位置まで引き上げるかどうか。既定では無効。いずれの場合もこの処理ではイベントを削除しない。
         */
        private boolean replayFloorEnabled;
    }

    @Getter
    @Setter
    public static class RuntimeBroker
            implements ManagedAgentSettings
                    .RuntimeBroker {
        // A class of its own, which the configuration metadata, and so the
        // configuration reference, leaves out unless marked nested.
        //
        // 日本語
        // 独立したクラスなので、ネストされた設定であることを
        // 明示しない限り構成メタデータに含まれず、設定リファレンスにも掲載されない。
        @NestedConfigurationProperty
        private final SshRuntimeSettings ssh = new SshRuntimeSettings();

        private boolean enabled;
        private final Retention retention = new Retention();
        private final McpParking mcpParking = new McpParking();
        private String token = "";
        private Map<String, String> providerOptions = Map.of();
        private String provisioner = RuntimeProviderKinds.LOCAL_PROCESS;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration v3ResultWindow = Duration.ofMinutes(30);
        private String workspaceId = "";
        private String workspaceGeneration = "1";
        private String workspaceCwd = "";
        private List<WorkspaceMount> workspaceMounts = List.of();
        private String workspaceCreationRoot = "";
        private boolean localDirectoryImportEnabled;
        private String isolationClass = "session";
        private String boundSessionIsolationClass = "session";
        private boolean toolMeasurements;
        private boolean webTerminal;
        private boolean sessionCreateWarm;
        private String stateDirectory = "";
        private boolean durableLocalProcess = true;
        private boolean trustedLocalRebootRecovery = true;
        private boolean operatorRecoveryEnabled;
        private boolean verifiedWorkspaceRecoveryEnabled;
        private String credentialKeyId = "";
        private String credentialKey = "";
        private Map<String, String> previousCredentialKeys =
                new LinkedHashMap<>();
        private String nodeExecutable = "";
        private String workerEntry = "";
        private String staticEndpoint = "";
        private String staticToken = "";
        private String externalProviderUrl = "";
        private String externalProviderToken = "";
        private String externalProviderId = "external";
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration externalRequestTimeout = Duration.ofSeconds(30);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration externalStartupTimeout = Duration.ofMinutes(2);
        private String staticRuntimeInstanceId = "standalone-runtime";
        private String staticLeaseId = "standalone-lease";
        private long staticEpoch = 1;
        private Map<String, String> environment = new LinkedHashMap<>();
        private boolean childWorkspacesEnabled;
        private boolean sessionWorktreesEnabled;
        /**
         * Whether hosted Sessions may launch read-only snapshot children
         * (#13753 I3). A relay from before snapshots would create one as a
         * shared writer, so this is turned on only after every control-plane
         * replica runs this version.
         *
         * 日本語
         * Hosted Session が読み取り専用のスナップショットの子を起動できるか（#13753 I3）。スナップショット対応前の
         * 中継は共有の書き手として作成してしまうため、コントロールプレーンの全レプリカがこのバージョンになってから有効にする。
         */
        private boolean childSnapshotsEnabled;
        private String childWorkspaceGit = "git";
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration childWorkspaceGitTimeout = Duration.ofMinutes(2);

        @Getter
        @Setter
        public static class Retention
                implements ManagedAgentSettings
                        .RuntimeBroker.Retention {
            private boolean enabled;
            @DurationUnit(ChronoUnit.DAYS)
            private Duration maxAge = Duration.ofDays(30);
            private int batchSize = 100;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration scanDelay = Duration.ofMinutes(1);

            void validate() {
                if (maxAge == null || maxAge.isZero() || maxAge.isNegative()
                        || maxAge.compareTo(Duration.ofMillis(1)) < 0
                        || scanDelay == null || scanDelay.isZero() || scanDelay.isNegative()
                        || scanDelay.toMillis() < 1 || batchSize < 1 || batchSize > 1000) {
                    throw new IllegalStateException("Runtime Broker retention requires positive max-age and scan-delay"
                            + " (at least 1ms), and batch-size between 1 and 1000");
                }
            }
        }

        /** Keeps idle Sessions' MCP connections across suspension until this idle period ends. （休止中のアイドル Session について、このアイドル期間が終わるまで MCP 接続を保持する。） */
        @Getter
        @Setter
        public static class McpParking
                implements ManagedAgentSettings
                        .RuntimeBroker.McpParking {
            private boolean enabled;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration idleDuration = Duration.ofMinutes(30);
            private int batchSize = 100;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration scanDelay = Duration.ofMinutes(1);

            void validate() {
                if (idleDuration == null || idleDuration.toMillis() < 1
                        || scanDelay == null || scanDelay.toMillis() < 1 || batchSize < 1 || batchSize > 1000) {
                    throw new IllegalStateException("Runtime Broker MCP parking requires positive idle-duration and"
                            + " scan-delay (at least 1ms), and batch-size between 1 and 1000");
                }
            }
        }

        public record WorkspaceMount(String tenantId, String storageId, String root)
                implements ManagedAgentSettings
                        .RuntimeBroker.WorkspaceMount {}
    }

    /** H6b/H6c: the automation scanner, its lease and the slot window. （H6b/H6c のオートメーションスキャナー、リース、実行枠の時間帯。） */
    @Getter
    @Setter
    public static class Automation
            implements ManagedAgentSettings.Automation {
        private boolean enabled = true;
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration scanDelay = Duration.ofSeconds(10);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lease = Duration.ofSeconds(60);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lateTolerance = Duration.ofMinutes(5);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lookback = Duration.ofHours(24);
        private int maxSlotsPerTick = 1000;
        private int concurrency = 4;
        private int scannerThreads = 4;
    }

    /** H5b/H5c: the trusted channel adapter surface and its claim lease. （H5b/H5c の信頼済みチャネルアダプターの経路と、処理を引き受ける際のリース。） */
    @Getter
    @Setter
    public static class Channels
            implements ManagedAgentSettings.Channels {
        // No typed scan-delay field. The deployed default comes from
        // application.yml (`channels.scan-delay: '30s'`); the same
        // "${...channels.scan-delay:30s}" fallback drives
        // ManagedChannelService.reconcile, and @Scheduled reads a bare
        // number as milliseconds, not seconds.
        //
        // 日本語
        // 型付きの scan-delay フィールドはない。デプロイ時の既定値は
        // application.yml の `channels.scan-delay: '30s'` で、
        // ManagedChannelService.reconcile も同じ
        // "${...channels.scan-delay:30s}" をフォールバックに使う。
        // @Scheduled は単位なしの数値を秒ではなくミリ秒として読む。
        private boolean enabled;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimLease = Duration.ofMinutes(10);
    }

    /**
     * Broker-backed EventTransport (design 2026-10-04-managed-agent-event-transport): the
     * authoritative journal wire (phase MQ2b), and the public-event wire and the wake and
     * materialization consumers (phase MQ2c). Default off, so a flag-off deployment creates no
     * transport, producer or consumer bean and stays byte-identical. The topic must be a LITE
     * topic, and the capability-probe, wake-bootstrap and owner groups must be pre-created as LITE
     * groups bound to it — see EventTransportConfiguration for the deployment prerequisites.
     *
     * 日本語
     * Broker を使う EventTransport（設計 2026-10-04-managed-agent-event-transport）。
     * 正本のジャーナルの配信経路（段階 MQ2b）、公開イベントの配信経路と起動・具体化の各コンシューマー（段階
     * MQ2c）を構成する。既定で無効なので、無効時はトランスポート、プロデューサー、コンシューマーの
     * Bean を作成せず、従来とバイト単位で一致する。トピックは LITE であること。機能チェック用、
     * wake-bootstrap、所有者用の 3 グループは、トピックに紐付く LITE グループと
     * して事前に作成する。デプロイの前提は EventTransportConfiguration を参照。
     */
    @Getter
    @Setter
    public static class EventTransport
            implements ManagedAgentSettings
                    .EventTransport {
        private boolean enabled;
        // The RocketMQ proxy gRPC endpoint (e.g. "host:8081").
        //
        // 日本語
        // RocketMQ プロキシーの gRPC エンドポイント（例："host:8081"）。
        private String endpoints = "";
        // The parent topic the per-Session LiteTopics (journal and public
        // envelopes alike) and the wake bootstrap LiteTopic live under.
        //
        // 日本語
        // Session ごとの LiteTopic（ジャーナルと公開エンベロープの
        // 両方）および起動要求を共有する LiteTopic を配下に置く親トピック。
        private String topic = "";
        // The group the startup capability probe subscribes in; pre-created
        // as a LITE group bound to the topic like the lane groups.
        //
        // 日本語
        // 起動時の機能チェックが購読に使うグループ。配信経路用の各グループと同様、
        // 対象トピックに紐付けた LITE グループとして事前に作成する。
        private String capabilityProbeGroup =
                "qwen-managed-journal-capability-probe";
        // The one LiteTopic every wake.requested envelope is also sent to, so
        // a node can learn of a wake nobody owns yet. Session ids are UUIDs,
        // so this name cannot collide with a Session's LiteTopic.
        //
        // 日本語
        // wake.requested の各エンベロープの追加の配送先となる、単一の LiteTopic。
        // まだ所有者のいない起動要求もノードが発見できるようにする。Session ID は
        // UUID なので、この名前が Session の LiteTopic と衝突することはない。
        private String wakeBootstrapLiteTopic = "qwen-wake-bootstrap";
        // Shared by every node; one dispatch reaches one member.
        //
        // 日本語
        // 全ノードで共有する。1 回のディスパッチを受信するメンバーは 1 つ。
        private String wakeBootstrapGroup = "qwen-managed-wake-bootstrap";
        // Shared by every node; each subscribes it to the Sessions it holds.
        //
        // 日本語
        // 全ノードで共有し、それぞれが保持中の Session を購読する。
        private String ownerGroup = "qwen-managed-session-owner";
        // How often the owner subscriptions follow this node's held Sessions.
        // Unit-less operator overrides must bind in the annotated unit.
        //
        // 日本語
        // 所有者用の購読を、このノードが保持する Session に追従させる間隔。
        // 運用者が単位なしで上書きした場合はアノテーションの単位でバインドする必要がある。
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration ownerReconcileInterval = Duration.ofSeconds(1);
    }
}
