# OpenObserve ローカル統合

[English](openobserve-local-integration.md)

> [!NOTE]
> この文書は英語版の日本語訳です。内容が異なる場合は英語版を正とします。

OpenObserve OSS v1.3.0（AGPL-3.0）をセルフホストの OTel スタックに追加し、
Alloy から Traces／Logs／Metrics を配送します。Tempo、Loki、Prometheus、
Grafana、Analytics PostgreSQL、Metabase はそのまま維持します。

## 前提

- Docker（Compose v2.24.4 以降）、`make`、`curl`、`jq`、`openssl`、Go 1.26.6。
  Go は合成 Protobuf fixture の生成に使い、外部接続は行いません。
- 初回の fixture 生成前に `deploy/otel/alloy` で一度 `go mod download` を
  実行して Go module cache を準備します。その後の生成は `GOPROXY=off` で
  完了できます。
- 既存スタックの Secret が `deploy/otel/secrets/` にあること
  （`otel_ingest_token`、`otel_hmac_key`、`grafana_admin_password`）。
  [Free Tier AI Gateway + OTel](free-tier-ai-gateway-otel.md) を参照してください。
- すべてのコマンドはリポジトリのルートで実行します。

## 通常運用

```bash
make observability-setup
make observability-up
make observability-smoke
make observability-status
```

`observability-setup` は OpenObserve を起動し、既存の Root と Alloy の
Credential を再利用します。存在しない場合だけ生成します。
`observability-up` は未起動の Tempo、Loki、Prometheus を起動し（稼働中の
Backend は再作成しません）、必須の OpenObserve 配送 overlay を指定して Alloy
を再作成します。配送の有効化中は受信が一時停止し、Queue 内のデータが失われる
可能性があります。
既存 Alloy Credential が拒否された場合や形式が不正な場合は保持したまま停止し、
自動で交換・ローテーションしません。

UI は `http://127.0.0.1:5080` です。ログイン情報は
`deploy/otel/secrets/openobserve.env` にあります。

OpenObserve 配送を無効にして OpenObserve コンテナだけを停止する場合は、
次を実行します。他の Backend と Volume は変更しません。

```bash
make observability-down
```

既存の `openobserve-*` と `otel-*` target も引き続き利用できます。通常運用で
これらを個別に実行する必要はありません。

### 外部 Access smoke

通常の `observability-smoke` は隔離したローカル Compose project を使います。
Cloudflare や実運用 stack へは接続しません。Access／Tunnel endpoint を明示し、
合成 OTLP/HTTP Protobuf Trace を1件だけ送るには、専用 target を使います。

```bash
export OTEL_SMOKE_EXTERNAL_URL='https://<your-otel-host>/v1/traces'
make observability-smoke-external
```

Access Client ID、Access Client Secret、受信 Bearer token は画面に表示せず対話入力
します。応答 header と本文は表示しません。HTTP 2xx は受信確認のみです。Backend
配送や Canary 非保存の確認ではありません。ローカル smoke は OpenObserve の
Traces／Logs／Metrics、Tempo、Loki、Prometheus への配送を確認します。外部 smoke
後の実運用 Backend 確認は、対応する Trace を実 Backend で確認するまで未検証です。

Setup では一意な Trace ID／Span ID、Input 23 token、Output 11 token、Total 34
token、183 ms の合成 span と、合成 Prompt／Completion Canary を生成します。
ローカル smoke は対象データを確認し、取得した検索応答に両方の Canary がない場合にだけ
Backend を PASS とします。これは全レコードや全 Backend を検索した保証ではありません。
確認不能や反映待ちの終了は SKIP または UNVERIFIED とし、成功扱いしません。

### 更新

```bash
git pull --ff-only
make observability-up
make observability-smoke
```

### Cloudflare 初回設定 checklist

- 既存 Tunnel を再利用し、接続先が Alloy の受信 endpoint であることを確認します。
- UI hostname を既存 Access application で保護します。
- 受信 hostname に OTel Service Auth を設定します。
- 2つの DNS hostname が想定した Tunnel へ到達することを確認します。
- Gateway Exporter の encoding に Protobuf を選びます。
- Exporter に Access Service Token header と、受信側の `Authorization: Bearer ...`
  header を設定します。

| `deploy/otel/secrets/` のファイル | 内容                                          | 利用元                    |
| --------------------------------- | --------------------------------------------- | ------------------------- |
| `openobserve.env`                 | Root ログイン（初回のみ生成し、上書きしない） | OpenObserve、セットアップ |
| `openobserve-alloy.env`           | Alloy の `Authorization` ヘッダーのみ         | Alloy                     |
| `openobserve-alloy.env.previous`  | 交換前のヘッダー。復旧用に保持                 | なし                      |

Root のメールアドレスを指定する場合は、初回の `openobserve-up` の前に
`OPENOBSERVE_ROOT_EMAIL` を設定します。

## 有効化・無効化・起動・停止

| 操作                               | コマンド                   |
| ---------------------------------- | -------------------------- |
| 配送の有効化                       | `make openobserve-enable`  |
| 配送の無効化                       | `make openobserve-disable` |
| OpenObserve の起動                 | `make openobserve-up`      |
| OpenObserve コンテナのみ停止・削除 | `make openobserve-down`    |
| 状態確認                           | `make openobserve-status`  |
| OpenObserve のログ追跡             | `make openobserve-logs`    |
| 隔離した E2E テスト                | `make openobserve-smoke`   |

利用をやめる場合は、先に配送を無効化してから停止します。配送が有効なまま
停止すると、Alloy は OpenObserve 向けデータの再試行と破棄を続けます。

配送の定義は `deploy/otel/docker-compose.openobserve-delivery.yml` にあります。
**`docker compose -f deploy/otel/docker-compose.yml up -d` を単独で実行すると、
この定義なしで Alloy が再作成され**、配送が気付かないうちに無効になります。
代わりに `make observability-up` または `make openobserve-enable` を使ってください。

有効化と無効化は Alloy を再作成します。受信が短時間停止し、Alloy の
キューに残っていたデータは、どの配送先の分も失われる可能性があります。

## 配送とデータ範囲

OpenObserve 配送は opt-in です。3 つのendpoint変数が未設定の場合、Alloyは
OpenObserve配送先を作りません。配送するのは既存pipelineと同じredaction・許可
リスト適用後のデータです。認証済みOTLPデータはdecode直後、Alloyのメモリ内
受信Queueへ入る前に安全化します。Prompt／Completion、message／content、reasoning、
tool arguments／results、metadata、未知の属性はmaskせず削除します。Span Eventと
その属性は内部表現へコピーしません。Span nameは完全一致の`cf.aig.request`だけを
残し、Status messageはすべて破棄します。TraceとLogは既存samplerを共有し、Metricsは
既存のsampling非依存集計を維持します。

この保証の開始点はAlloyの受信境界です。Alloyへ届く前のCloudflare AI Gateway、
Dedicated OTel Worker、D1、Cloudflare Queueで本文が保存されないことは、このローカル
統合では確認・保証しません。Alloy側の保証から上流の本文非保存を推定しないでください。
Repository内のDedicated OTel Workerは、credentialをmaskした後もingress本文を保持し、
そのenvelopeを設定済みpayload store（コード上の既定値はD1）へ書き込みます。
これは実運用設定を示すものではありませんが、別途変更・検証するまでは、この経路を本文
非保存として扱えないことを示します。

TracesとMetricsはOTLP/HTTP protobufを使います。Logsは既存Loki push形式を使い、
`graft_ai_llm_logs` streamへ `model`、`status_code`、`env`、`gateway` labelを
付けます。OpenObserveには独立したメモリ内backend queueがあります。Tempo、Loki、
Prometheusのqueueと配送先は独立したままで、Alloy再起動後のqueue保持はありません。

OTLP入力に存在する場合、Alloy Trace allowlistはscalarのGenAI provider、request／
response model、operation、token usage、cost属性を保持できます。Request modelを
Response modelとして補完しません。不明な値は生成せず、OpenObserveのmodel pricing取得は
無効のままです。

### 設定値

シェルで export するか、`make` に渡してください。Credential 生成スクリプトは
`deploy/otel/.env` を読みません。

| 変数                                                 | 既定値                                          |
| ---------------------------------------------------- | ----------------------------------------------- |
| `OPENOBSERVE_HTTP_PORT`                              | `5080`（`127.0.0.1` にバインド）                |
| `OPENOBSERVE_ORG`                                    | `default`                                       |
| `OPENOBSERVE_CPU_LIMIT` / `OPENOBSERVE_MEMORY_LIMIT` | `1.0` / `2G`                                    |
| `OPENOBSERVE_TOKEN_NAME`                             | `graft-ai-alloy`                                |
| `OTEL_COMPOSE_FLAGS`                                 | 空。下記の override などの追加 Compose ファイル |
| `OTEL_EXPECTED_LAN_ADDRESS`                          | 未設定。公開する場合に Alloy の bind address と照合 |
| `OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS`                | 未設定。Tunnel profile 外の override address を照合 |

Setup と Status は Alloy の Trusted Proxy が cloudflared の設定 address を含むか
確認します。運用 override で cloudflared の IP を変更する場合は、
`OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS` にその address を指定してください。未指定時は
override の照合結果が UNVERIFIED です。基本 Compose の contract は `otel-validate`
でも確認します。運用 override で Alloy の host port を公開する場合は、
`OTEL_EXPECTED_LAN_ADDRESS` に意図した bind address を指定してください。未指定時の
address 照合結果は UNVERIFIED です。個人環境の address は固定値にしません。

### サブネットの競合

スタックは `172.30.0.0/24` を使います。Docker が `Pool overlaps` を返す場合は、
サブネットと依存アドレスをまとめて変更するローカルの override を、Git 管理外で
用意します。

```yaml
# my-subnet.yml
services:
  alloy:
    environment:
      OTEL_TRUSTED_PROXY_CIDRS: 192.168.250.10/32
  cloudflared:
    networks:
      otel:
        ipv4_address: 192.168.250.10
  smoke:
    networks:
      otel:
        ipv4_address: 192.168.250.20
networks:
  otel:
    ipam:
      config: !override
        - subnet: 192.168.250.0/24
```

Compose を使うすべての `make observability-*` と `make openobserve-*` target に
`OTEL_COMPOSE_FLAGS="-f my-subnet.yml"` を指定してください。

## Dashboard

UI で `deploy/otel/openobserve/dashboards/llm-overview.json` を取り込みます。
**ダッシュボード → インポート → ファイルをアップロード → インポート** の順です。
取り込むたびに新しいコピーが作られるため、更新時は古いものを削除します。

30 秒ごとに自動更新し、直近 1 時間を表示します。

| パネル                   | データと意味                                                          |
| ------------------------ | --------------------------------------------------------------------- |
| Traces、Logs             | 時間区間ごとの件数                                                    |
| Requests and HTTP errors | Metrics。エラーは HTTP 4xx と 5xx                                     |
| Request latency          | request span の P50 と P95                                            |
| Services                 | `service.name` ごとの Trace 数、Span 数、エラー Span 数、最終観測時刻 |
| Span names               | Span 名ごとの件数、エラー数、処理時間                                 |

Trace を元にするパネルは、サンプリングされた Trace のみが対象です
（`OTEL_SAMPLING_RATE`）。対象の stream にデータが届くまで、パネルはエラーを
表示します。

## Ingestion Token の権限範囲と失効

Alloy は organization の **Ingestion Token** を使います。データの送信は
できますが、読み取り、検索、ユーザー、Dashboard、token の各 API は `401` を
返します。Root ログインではありません。
OpenObserve OSS v1.3.0 では、`o2oi_` で始まるtoken値をBasic認証のpasswordに、
メール形式ではないtoken名をusernameに使います。セットアップスクリプトがRoot
認証情報を送る先はHTTP loopback URLだけです。メール形式のtoken名やuser/service
account認証情報は拒否します。token認証または任意endpointが未設定・不正の場合、
AlloyはOpenObserve配送だけを無効化し、Tempo、Loki、Prometheusは維持します。

Setup、smoke、AlloyのOpenObserve clientはproxy環境変数・設定ファイルを使わず、
redirectも追従しません。これは対象requestだけの制約であり、process全体やcontainer
全体のegress隔離を保証するものではありません。

OpenObserve は `default` という有効な token も自動作成します。graft-ai は
使わないため、他で不要なら **IAM → Ingestion Tokens** を開き、`default` を選んで
**Disable** を押し、状態が無効になったことを確認してください。

### Ingestion Token の安全な交換

Setup が既存 Credential の拒否（HTTP 401／403 を含む）を報告した場合は停止します。
ガードは `openobserve-alloy.env` を保持し、自動交換・ローテーションしません。既存
ファイルと OpenObserve のデータ Volume を一緒に保全してください。Volume には初回起動時の
Root ログイン情報が保持されるため、先に旧 token を無効化しないでください。

Owner が交換用 token の準備を承認した場合は、既存 Root Credential を使い、別の staging
directory で事前検証します。Alloy が使う有効な Credential ファイルは変更されません。

```bash
replacement_name='graft-ai-alloy-next'
stage_dir="$(mktemp -d)"
chmod 700 "${stage_dir}"
cp deploy/otel/secrets/openobserve.env "${stage_dir}/openobserve.env"
chmod 600 "${stage_dir}/openobserve.env"
OPENOBSERVE_SECRETS_DIR="${stage_dir}" \
  OPENOBSERVE_TOKEN_NAME="${replacement_name}" \
  bash deploy/otel/scripts/prepare-openobserve-credentials.sh
```

Credential の内容は表示せず、実行結果だけを確認します。交換前に有効な
`openobserve-alloy.env` を mode 600 で staging directory に保全します。

```bash
cp deploy/otel/secrets/openobserve-alloy.env \
  "${stage_dir}/openobserve-alloy.env.previous"
chmod 600 "${stage_dir}/openobserve-alloy.env.previous"
```

スクリプトの loopback ingest 検証に合格した後、Owner が明示的に `openobserve-alloy.env` を staging 側のファイルと交換し、
同じ `OPENOBSERVE_TOKEN_NAME` を指定して配送を有効化します。交換中も旧ファイルと旧 token は
保持してください。

交換後は実運用 Backend で配送を確認します。外部 smoke の HTTP 2xx は ingress 受信の確認のみで、
配送確認ではありません。Owner が Backend 配送を確認した後に限り、**IAM → Ingestion Tokens**
を開き、旧 token を名前で選んで **Disable** を押し、状態が無効になったことを確認してください。
`make openobserve-disable` は配送を停止するだけで、ingestion token 自体は無効化しません。
配送を確認できない、または不完全な場合は **HOLD** とし、旧 token を有効なままにして両方の
Credential ファイルと Volume を保全してください。隔離したローカル smoke の結果を実運用配送の
確認として扱わないでください。

## Volume とデータの保護

- データは永続 `graft-ai-otel_openobserve-data` Volume に保存されます。Compose
  設定は `ZO_COMPACT_DATA_RETENTION_DAYS=30` ですが、payload保持の実測は未実施で、
  30日例外のOwner承認記録も確認できていません。これは未検証の設定値であり、
  保持保証ではありません。
- このスタックに対して **`docker compose down -v` や `docker volume rm` を
  実行しないでください**。`make openobserve-down` はすべての Volume を残します。
- Volume は初回起動時の Root ログインを保持します。`openobserve.env` を一緒に
  保管してください。新しく生成したファイルではログインできません。
- バックアップと復元の手順は未検証です。

## 外部通信

通常運用では、OpenObserve に外向きの接続は不要です。Compose で次を設定して
います。

| 設定                             | 未設定の場合の通信                                                   |
| -------------------------------- | -------------------------------------------------------------------- |
| `ZO_TELEMETRY=false`             | `e1.zinclabs.dev` への利用状況テレメトリー                           |
| `ZO_MMDB_DISABLE_DOWNLOAD=true`  | `geoip.zinclabs.dev` の GeoIP データ確認と取得                       |
| `ZO_MODEL_PRICING_ENABLED=false` | 起動時と 6 時間ごとの `raw.githubusercontent.com` のモデル価格表取得 |

下の 2 つはテレメトリー内容を含まない単純な `GET` ですが、ホストの IP
アドレスと時刻は相手に伝わります。無効化すると GeoIP 付与と OpenObserve
自身のコスト計算が使えなくなります。graft-ai はクライアント IP を送らず、
コストを自身で報告するため、どちらも使いません。イメージの取得と Alloy の
ビルドにはネットワーク接続が必要です。

## 障害の切り分け

| 症状                               | 確認内容                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 何も届かない                       | `docker compose -f deploy/otel/docker-compose.yml logs alloy` で `backend request failed backend=openobserve-…` を確認                |
| 原因別の失敗数                     | Grafana から Prometheus の `otel_backend_export_failures_total`（`backend`、`status_class`）                                          |
| `status=401`                       | `make openobserve-enable` を実行。無効化した token は上記を参照                                                                       |
| `Root login was rejected`          | `openobserve.env` が Volume と一致しないため、元のファイルを復元                                                                      |
| 実行ごとに結果が変わる、時々 `401` | 2 つのスタックが Docker ネットワークを共有し、`alloy` や `openobserve` がどちらにも解決されている。スタックごとにネットワークを分ける |
| `Pool overlaps`                    | サブネットの競合を参照                                                                                                                |
| パネルが空                         | 時間範囲、サンプリング、配送が有効かを確認                                                                                            |

`make openobserve-smoke` は実行ごとに専用Compose project、ネットワーク、Volume、
一時的な認証情報を作ります。起動を試みた後は、その実行が所有するprojectだけを
cleanupします。portまたはsubnetが競合した場合は失敗し、別projectやVolumeは削除
しません。既定subnetは `172.28.231.0/24` です。
`OPENOBSERVE_SMOKE_SUBNET_PREFIX` で変更できます。

## Rollback

```bash
make openobserve-disable
make openobserve-down
```

Tempo、Loki、Prometheus への配送は継続します。OpenObserve の Volume、認証
情報、Dashboard は残り、`make openobserve-up` と `make openobserve-enable` で
元に戻せます。

## 制約

- **OpenObserve の障害中のデータは失われ、再配送されません。** 各データは
  数秒以内に 3 回試行するだけです（応答がないサーバーでは、試行ごとに 10 秒の
  タイムアウトが加わります）。キューはメモリ上にあり、Alloy の再起動で
  失われます。他の配送先には影響しません。
- OpenObserve の Trace では HTTP ステータスを検索できません。OpenObserve が
  `status_code` 列を Span ステータスに使うためです。Metrics と Tempo には
  HTTP ステータスが残ります。
- agent 名、session ID、tool 名は収集していません（既存の属性許可リスト）。
  Agent の状況は Span 名と親子関係でのみ確認できます。
- Trace と Log の関連付けは、Log の `message` 内の `trace_id` を検索します。
- OTLPのHTTP 200でも部分成功を表す場合があります。Alloy dispatcherは上限付き応答
  fieldだけを観測し、部分受理されたrequestを再送しません。error textは記録せず、
  Loki pushは別のHTTP契約として扱います。
- 未検証: 高負荷、30 日間の保持、重複や不正な入力、Cloudflare Tunnel 経由の
  アクセス。

## 将来の Cloudflare 公開方針

このローカル統合では設定も承認もしていません。この節は将来向けの確認事項であり、
公開の承認ではありません。別途公開が承認された場合は、次の方針に従います。

1. Cloudflare **Free** プランと既存の managed Tunnel を使います。先に現行の
   プラン上限を確認し、有料機能や従量課金は追加しません。
2. public hostname より**先に** Cloudflare **Access** アプリケーションを
   作成します。既定で拒否し、指定した Owner の ID だけを、`/api/` を含む
   すべてのパスで許可します。
3. hostname の転送先は `http://openobserve:5080` とし、ホストのポートは
   `127.0.0.1` のままにします。
4. OpenObserve のログインを 2 層目として維持します。Root や Ingestion Token の
   認証情報は公開しません。
5. Alloy は内部ネットワークで配送を続けます。そのための OpenObserve の取り込み
   経路は公開しません。
