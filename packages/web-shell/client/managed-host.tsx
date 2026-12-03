// 【補足】このファイルの役割: Managed Agent 版 Web Shell を「ホストページの任意の DOM 要素へ
// 埋め込む」ためのエントリーポイント。vite.lib.config.ts の managed-host モード
// （package.json の build:managed-host）でこのファイルを入口に dist-managed-host/ へバンドルされる。
// React を知らないホスト側でも renderManagedAgentWebShell() を呼ぶだけで描画・更新・破棄ができる。
import { createRoot } from 'react-dom/client';
import {
  ManagedAgentWebShell,
  type ManagedAgentWebShellProps,
} from './ManagedAgentWebShell';
import { installWebShellShadowStyles } from './shadowDom';

export type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
export type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

// 【補足】container に Web Shell を描画し、ホストが後から操作するためのハンドルを返す。
// - update(nextProps): 同じ React ルートに新しい props で再描画する（React が差分だけ反映）。
// - unmount(): React ツリーを破棄し、Shadow DOM に注入したスタイルも取り除く。
// Java でいえば「ファクトリが生成したコンポーネントのライフサイクル操作用インターフェース」に相当する。
export function renderManagedAgentWebShell(
  container: Element,
  props: ManagedAgentWebShellProps,
): {
  update(nextProps: ManagedAgentWebShellProps): void;
  unmount(): void;
} {
  // 【補足】container が Shadow DOM 内にある場合、外部の <style> は Shadow 境界を越えて
  // 効かないため、Web Shell の CSS を ShadowRoot へ直接注入する。戻り値は注入解除関数。
  // 通常の document 内なら何もしない（undefined）。
  const containerRoot = container.getRootNode();
  const removeStyles =
    containerRoot instanceof ShadowRoot
      ? installWebShellShadowStyles(containerRoot)
      : undefined;
  const root = createRoot(container);
  const update = (nextProps: ManagedAgentWebShellProps) => {
    root.render(<ManagedAgentWebShell {...nextProps} />);
  };
  update(props);
  return {
    update,
    unmount() {
      root.unmount();
      removeStyles?.();
    },
  };
}
