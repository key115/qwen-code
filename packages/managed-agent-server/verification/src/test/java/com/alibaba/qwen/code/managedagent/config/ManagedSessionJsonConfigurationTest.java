package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.fasterxml.jackson.core.exc.StreamConstraintsException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.mock.http.MockHttpInputMessage;

import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedSessionJsonConfiguration（server の config パッケージ）の単体テスト。
// Jackson は既定で 1 つの文字列値の長さに上限（約 2000 万文字）を設け、それを超える JSON は
// StreamConstraintsException で拒否する。セッションストアの内部コミット要求（CommitTransactionRequest）は
// ファイル内容を Base64 文字列で運ぶため、この上限を超えることがある。
// この構成クラスは HTTP の JSON 変換器（MappingJackson2HttpMessageConverter）を拡張し、
// その要求型に限って大きな文字列を読めるようにする。
// 【補足】検証内容: 2100 万文字の Base64 を含む本文が、変換器経由で CommitTransactionRequest としては読めること、
// かつ同じ ObjectMapper で汎用的に読む（readTree）場合は従来どおり上限で拒否されること
// （上限の緩和が全体に波及していないこと）。
class ManagedSessionJsonConfigurationTest {
    @Test
    void readsLargeBase64OnlyForInternalCommitRequests() throws Exception {
        var mapper = new ObjectMapper();
        var converter = new MappingJackson2HttpMessageConverter(mapper);
        new ManagedSessionJsonConfiguration(mapper).extendMessageConverters(new java.util.ArrayList<>(List.of(converter)));
        String encoded = "A".repeat(21_000_000);
        byte[] body = ("{\"resources\":[{\"bytesBase64\":\"" + encoded + "\"}]}").getBytes(StandardCharsets.UTF_8);
        var input = new MockHttpInputMessage(body);
        input.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        var decoded = (CommitTransactionRequest) converter.read(CommitTransactionRequest.class, input);
        assertThat(decoded.resources().getFirst().bytesBase64()).isEqualTo(encoded);
        assertThatThrownBy(() -> mapper.readTree(body)).isInstanceOf(StreamConstraintsException.class);
    }
}
