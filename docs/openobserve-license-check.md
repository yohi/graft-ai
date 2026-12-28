# OpenObserve 利用条件確認

- 確認日: 2026-12-27
- 対象バージョン: OpenObserve v1.3.0
- 採用エディション: **OpenObserve OSS Edition（AGPL-3.0）**
- 確認ソース:
  - [Enterprise License Agreement](https://openobserve.ai/legal/enterprise-license/) (Last updated: September 5, 2026)
  - [License and Pricing](https://openobserve.ai/docs/enterprise-setup/license-and-pricing/) (Updated Dec 4, 2026)
  - [Environment Variables Reference](https://openobserve.ai/docs/administration/configuration/environment-variables/) (Updated Dec 22, 2026)
  - OpenObserve ソースコード (Context7 / GitHub)

## 1. 採用決定

**OpenObserve OSS Edition（AGPL-3.0）を採用する。**

Enterprise Edition は採用しない。理由:
- EULA が B2B 専用であり、個人用途を明示的に除外している。
- 無料利用時に外部 Telemetry 送信が必須（無効化不可）。
- 無料利用継続性がベンダーの判断に依存する。
- graft-ai の現時点の要求に Enterprise 固有機能が必須とは確認されていない。

## 2. OSS 版のライセンス条件

- ライセンス: **AGPL-3.0**
- OpenObserve 本体は改変しない。
- 公式 OSS コンテナイメージを使用する。
- バージョンおよびイメージ digest を固定する。
- graft-ai とは標準プロトコル（OTLP/HTTP、gRPC、Loki push）および公開 API を通じて連携する。
- OpenObserve のソースコードを graft-ai へ組み込まない。
- graft-ai の既存ライセンスは変更しない。

### AGPL-3.0 に関する注意

AGPL-3.0 は、ネットワーク越しにソフトウェアを利用する場合にソースコード公開義務が生じる可能性がある。本 Task では:
- OpenObserve 本体は改変しない。
- graft-ai のソースコードを OpenObserve と統合しない。
- OpenObserve は loopback / 隔離内部ネットワークで待ち受け、外部には公開しない。

上記により、本プロジェクトの既存ライセンスに AGPL の義務が及ぶ可能性は低いが、法的判断は利用者の責任で行うこと。

## 3. Telemetry 設定

OSS 版では `ZO_TELEMETRY=false` を設定し、外部 Telemetry を無効化する。

- 既定の Telemetry URL: `https://e1.zinclabs.dev`（無効化時は送信されない）
- 環境変数: `ZO_TELEMETRY=false`
- 無効化の有効性は隔離環境で確認する（実際に外部通信が発生しないか、プロセス内のログ・設定で確認）。

## 4. Enterprise 版の非採用理由（記録）

Enterprise 版の利用条件確認結果は以下の通り:

| 項目 | Enterprise 版 | OSS 版 |
|---|---|---|
| ライセンス | EULA（B2B 専用） | AGPL-3.0 |
| 無料枠 | 50 GB/日まで | 無制限 |
| Telemetry | 必須・無効化不可 | `ZO_TELEMETRY=false` で無効化可能 |
| 利用継続 | ベンダーが 30 日通知で終了可能 | AGPL に基づく |
| 個人用途 | EULA で明示的に除外 | AGPL に基づく |

## 5. Owner 承認

以下について、本 Task において Owner 承認を得た:

- [x] OpenObserve OSS Edition v1.3.0 の公式コンテナイメージをダウンロード・起動すること
- [x] `ZO_TELEMETRY=false` を設定し、外部 Telemetry を無効化すること
- [x] OpenObserve 本体を改変せず、標準プロトコルで連携すること
- [x] 既存 graft-ai ライセンスを変更しないこと

## 6. 参考リンク

- [OpenObserve Downloads](https://openobserve.ai/downloads/)
- [OpenObserve OSS Docker Image (Docker Hub)](https://hub.docker.com/r/openobserve/openobserve)
- [OpenObserve ECR Public Gallery](https://gallery.ecr.aws/zinclabs/openobserve)
