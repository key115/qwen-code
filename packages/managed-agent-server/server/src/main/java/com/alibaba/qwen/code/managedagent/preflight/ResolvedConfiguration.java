package com.alibaba.qwen.code.managedagent.preflight;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.boot.ApplicationContextFactory;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.ConfigurationProperty;
import org.springframework.boot.context.properties.source.ConfigurationPropertyName;
import org.springframework.boot.context.properties.source.ConfigurationPropertySource;
import org.springframework.boot.context.properties.source.ConfigurationPropertySources;
import org.springframework.boot.logging.LoggingSystem;
import org.springframework.boot.web.server.Ssl;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.PropertySource;

import java.net.Inet6Address;
import java.net.InetAddress;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: サーバーと同じ手順で設定を解決し、その結果を 1 行の JSON
// （先頭に PREFIX を付ける）として標準出力に書く小さな独立プログラム。
// 呼び出し元はアップグレード用スクリプト distribution/bin/qwen-managed-agent-upgrade.mjs で、
// 「サーバーが実際に使う状態ディレクトリ・認証モード・Harness URL・自身の URL・ヘルスチェック URL」
// を知るために子プロセスとして実行し、出力を解析する。
// 出力例: qwen-managed-agent-configuration {"runtimeStateDirectory":"/var/lib/...","authMode":"signed",...}
// Spring コンテキストは起動しないので、DB 接続や副作用なしに安全に実行できる。

/**
 * Prints the settings the upgrade command must agree with the server on, as
 * the server resolves them.
 *
 * <p>It reads the environment {@link ServerEnvironment} prepares, as the
 * server's {@code --check} does. It starts no context, logs nothing and opens
 * no connection. Run it with the server unit's account, working directory,
 * environment and arguments.
 *
 * 日本語
 * アップグレードコマンドがサーバーと一致させる必要のある設定を、サーバーによる解決後の値で表示する。
 *
 * <p>サーバーの {@code --check} と同様、{@link ServerEnvironment} が準備する環境を読む。
 * コンテキストを起動せず、ログも出さず、接続も開かない。サーバーのサービスユニットと同じアカウント、作業ディレクトリ、環境、引数で実行する。
 */
public final class ResolvedConfiguration {
    /** Precedes the JSON line, so other output cannot be mistaken for it. （ほかの出力を結果と取り違えないよう、JSON 行の前に付ける。） */
    static final String PREFIX = "qwen-managed-agent-configuration ";
    private static final ConfigurationPropertyName STATE_DIRECTORY =
            ConfigurationPropertyName.of(
                    "qwen.managed-agent.runtime-broker.state-directory");
    // A value such as '${QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY:}'.
    //
    // 日本語
    // '${QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY:}' のような値。
    private static final Pattern PLACEHOLDER =
            Pattern.compile("^\\$\\{([^:}]+)(?::[^}]*)?}$");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int DEFAULT_SERVER_PORT = 8080;

    private ResolvedConfiguration() {
    }

    public static void main(String[] args) {
        // What SpringApplication does first: hold every log line until the
        // logging system is initialized, which it never is here.
        //
        // 日本語
        // SpringApplication が最初に行う処理と同様、
        // ログシステムの初期化まですべてのログ行を保留する。ここでは初期化は行わない。
        LoggingSystem.get(ResolvedConfiguration.class.getClassLoader())
                .beforeInitialize();
        System.exit(run(args));
    }

    static int run(String[] args) {
        Map<String, String> resolved;
        try {
            resolved = resolve(args, ApplicationContextFactory.DEFAULT
                    .createEnvironment(WebApplicationType.SERVLET));
        } catch (RuntimeException error) {
            System.err.println("cannot resolve the server configuration: "
                    + ManagedAgentPreflight.rootMessage(error));
            return 1;
        }
        try {
            System.out.println(PREFIX + JSON.writeValueAsString(resolved));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
        return 0;
    }

    // 【補足】解決手順:
    // 1. ServerEnvironment.prepare で、サーバー起動時と同じ設定ソース（引数・環境変数・設定ファイル）を環境に積む。
    // 2. Binder で qwen.managed-agent.* を ManagedAgentProperties に詰める（未設定なら既定値のインスタンス）。
    // 3. 必要な値を取り出して、出力用の Map に挿入順を保ったまま（LinkedHashMap）入れていく。
    static Map<String, String> resolve(String[] args,
            ConfigurableEnvironment environment) {
        ServerEnvironment.prepare(args, environment);
        ManagedAgentProperties properties = Binder.get(environment)
                .bind("qwen.managed-agent",
                        Bindable.of(ManagedAgentProperties.class))
                .orElseGet(ManagedAgentProperties::new);
        Map<String, String> resolved = new LinkedHashMap<>();
        String directory = properties.getRuntimeBroker().getStateDirectory();
        if (StringUtils.isBlank(directory)) {
            resolved.put("runtimeStateDirectory", "");
        } else {
            // As EmbeddedRuntimeBroker reads it, in the server's directory.
            //
            // 日本語
            // EmbeddedRuntimeBroker と同じくサーバーのディレクトリで読み取る。
            resolved.put("runtimeStateDirectory", Path.of(directory)
                    .toAbsolutePath().normalize().toString());
            resolved.put("runtimeStateOrigin", origin(environment));
        }
        String mode = BrokerSecurity.configuredMode(properties.getAuth());
        // auto serves open requests, or refuses to start.
        //
        // 日本語
        // auto は open のリクエストを受け付けるか、起動を拒否する。
        resolved.put("authMode", "auto".equals(mode) ? "open" : mode);
        resolved.put("trustedActorHeader",
                StringUtils.trimToEmpty(properties.getTrustedActorHeader()));
        // As the server parses it, untrimmed, so a refusal shows any padding,
        // with the preflight's verdict on it: the upgrade command refuses a
        // Harness URL the preflight would fail before it restarts the Harness,
        // without a rule of its own, and judges none the server never reads.
        // Pooled, the preflight does not read it, but each member's connector
        // does.
        //
        // 日本語
        // サーバーと同様に前後の空白を除去せず解析し、
        // 拒否時は余分な空白も分かるようにして事前チェックの判定を添える。
        // アップグレードコマンドは独自の規則を設けず、事前チェックが
        // 失敗する Harness URL は Harness の再起動前に
        // 拒否する。サーバーが読まない URL は判定しない。
        // プール構成では事前チェックは読まないが、各メンバーのコネクターが読む。
        resolved.put("harnessBaseUrl",
                StringUtils.defaultString(properties.getHarness().getBaseUrl()));
        resolved.put("harnessOrigin",
                ManagedAgentPreflight.harnessUrlVerdict(properties.getHarness()));
        Binder binder = Binder.get(environment);
        int port = binder.bind("server.port", Integer.class)
                .orElse(DEFAULT_SERVER_PORT);
        boolean ssl = Ssl.isEnabled(
                binder.bind("server.ssl", Ssl.class).orElse(null));
        String serverUrl = localUrl(ssl,
                binder.bind("server.address", InetAddress.class).orElse(null),
                port);
        resolved.put("serverUrl", serverUrl);
        resolved.put("healthUrl", healthUrl(binder, port, ssl, serverUrl));
        return resolved;
    }

    /**
     * A URL that reaches a listener from this host, or empty when it has no
     * fixed port: 0 picks one at start and a negative port starts none. A
     * wildcard bind serves the loopback interface of its family, and any
     * other address is dialled as bound.
     *
     * 日本語
     * このホストからリスナーに到達する URL。固定ポートがない場合は空。0 は起動時にポートを選び、負の値はリスナーを起動しない。
     * ワイルドカードでバインドした場合は、そのアドレスファミリのループバックから接続できる。それ以外のアドレスはバインドしたアドレスに接続する。
     */
    private static String localUrl(boolean ssl, InetAddress address,
            int port) {
        if (port <= 0) {
            return "";
        }
        String host;
        if (address instanceof Inet6Address) {
            // ::1 is the only IPv6 loopback address.
            //
            // 日本語
            // IPv6 のループバックアドレスは ::1 だけである。
            host = address.isAnyLocalAddress() || address.isLoopbackAddress()
                    ? "[::1]" : "[" + address.getHostAddress() + "]";
        } else {
            host = address == null || address.isAnyLocalAddress()
                    ? "127.0.0.1" : address.getHostAddress();
        }
        return (ssl ? "https" : "http") + "://" + host + ":" + port; // 例: http://127.0.0.1:8080 （ワイルドカード時はループバックに読み替えた URL）
    }

    /**
     * Where the health endpoint answers, by Spring Boot's rules for the
     * management port (ManagementPortType): unset or equal to the server's,
     * it shares the server's listener; negative, it turns the HTTP endpoints
     * off; otherwise it opens a listener of its own, which binds
     * management.server.address and keeps the server's TLS unless
     * management.server.ssl replaces it. A blank path mapping keeps the
     * endpoint's name, as MappingWebEndpointPathMapper ignores it. Empty when
     * nothing answers at a fixed URL.
     *
     * 日本語
     * Spring Boot の管理ポート規則（ManagementPortType）に従い、
     * ヘルスエンドポイントの応答先を示す。未設定またはサーバーと同じポートならサーバーのリスナーを共有し、
     * 負の値なら HTTP エンドポイントを無効にする。それ以外は management.server.address で
     * 独自のリスナーを開き、management.server.ssl で上書きされない限りサーバーの
     * TLS を継承する。空白のパスマッピングは MappingWebEndpointPathMapper が
     * 無視するので、元のエンドポイント名を維持する。固定 URL で応答するものがなければ空。
     */
    private static String healthUrl(Binder binder, int serverPort,
            boolean serverSsl, String serverUrl) {
        String endpoint = path(binder.bind("management.endpoints.web.base-path",
                String.class).orElse("/actuator"))
                + path(StringUtils.defaultIfBlank(binder.bind(
                        "management.endpoints.web.path-mapping.health",
                        String.class).orElse(null), "health"));
        Integer port = binder.bind("management.server.port", Integer.class)
                .orElse(null);
        if (port == null || port != 0 && port == serverPort) {
            return serverUrl.isEmpty() ? "" : serverUrl + endpoint;
        }
        Ssl ssl = binder.bind("management.server.ssl", Ssl.class).orElse(null);
        String url = localUrl(ssl == null ? serverSsl : Ssl.isEnabled(ssl),
                binder.bind("management.server.address", InetAddress.class)
                        .orElse(null),
                port);
        return url.isEmpty() ? "" : url + path(binder.bind(
                "management.server.base-path", String.class).orElse(""))
                + endpoint;
    }

    /** A path segment as Spring Boot joins it: one leading slash, no trailing one. （Spring Boot が結合するときのパスセグメント。先頭にスラッシュを 1 つ付け、末尾には付けない。） */
    private static String path(String value) {
        String path = StringUtils.strip(StringUtils.trimToEmpty(value), "/");
        return path.isEmpty() ? "" : "/" + path;
    }

    /** Where the state directory came from, in the words of an operator. （状態ディレクトリをどこから決定したかを、運用者向けの表現で示す。） */
    private static String origin(ConfigurableEnvironment environment) {
        // 【補足】設定ソースを優先順に調べ、state-directory を最初に定義しているソースを探す。
        // 値が "${ENV_NAME:}" 形式のプレースホルダーで、その環境変数が実際に存在すれば変数名を返す。
        // それ以外は、Spring が記録した出所（ファイル名と行番号など）か、ソース名を返す。
        for (ConfigurationPropertySource source
                : ConfigurationPropertySources.get(environment)) {
            ConfigurationProperty property =
                    source.getConfigurationProperty(STATE_DIRECTORY);
            if (property == null) {
                continue;
            }
            Matcher placeholder =
                    PLACEHOLDER.matcher(String.valueOf(property.getValue()));
            if (placeholder.matches()
                    && environment.containsProperty(placeholder.group(1))) {
                return placeholder.group(1);
            }
            if (property.getOrigin() != null) {
                return property.getOrigin().toString();
            }
            return source.getUnderlyingSource() instanceof PropertySource<?> each
                    ? each.getName() : String.valueOf(source.getUnderlyingSource());
        }
        return "";
    }
}
