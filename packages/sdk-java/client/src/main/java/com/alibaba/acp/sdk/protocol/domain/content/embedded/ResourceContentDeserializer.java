package com.alibaba.acp.sdk.protocol.domain.content.embedded;

import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.reader.ObjectReader;

import java.lang.reflect.Type;

// 【補足】このファイルの役割: ResourceContent 用の fastjson2 カスタムデシリアライザ（ObjectReader）。
// 手順:
// 1. JSON が null なら null を返す
// 2. いったん JSONObject として読み込む
// 3. "blob" キーがあれば BlobResourceContents、"text" キーがあれば TextResourceContents に変換
// 4. どちらも無ければ基底の ResourceContent に変換
// 【推測】4 の jsonObject.to(ResourceContent.class) は、ResourceContent 自身にこのデシリアライザが
// 指定されているため再びここが呼ばれる可能性がある（blob/text 無しの入力は想定外とみられる）。
public class ResourceContentDeserializer implements ObjectReader<ResourceContent> {
    @Override
    public ResourceContent readObject(JSONReader jsonReader, Type fieldType, Object fieldName, long features) {
        if (jsonReader == null || jsonReader.nextIfNull()) {
            return null;
        }
        JSONObject jsonObject = jsonReader.readJSONObject();
        if (jsonObject.containsKey("blob")) {
            return jsonObject.to(BlobResourceContents.class);
        } else if (jsonObject.containsKey("text")) {
            return jsonObject.to(TextResourceContents.class);
        } else {
            return jsonObject.to(ResourceContent.class);
        }
    }
}
