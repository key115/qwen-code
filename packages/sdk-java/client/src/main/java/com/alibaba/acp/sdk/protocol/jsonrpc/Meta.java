package com.alibaba.acp.sdk.protocol.jsonrpc;

import java.util.Map;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONWriter.Feature;
import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Base class for objects that contain metadata.
 *
 * This class provides a generic way to store metadata in the form of key-value pairs
 * that can be included in JSON-RPC messages for additional context or information.
 *
 *
 * 日本語
 * メタデータを持つオブジェクトの基底クラス。
 *
 * 補足情報をキーと値の組として保持し、JSON-RPC メッセージに含められるようにする。
 * @author SkyFire
 * @version 0.0.1
 */
public class Meta {
    @JSONField(name = "_meta")
    Map<String, Object> meta;

    /**
     * Gets the metadata map.
     *
     *
     * 日本語
     * メタデータのマップを取得する。
     * @return The metadata map containing key-value pairs
     *
     * キーと値の組を保持するメタデータのマップ
     */
    public Map<String, Object> getMeta() {
        return meta;
    }

    /**
     * Sets the metadata map.
     *
     *
     * 日本語
     * メタデータのマップを設定する。
     * @param meta The metadata map containing key-value pairs
     *
     * キーと値の組を保持するメタデータのマップ
     */
    public void setMeta(Map<String, Object> meta) {
        this.meta = meta;
    }

    /**
     * Converts this object to its JSON string representation.
     *
     *
     * 日本語
     * このオブジェクトを JSON 文字列に変換する。
     * @return JSON string representation of this object
     *
     * このオブジェクトを表す JSON 文字列
     */
    public String toString() {
        return JSON.toJSONString(this, Feature.FieldBased);
    }
}
