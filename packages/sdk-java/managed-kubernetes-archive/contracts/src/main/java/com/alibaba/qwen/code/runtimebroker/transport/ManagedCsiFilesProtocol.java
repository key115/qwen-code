package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: 「managed-csi/2」プロトコル（CSI ワークスペース上の非公開ファイル用ワーカーとの通信形式）の
// メッセージを組み立て・検証するユーティリティ。下位の ManagedCsiProtocol（managed-csi/1、データ部分）を包み、
// セッション単位の識別情報（identity: profile / sessionId / capabilityDigest）を加える。
// 主な流れ: boot()（起動時に渡す設定）→ attestationRequest()（ワーカーへの証明要求）→ verifyAttestation()（応答の検証）。
// boot のバージョン: 4 = 基本、5 = authority（認可サーバーの origin）付き、6 = 5 + finalization（終了処理用）。
// server の WorkspaceCsiRuntimeMain などから使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
/** Closed private file identity; construction grants no native file admission. （非公開ファイルを識別するための閉じた形式。これを構築してもネイティブのファイル操作は許可されない。） */
public final class ManagedCsiFilesProtocol {
    // 【補足】プロトコル名と、ワーカー側の内部 HTTP エンドポイントのパス。
    // *_BOOT_KEYS は boot メッセージのバージョンごとに「ちょうどこのキーだけを持つ」ことを検証するための集合。
    public static final String PROTOCOL = "managed-csi/2";
    public static final String PREFIX = "/internal/managed-runtime/csi/v2";
    public static final String ATTEST_PATH = PREFIX + "/attest";
    public static final String CONTEXT_ATTEST_PATH = PREFIX + "/context-attest";
    public static final String CONTEXT_PATH = PREFIX + "/context";
    public static final String FINALIZATION_FORMAT = "qwen-csi-file-finalize/1";
    private static final Set<String> BOOT_KEYS = Set.of("type", "version", "managedCsi", "identity", "context", "storage");
    private static final Set<String> AUTHORITY_BOOT_KEYS = Set.of("type", "version", "managedCsi", "identity", "context", "storage", "authority");
    private static final Set<String> FINALIZATION_BOOT_KEYS = Set.of("type", "version", "managedCsi", "identity", "context", "storage", "authority", "finalization");
    private static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .streamReadConstraints(StreamReadConstraints.builder()
                    .maxNestingDepth(64).maxStringLength(32 * 1024 * 1024).build()).build())
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private ManagedCsiFilesProtocol() {
    }

    // 【補足】このプロビジョニング要求がこのプロトコルの対象（CSI ファイル退役プロファイル）かを判定する。
    // 対象なら identity() で詳細を検証し、不正なら例外にする（対象のふりをした不正な要求を見逃さない）。
    public static boolean selects(RuntimeProvisionRequest request) {
        if (request == null || !CsiFilesRetirementProfile.isProfile(request.getScope())) {
            return false;
        }
        identity(request);
        return true;
    }

    // 【補足】要求から identity（profile / sessionId / capabilityDigest）を作る。
    // 隔離単位が "session" で、isolationKey（= sessionId）が UUID 形式であることを要求する。
    public static Map<String, Object> identity(RuntimeProvisionRequest request) {
        require(request != null && request.isManagedContext()
                && CsiFilesRetirementProfile.PROVISIONER_KIND.equals(request.getProvisionerKind())
                && CsiFilesRetirementProfile.isProfile(request.getScope())
                && "session".equals(request.getScope().getIsolationClass())
                && request.getIsolationKey() != null && request.getIsolationKey().matches(
                        "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"));
        return Map.of("profile", CsiFilesRetirementProfile.profile(request.getScope()), "sessionId", request.getIsolationKey(),
                "capabilityDigest", request.getScope().getCapabilityDigest());
    }

    public static Map<String, Object> boot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> storage) {
        return boot(request, seed, storage, null);
    }

    // 【補足】boot メッセージを組み立てる。authority が無ければ version 4、あれば検証して追加し version 5。
    // 最後に validateBoot() で自分自身を検証してから不変 Map にして返す（作る側と読む側で同じ検証を通す）。
    public static Map<String, Object> boot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> storage, Map<String, Object> authority) {
        var value = new LinkedHashMap<String, Object>(Map.of("type", "boot", "version", authority == null ? 4 : 5,
                "managedCsi", PROTOCOL, "identity", identity(request), "context", ManagedContextProtocol.boot(request, seed).toWire(),
                "storage", BrokerValues.immutableMap(storage)));
        if (authority != null) {
            validateAuthority(authority);
            value.put("authority", BrokerValues.immutableMap(authority));
        }
        validateBoot(value);
        return BrokerValues.immutableMap(value);
    }

    // 【補足】終了処理（finalization）用の boot。authority 付き boot を基に version 6 と finalization 形式を加える。
    public static Map<String, Object> finalizationBoot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> storage, Map<String, Object> authority) {
        require(authority != null);
        var value = new LinkedHashMap<>(boot(request, seed, storage, authority));
        value.put("version", 6);
        value.put("finalization", FINALIZATION_FORMAT);
        validateBoot(value);
        return BrokerValues.immutableMap(value);
    }

    // 【補足】認可サーバーの origin（"scheme://host[:port]"）を検証して authority オブジェクトにする。
    // 条件: http/https のみ、ユーザー情報・クエリ・フラグメント・パス無し、既定ポートの明示（:443 / :80）は不可、
    // 正規化した形と文字列が完全一致すること。http は localhost / [::1] / 127.x.x.x のループバックに限る。
    public static Map<String, Object> authority(String origin) {
        try {
            require(origin != null && !origin.isEmpty() && origin.length() <= 2048);
            URI uri = URI.create(origin);
            String scheme = uri.getScheme();
            String host = canonicalHost(uri.getHost());
            int port = uri.getPort();
            require(("https".equals(scheme) || "http".equals(scheme))
                    && uri.getRawUserInfo() == null && uri.getRawQuery() == null && uri.getRawFragment() == null
                    && (uri.getRawPath() == null || uri.getRawPath().isEmpty())
                    && (port == -1 || port > 0 && port <= 65535)
                    && !("https".equals(scheme) && port == 443 || "http".equals(scheme) && port == 80)
                    && origin.equals(scheme + "://" + host + (port == -1 ? "" : ":" + port)) // 【補足】正規化して組み立て直した origin が入力と完全一致すること（表記揺れの拒否）。
                    && ("https".equals(scheme) || "localhost".equals(host) || "[::1]".equals(host)
                            || host.matches("127(?:\\.(?:0|[1-9][0-9]{0,2})){3}")));
            return Map.of("protocolVersion", 1, "origin", origin);
        } catch (RuntimeException | UnknownHostException failure) {
            throw new IllegalArgumentException("Invalid private CSI authority origin.");
        }
    }

    // 【補足】ホスト名を正規形に検証・変換する。
    // - 小文字であること、末尾ドット無し、国際化ドメイン（"xn--" の Punycode）不可
    // - IPv6（[...]）は 16 バイトに変換し（IPv4 は ::ffff:a.b.c.d 形式に写像）、最長の 0 の連続を "::" に圧縮した
    //   RFC 5952 風の表記にする。入力がこの形と一致しなければ authority() 側で拒否される
    // - 末尾ラベルが数字の場合は IPv4 とみなし、先頭 0 無しの 4 つの 0〜255 で構成されることを要求する
    //   （"0x7f.1" や "017.0.0.1" のような紛らわしい表記を拒否）
    private static String canonicalHost(String host) throws UnknownHostException {
        require(host != null && host.equals(host.toLowerCase(Locale.ROOT)) && !host.endsWith(".")
                && !host.startsWith("xn--") && !host.contains(".xn--"));
        if (host.startsWith("[")) {
            require(host.endsWith("]") && host.indexOf('%') < 0);
            byte[] address = InetAddress.getByName(host).getAddress();
            if (address.length == 4) {
                byte[] mapped = new byte[16];
                mapped[10] = (byte) 0xff;
                mapped[11] = (byte) 0xff;
                System.arraycopy(address, 0, mapped, 12, 4);
                address = mapped;
            }
            int[] parts = new int[8];
            int bestStart = -1;
            int bestLength = 1;
            for (int i = 0; i < parts.length; i++) {
                parts[i] = (Byte.toUnsignedInt(address[i * 2]) << 8) | Byte.toUnsignedInt(address[i * 2 + 1]);
            }
            for (int start = 0; start < parts.length; start++) {
                int end = start;
                while (end < parts.length && parts[end] == 0) {
                    end++;
                }
                if (end - start > bestLength) {
                    bestStart = start;
                    bestLength = end - start;
                }
            }
            var result = new StringBuilder("[");
            for (int i = 0; i < parts.length; i++) {
                if (i == bestStart) {
                    result.append("::");
                    i += bestLength - 1;
                } else {
                    if (i > 0 && i != bestStart + bestLength) {
                        result.append(':');
                    }
                    result.append(Integer.toHexString(parts[i]));
                }
            }
            return result.append(']').toString();
        }
        String tail = host.substring(host.lastIndexOf('.') + 1);
        if (tail.matches("[0-9]+|0x[0-9a-f]*")) {
            String[] parts = host.split("\\.", -1);
            require(parts.length == 4);
            for (String part : parts) {
                require(part.matches("0|[1-9][0-9]{0,2}") && Integer.parseInt(part) <= 255);
            }
        }
        return host;
    }

    private static void validateAuthority(Map<String, Object> value) {
        require(value.keySet().equals(Set.of("protocolVersion", "origin"))
                && Long.valueOf(1).equals(BrokerValues.exactLong(value.get("protocolVersion")))
                && value.get("origin") instanceof String);
        require(BrokerValues.sameJsonMap(value, authority((String) value.get("origin"))));
    }

    // 【補足】boot メッセージの厳密な検証。version に応じたキー集合と完全一致すること、authority・finalization の妥当性、
    // 下位のデータ部分（dataBoot）を ManagedCsiProtocol で検証、identity と context の整合（capabilityDigest 一致等）を確認する。
    public static void validateBoot(Map<String, Object> boot) {
        require(boot != null);
        Long version = BrokerValues.exactLong(boot.get("version"));
        boolean finalizationBoot = Long.valueOf(6).equals(version);
        boolean authorityBoot = Long.valueOf(5).equals(version) || finalizationBoot;
        require(boot.keySet().equals(finalizationBoot ? FINALIZATION_BOOT_KEYS : authorityBoot ? AUTHORITY_BOOT_KEYS : BOOT_KEYS) && "boot".equals(boot.get("type"))
                && (authorityBoot || Long.valueOf(4).equals(version)) && PROTOCOL.equals(boot.get("managedCsi")));
        if (finalizationBoot) {
            require(FINALIZATION_FORMAT.equals(boot.get("finalization")));
        }
        if (authorityBoot) {
            validateAuthority(map(boot.get("authority")));
        }
        ManagedCsiProtocol.validateBoot(dataBoot(boot));
        var identity = map(boot.get("identity"));
        var context = map(boot.get("context"));
        require(identity.keySet().equals(Set.of("profile", "sessionId", "capabilityDigest"))
                && CsiFilesRetirementProfile.matches(identity.get("profile"), identity.get("capabilityDigest"))
                && identity.get("sessionId") instanceof String sessionId && sessionId.matches(
                        "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
                && "session".equals(context.get("isolationClass"))
                && identity.get("capabilityDigest").equals(context.get("capabilityDigest")));
    }

    // 【補足】wrapContext / unwrapContext: context を identity 付きの封筒に包む／検証して取り出す。
    public static Map<String, Object> wrapContext(RuntimeProvisionRequest request, Map<String, Object> context) {
        return Map.of("protocolVersion", 2, "managedCsi", PROTOCOL, "identity", identity(request),
                "context", BrokerValues.immutableMap(context));
    }

    public static Map<String, Object> unwrapContext(RuntimeProvisionRequest request, Map<String, Object> actual) {
        require(actual.keySet().equals(Set.of("protocolVersion", "managedCsi", "identity", "context")));
        verifyIdentity(actual, identity(request));
        return BrokerValues.immutableMap(map(actual.get("context")));
    }

    // 【補足】ワーカーに送る証明（attestation）要求を作る。下位プロトコルの要求に、version 2 と identity を加える。
    public static Map<String, Object> attestationRequest(Map<String, Object> boot) {
        validateBoot(boot);
        var value = new LinkedHashMap<>(ManagedCsiProtocol.attestationRequest(dataBoot(boot)));
        value.put("protocolVersion", 2);
        value.put("managedCsi", PROTOCOL);
        value.put("identity", boot.get("identity"));
        return BrokerValues.immutableMap(value);
    }

    // 【補足】ワーカーからの証明応答を検証する。identity を確認した後、identity を除いて managed-csi/1 形式に
    // 読み替え、ストレージ・Pod・マウント状態の検証を下位の ManagedCsiProtocol.verifyAttestation() に任せる。
    public static Map<String, Object> verifyAttestation(Map<String, Object> actual, Map<String, Object> boot,
            Map<String, Object> pod) {
        validateBoot(boot);
        require(actual.keySet().equals(Set.of("protocolVersion", "managedCsi", "identity", "context", "storage", "pod", "mount")));
        verifyIdentity(actual, map(boot.get("identity")));
        var data = new LinkedHashMap<>(actual);
        data.remove("identity");
        data.put("protocolVersion", 1);
        data.put("managedCsi", ManagedCsiProtocol.PROTOCOL);
        ManagedCsiProtocol.verifyAttestation(data, dataBoot(boot), pod);
        return BrokerValues.immutableMap(actual);
    }

    public static Map<String, Object> parse(byte[] bytes) {
        return parse(bytes, 32 * 1024);
    }

    // 【補足】受信した JSON を厳格に解析する（既定上限 32 KiB）。
    // 1 回目のトークン走査で、数値が「先頭 0 無しの非負整数」かつ 53 ビット以内（JavaScript の Number で
    // 正確に表せる範囲）であることを確認し、2 回目で Map に変換する。小数・指数表記・巨大整数は拒否。
    public static Map<String, Object> parse(byte[] bytes, int limit) {
        try {
            require(bytes != null && bytes.length <= limit);
            String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
            try (var parser = JSON.createParser(text)) {
                for (JsonToken token = parser.nextToken(); token != null; token = parser.nextToken()) {
                    if (token.isNumeric()) {
                        require(token == JsonToken.VALUE_NUMBER_INT && parser.getText().matches("0|[1-9][0-9]*")
                                && parser.getBigIntegerValue().bitLength() <= 53);
                    }
                }
            }
            return BrokerValues.immutableMap(JSON.readValue(text, new TypeReference<Map<String, Object>>() { }));
        } catch (IOException | RuntimeException error) {
            throw new IllegalArgumentException("Invalid private CSI file JSON.");
        }
    }

    private static void verifyIdentity(Map<String, Object> body, Map<String, Object> identity) {
        require(Long.valueOf(2).equals(BrokerValues.exactLong(body.get("protocolVersion")))
                && PROTOCOL.equals(body.get("managedCsi")) && BrokerValues.sameJsonMap(map(body.get("identity")), identity));
    }

    // 【補足】managed-csi/2 の boot から、下位プロトコル（managed-csi/1, version 3）用の boot を取り出す。
    private static Map<String, Object> dataBoot(Map<String, Object> boot) {
        return Map.of("type", "boot", "version", 3, "managedCsi", ManagedCsiProtocol.PROTOCOL,
                "context", map(boot.get("context")), "storage", map(boot.get("storage")));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object value) {
        require(value instanceof Map<?, ?>);
        return (Map<String, Object>) value;
    }

    private static void require(boolean valid) {
        if (!valid) {
            throw new IllegalArgumentException("Invalid private CSI file identity.");
        }
    }
}
