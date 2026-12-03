// 【補足】このファイルの役割: insight（利用状況レポート）Web テンプレートの共通型定義。
// - InsightData / QualitativeData は cli 側（packages/cli/src/services/insight/types/）の型を
//   type-only import で再利用し、App.tsx・dev.tsx などから `./types` 経由で参照される。
// - `declare global { interface Window {...} }` は TypeScript の「宣言マージ（declaration merging）」で、
//   既存のブラウザ組み込み型 Window にプロパティを後付けする。HTML 側で <script> 読み込みされた
//   React / Chart.js / html2canvas と、cli の TemplateRenderer が埋め込む `window.INSIGHT_DATA` を
//   型付きで参照できるようにするためのもの（Java にはない仕組み）。
// - 【推測】import パスの `../../../src/services/...` はこのパッケージ内には実在しない。
//   `import type` はビルド時（esbuild/vite）に丸ごと消されるため実行には影響しないが、
//   単体の型チェックでは解決できない可能性がある。
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { InsightData } from '../../../src/services/insight/types/StaticInsightTypes';
import type { QualitativeInsights as QualitativeData } from '../../../src/services/insight/types/QualitativeInsightTypes';

declare global {
  interface Window {
    React: typeof import('react');
    ReactDOM: typeof import('react-dom/client');
    Chart: any;
    html2canvas: any;
    INSIGHT_DATA: InsightData;
  }
}

export type { InsightData, QualitativeData };
