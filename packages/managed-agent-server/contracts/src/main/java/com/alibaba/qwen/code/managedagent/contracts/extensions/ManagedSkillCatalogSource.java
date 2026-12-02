package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.io.IOException;
import java.util.List;

/** Optional discovery on an application-owned source. Entries must be authorized for the supplied context. （アプリケーション所有のソースに対する任意の探索機能。各項目は指定されたコンテキストで認可を受けている必要がある。） */
public interface ManagedSkillCatalogSource extends ManagedExtensionSource {
    List<Entry> catalog(Context context) throws IOException;

    record Entry(Reference reference, ManagedExtensionPackages.Target target,
            String name, String description, boolean preinstall) { }
}
