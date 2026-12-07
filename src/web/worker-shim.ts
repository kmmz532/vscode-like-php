// php-cli-wasm の *-cli-web ビルドはメインスレッド向けで、初期化時に document / window を参照する
// （Emscripten の HTML イベント周りのテーブル）。Worker には無いので、参照だけ通る最小のスタブを置く。
// PHPの実行では DOM を使わないため、中身は空でよい。
const scope = globalThis as unknown as Record<string, unknown>;
if (typeof scope.window === "undefined") scope.window = globalThis;
if (typeof scope.document === "undefined") {
  const noop = () => undefined;
  scope.document = {
    addEventListener: noop,
    removeEventListener: noop,
    getElementById: () => null,
    querySelector: () => null,
    currentScript: null,
    body: { style: {} },
    documentElement: { style: {} },
  };
}
export {};
