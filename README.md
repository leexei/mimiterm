# MimiTerm 🐈‍⬛

Claude Code ネイティブなターミナル。タブを日付グループで整理し、各タブのClaudeの状態（考え中/応答待ち/コンテキスト%）を可視化する。内蔵MCPサーバー経由で、Claude自身がタブ整理・スケジュール・外観・ブラウザペインの操作を行える（**ターミナルへコマンドを投入するMCPツールは持たない**。後述のセキュリティ節を参照）。セッションの実体はtmuxが保持するため、アプリを再起動しても消えない。

> **このREADMEはAI（Claude Code）に読ませてセットアップさせる前提で書かれています。**
> 手元のClaude Codeに「このリポジトリのREADMEに従ってMimiTermをセットアップして」と依頼してください。

## 主な機能

- **タブ×グループ管理**: 日付等のグループに折りたたみ・D&D移動/並び替え。状態は `~/.mimiterm/state.json` に永続化
- **tmuxバックエンド**: 1タブ=1 tmuxセッション。アプリ終了はdetachのみで、プロセスは生き続ける
- **Claude状態の可視化**: タブ毎に ✳考え中（4信号検出） / 📋plan停止 / ●応答待ち / ⚙他プロセス実行中、コンテキスト%バッジ、⏳再開予定日
- **アカウント状態**: サイドバー下部に5h/7日レート制限バー（リセットまでの残り時間つき）
- **通知**: タブが「考え中→応答待ち」に変わった時と、コンテキスト使用率が70%を超えた時にmacOS通知（クリックでそのタブへジャンプ）。Dockアイコンに応答待ちタブ数のバッジを表示。フォーカス中のタブの応答待ち通知は抑制される
- **タブの自動整理**（任意・`setup.sh autoschedule` で有効化）: Claude Code の Stop hook で応答文から「別日にやる」意図を検出し、日付が読み取れれば再開予定日を設定してその日付グループへ自動移動、曖昧なら 🤔 バッジのみ付与。判定は正規表現のみで追加のAI呼び出しは行わない
- **予定日の自動区切り**: 各グループ内のタブを再開予定日で 今日 / 明日 / 今週（明後日〜7日後） / それ以降 / 未定 に区切って表示。日付が変われば自動で移り、予定日を過ぎたタブは「今日」の先頭に赤で出る。並びは表示だけで、タブの保存データは変えない（予定日つきのタブが無いグループには見出しを出さない）
- **入力待ちの印**（任意・`setup.sh attention` で有効化）: Claude Code のフックで、許可ダイアログ・AskUserQuestion の質問（🙋）、使用上限での停止（⛔）・API接続断/サーバーエラーでの停止（🔌）をタブに脈打つ印で表示し、そのタブを見ていなければ macOS 通知を1回出す。入力欄に未送信の文字が3分残ったタブ（✍️）も検知する。印は既存の絵文字バッジとは別枠。回答・入力・Enter/Esc で自動的に消える。Dock バッジとDockメニューにも入力待ちタブを最優先で出す。さらに司令塔タブ（`state.json` の `settings.attentionRelayTab` にタブID/タブ名/tmuxセッション名、未設定なら登録済みの司令塔タブ）へ「タブ名・種類・いつから・メッセージ冒頭・タブリンク」を1行で送る。送るのは待ちが20秒続いた時と10分解消しない時の2回だけで、送り先タブ自身の待ちは除く。送り先にダイアログが出ている・入力欄に文字がある時は送らずに溜めておく。送り先自身が上限・接続断（⛔/🔌）で止まっている間は送らずに保留し、復帰した時点で「今止まっているタブ一覧」を1通だけ送る（保留中に解消した待ちは載せない）。送信記録は `~/.mimiterm/attention/relay.jsonl`
- **今日パネル**: 今日の予定と空き時間、再開予定日（`schedule_tab`）が来たタブを表示。予定は `~/.mimiterm/calendar-cache.json` から読む（後述。アプリ自身はカレンダーへアクセスしない）。空き時間は 09:00〜18:00 の窓（現在時刻以降）を基準に算出（現状は固定値）
- **クイックコマンドバー**: ワンクリックでコマンド注入。Claude実行中/シェルでセット自動切替
- **セッションインポート**: 過去のClaude Codeセッションを選んで `claude --resume` 付きタブを生成
- **タブリンク**: ターミナル出力中の `mimiterm://tab/<タブID>` リンク（OSC 8ハイパーリンク）をクリックするとそのタブへ切り替わる。タブIDは `list_tabs` の `link` フィールド参照。貼り方: `printf '\e]8;;mimiterm://tab/<タブID>\e\\表示テキスト\e]8;;\e\\\n'`。存在しないタブはトーストで通知
- **埋め込みブラウザ**: SSOセッション永続のブラウザペイン。選択テキストをClaude入力欄へ引用注入
- **ハンドオフ**: ターミナル下部のステータスバーに現在タブのコンテキスト使用率と「🔀 ハンドオフ」ボタン。70%を超えるとボタンが強調表示され、押すと「スナップショットを書いて新しいタブへ引き継ぐ」依頼がClaudeへ送られる（新タブ作成はMCPの `create_tab` が担う）
- **回答のクリーンコピー**: ステータスバーの「📋 回答をコピー」で直近のClaudeの回答をクリップボードへ。画面の選択範囲ではなく **transcript（JSONL）の生テキスト**を使うため、レンダラーが付ける行頭スペース・`⏺`/`⎿`・表の罫線・折り返し改行・NBSPが一切混ざらない。クリック=末尾のコードブロック、Shift+クリック=回答全文
- **司令塔タブ**（任意・`setup.sh conductor` で有効化）: 1つのタブを司令塔にして、そこのClaudeから他のタブのClaudeへ仕事を振り、各タブの「許可待ち・質問待ち・プラン承認待ち・ターン終了」を集めて説明させる（後述）。サイドバーの「おまかせ🚀」で、どのタブを見ていても司令塔タブへ進行GOの定型文（既定「おまかせで進めて」・`settings.omakaseText` で変更可）をワンクリックで送れる（司令塔タブ未登録・ダイアログ表示中・入力欄に未送信の文字がある時は送らずトーストで知らせる）
- **会話ビュー**（司令塔タブ・中継先タブ限定）: クイックバー右端の 📜 で、そのタブの Claude Code 会話を transcript（JSONL）から構造表示する併置ペインを開く。他タブとのやりとり（`【タブ名→…】` などの定型シグナル・待ち中継の1行・別セッションからのメッセージ）はデフォルトで折りたたみチップになり、ユーザーとの本来の会話だけを追える。折りたたんだ受信に対する応答でも、そのターンの最後の応答だけは常にチップの外に展開表示される（チップに入るのは途中経過のみ）。チップはクリックで展開でき、検索は折りたたみの中も対象（隠すだけで消さないので、遡って探すのはターミナルより速い）。ターミナル表示そのものには手を入れない。折りたたむパターンは `settings.convo.foldPatterns` で追加できる。本文は Markdown を展開して表示する（見出し・太字/斜体/打ち消し・インライン/フェンスコード・リスト・引用・表・罫線・`[ラベル](URL)` リンク。`src/convo-markdown.js` の安全なサブセットパーサで、HTML は一切解釈しない）
- **会話ビューのメイン表示（反転モード）**: 会話ビューの「⇄ メイン表示」で、会話ビューを主役に・生ターミナルを右の控え（🖥ボタンで出し入れ）に反転できる。ヘッダにコンテキスト%・モデル・許可モードを表示し、下部の入力欄から Claude へ送信できる（HTMLネイティブ入力なので日本語IME・ペーストが素直。文字とEnterを分けて送り、入力欄が空になったかを検証して再送する）。許可ダイアログ・AskUserQuestion などの対話UIは生ターミナル側にしか出ないため、タブに入力待ちの印が立ったらコンソールを自動で出す。応答は transcript 由来なのでブロック単位で表示される（TUIの文字ストリーミングよりワンテンポ遅れる）。「⇄ ドロワーに戻す」でいつでも元に戻る。`~/.mimiterm/avatars/user.png` / `assistant.png` を置くと吹き出し横に丸アバターが出る（任意・無ければラベルのみ）。`~/.mimiterm/splash/typing.mp4` を置くと、生成中・確認待ちのインジケーターに小さくループ再生される（任意・無ければドットのみ。非表示中は pause）
- **エージェントの目印**: Claude以外のエージェントCLIが動いたことのあるタブに、消えない目印（ラベルの頭文字）を付ける。目印のあるタブは司令塔の対象外になる
- **内蔵MCPサーバー（23ツール）**: タブ作成・整理・スケジュール・外観・ブラウザの読取/クリック/入力/ブックマーク・クリップボード書き込みをClaudeから操作可能

## 前提条件

- macOS (Apple Silicon)
- Homebrew / Node.js v20+ / Claude Code CLI
- tmux（なければセットアップスクリプトが導入）

## セットアップ手順（AI向け）

```sh
git clone https://github.com/leexei/mimiterm.git && cd mimiterm
scripts/setup.sh all        # 依存確認 → ビルド → /Applications へ配置 → statusline設定
open /Applications/MimiTerm.app
scripts/setup.sh mcp        # アプリ初回起動後にMCP登録（トークンが生成されてから）
```

**クローンしたディレクトリはセットアップ後もそのまま残してください。** statusline設定がこのディレクトリ内のスクリプトを絶対パスで参照します（移動・削除するとstatuslineが壊れます）。移動した場合は `~/.claude/settings.json` の `statusLine.command` のパスを手で新しい場所に直してください。

各ステップの内容（個別実行可: `deps` / `build` / `app` / `statusline` / `mcp`）:

| ステップ | やること | 副作用・変更されるもの |
|---------|---------|----------------------|
| deps | brew/node/claude確認 | tmuxがなければインストール |
| build | npm install + node-ptyのElectron向けrebuild（CLT破損時はSDK直指定で自動リトライ） | なし |
| app | パッケージして `/Applications/MimiTerm.app` へ | 既存MimiTerm.appを上書き（**実行中の場合は先に終了すること**） |
| statusline | `~/.claude/settings.json` のstatusLineをtapに変更 | 変更内容: (1) 初回のみ `settings.json.mimiterm-backup` を作成 (2) 既存statuslineがあればチェーン先（`~/.mimiterm/statusline-chain.sh`）に退避して表示を維持 (3) statusLine.commandをtapに書き換え |
| mcp | `claude mcp add --scope user` でMimiTerm MCPを登録 | user scopeのMCP設定に `mimiterm` が追加される |
| autoschedule（任意） | `~/.claude/settings.json` の `hooks.Stop` にタブ自動整理フックを追加 | 応答完了時にMimiTermのタブが自動で日付グループへ移動する。`all` には含まれないので必要な人だけ実行 |
| attention（任意） | `~/.claude/settings.json` に入力待ち検知フック（PermissionRequest / PreToolUse(AskUserQuestion) / Notification / StopFailure と解除用の UserPromptSubmit / PostToolUse 等）を async で追加 | 実行前に `settings.json.attention-backup-<日時>` を作成。観測ログ（イベント名・時刻・tool_name 等のみ、入力本文は記録しない）を `~/.mimiterm/attention/events.log` に残す |

| conductor（任意） | 司令塔タブ用のhook（`Notification` / `Stop` / `PreToolUse`）を `~/.claude/settings.json` に追加し、`~/.mimiterm/conductor/` に指示文とスクリプトへのリンクを置く | 司令塔タブが登録されている間だけ、各タブのイベントが `~/.mimiterm/conductor/events.jsonl` に書かれる。`all` には含まれない |

セットアップ後、AIはユーザーに以下を伝えること:
- Gatekeeperに「開発元を確認できない」と言われたら: 右クリック→開く、または `xattr -dr com.apple.quarantine /Applications/MimiTerm.app`
- MCPは新しいセッション（または `/mcp` 再接続）から有効
- statusline経由の情報のため、タブのコンテキスト%はそのタブ内でClaudeが1回以上応答してから表示される

## 設定（`~/.mimiterm/state.json` の `settings`）

すべて任意。**アプリを終了してから**編集すること（起動中に編集すると上書きされる）。

| キー | 型 | 既定 | 説明 |
|-----|-----|------|------|
| `claudeModel` | string | 未設定（注入なし） | 設定時、タブのシェルに `ANTHROPIC_MODEL=<値>` を注入。**組織のモデルポリシーがある場合は自組織のルールを確認の上、自己判断で設定すること** |
| `autoTrustImports` | bool | false | セッションインポート時にそのディレクトリのClaude trustダイアログを事前承認する。**有効時は `~/.claude.json` を書き換える** |
| `notifications` | bool | true | 応答待ち・コンテキスト70%超のmacOS通知とDockバッジ。`false` で無効化 |
| `background` / `backgroundOpacity` | string / number | 未設定 / 0.25 | ターミナル背景画像とその見え具合。MCPの `set_background` で設定される |
| `quickCommandsByMode` | object | 未設定（組込みセットを使用） | クイックコマンド（UI上で編集可能なので直接編集は不要） |
| `browser.bookmarks` | array | 未設定（空として扱う） | ブックマーク（UI/MCPで編集可能） |
| `sidebarWidth` | number | 未設定（240px） | 左サイドバーの幅。サイドバー右端の境界をドラッグで変更、ダブルクリックで既定幅に戻る（UI操作で保存されるので直接編集は不要） |
| `autoNameStripPrefixes` | string[] | 未設定（何も外さない） | 自動で付くタブ名（セッション取り込み・MCPの `create_tab` / `rename_tab`）から、番号の直前にあるこれらのプレフィックスを外す。例: `["PROJ-"]` で `PROJ-123 調査` → `123 調査`。手入力のリネームには効かない |
| `pinnedTab` | object | 未設定（ボタン非表示） | よく使うタブへのワンクリック切り替えボタンをサイドバーに出す。`{"name": "タブ名", "command": "実行コマンド", "group": "グループ名(任意)", "label": "ボタン表示(任意)"}`。同名タブが無ければ作成してホームディレクトリで `command` を実行、あれば切り替えるだけ（コマンドが終了していれば再実行を提案） |
| `omakaseText` | string | 未設定（`おまかせで進めて`） | サイドバーの「おまかせ🚀」ボタンが司令塔タブへ送る定型文 |
| `convo.names` | object | 未設定（`あなた` / `Claude`） | 会話ビューの吹き出しに出す表示名。`{"user": "自分の呼び名", "assistant": "相手の呼び名"}` |
| `convo.foldPatterns` | string[] | 未設定（組込みパターンのみ） | 会話ビューで折りたたむ受信メッセージの正規表現を追加する（組込み: `【…】` で始まる・`[待ち` / `[復帰まとめ` / `[Cross-session ` で始まる・別セッションからのメッセージ）。例: `["^\\[BOT\\]"]` |
| `remoteHosts` | array | 未設定（ボタン非表示） | ssh 先の tmux セッションをタブで開く「🌐 リモートのセッション」ボタンを出す。`[{"name": "server", "host": "user@server.example"}]`。`host` は ssh に渡す宛先（`~/.ssh/config` の Host 名も可）。**鍵認証が通ること**が前提（一覧取得は BatchMode）。リモート側にも tmux が必要。リモートタブを閉じても相手の tmux セッションは終了しない。応答待ちの通知・コンテキスト表示・ホバープレビューはローカルのタブだけ。リモートタブは司令塔の対象外（`conductor_status` では `excluded` に入り、司令塔タブにもできない）。一覧に出るのは英数字と `._-` だけの名前のセッション。リモートでは `sh -c` で `/opt/homebrew/bin` と `/usr/local/bin` を PATH の先頭に足して tmux を探す |

### Claude以外のエージェントの再開（`~/.mimiterm/agent-sessions/<tmuxセッション名>.json`）

🚑タブ復旧は通常 `claude --resume` を提案するが、タブで動いていたのが別のエージェントCLI（Qwen Code等）なら、そのCLIのラッパーが起動時にこのファイルを書いておくと、そちらの再開コマンドを提案する。

```json
{ "label": "Qwen Code", "cwd": "/path/to/project", "resumeCommand": "qwen --resume <session-id>" }
```

- ファイル名はタブのtmuxセッション名（`tmux display-message -p '#S'`）。`[A-Za-z0-9._-]` 以外を含む名前は無視される
- **エージェントが動いている間だけ置き、正常終了したら消す**運用にすること。ファイルがあれば `claude --resume` より優先される
- `resumeCommand` は1行のみ（改行を含むと無視）。提案トーストのボタンを押した時だけ `cd <cwd> && <resumeCommand>` がタブに入力される

このファイルが見つかったタブには、ラベルを記録した**目印**が付く（`state.json` の `tab.agentMarks`）。登録ファイルが消えた後も目印は残り、そのタブは司令塔の対象外になる。消すのはタブの右クリックメニューから。

### 司令塔タブ

ユーザーは司令塔タブだけを見て、各タブの仕事は司令塔のClaudeに振ってもらう、という使い方のための機能。

```sh
scripts/setup.sh conductor   # hookの登録と ~/.mimiterm/conductor/ の配置
```

その後、サイドバーの「🎛 司令塔」を押すと司令塔タブが作られ、司令塔用の指示（`scripts/conductor-prompt.md`）を付けてClaudeが起動する。既存のタブを司令塔にする時は、タブを右クリック→「このタブを司令塔にする」。

仕組み:

| 向き | 手段 |
|------|------|
| 司令塔 → タスクタブ（指示） | Claude Code のセッション間メッセージ（`SendMessage`）。MimiTermはターミナルへ文字を流し込まない |
| タスクタブ → 司令塔（結果の報告） | 同じくセッション間メッセージの返信 |
| タスクタブ → 司令塔（止まった・終わったの通知） | hook（`scripts/conductor.py hook`）が `events.jsonl` に追記し、司令塔が `conductor.py wait` をバックグラウンドで回して受け取る |

- 通知されるのは: ツールの許可ダイアログ待ち / 選択式の質問待ち / プラン承認待ち / 入力待ち / ターン終了（最後の応答の末尾700文字つき）
- 通知されないタブ: 司令塔自身、対象外タブ、ユーザーが今見ているタブ（ウィンドウが前面で、そのタブを表示中）。司令塔タブが未登録の間は何も書かれない
- 司令塔はダイアログを代わりに押せない。どのタブが何で止まっているかを伝えるところまでで、選択は人間がそのタブで行う
- セッション間メッセージは、受け手のセッションの権限モードによっては承認待ちで保留される（Claude Code 側の仕様。`crossSessionInbound` 設定を参照）

**対象外タブ**（エージェントの目印があるタブ、または右クリックで対象外にしたタブ）は、イベントが流れず、`conductor_status` でも名前と理由しか返らない。さらに司令塔タブでは、対象外タブのtmuxセッション名・ClaudeセッションID・`~/.mimiterm/conductor/config.json` の `denyPatterns`（パスの一部。例: `["/.someagent/"]`）を含む `Read` / `Bash` / `Grep` / `Glob` / `Monitor` の呼び出しをhookが拒否する。`denyPatterns` は4文字以上のものだけ有効。これは文字列一致による歯止めであり、完全な隔離ではない（広い範囲の検索や、対象外ツール経由の読み取りまでは防げない）。

やめる時は `~/.claude/settings.json` の `hooks` から `conductor.py hook` を含む項目を消す（初回変更時のバックアップは `settings.json.mimiterm-backup`）。

### 今日パネルの予定データ（`~/.mimiterm/calendar-cache.json`）

アプリはカレンダーAPIへ直接アクセスしない。予定の取得は外部ツール（Claude セッションの Google Calendar 連携、cron スクリプト等）が行い、以下の形式でこのファイルへ書く。アプリは1分毎に読み直し、`date` が今日でないキャッシュは無視する（ファイルが無ければパネルのカレンダー部は非表示）。

```json
{
  "date": "2026-09-28",
  "updatedAt": "2026-09-28T09:00:00+09:00",
  "events": [
    { "start": "10:00", "end": "10:30", "title": "朝会" },
    { "title": "終日の予定", "allDay": true }
  ]
}
```

- `date`: このキャッシュが表す日（`YYYY-MM-DD`、ローカルタイム）
- `events[].start` / `end`: `HH:MM`（2桁ゼロ埋め）。`start` の無いイベントは終日扱い
- 終日予定はパネルの件数・空き時間計算に含まれない（ホバーの一覧には出る）

## MCPツール一覧（Claudeから使える操作）

- タブ系: `list_tabs`（dueToday/contextPct/タブリンク`link`等付き） / `create_tab`（起動コマンド指定可・ハンドオフ用） / `rename_tab` / `create_group` / `move_tab_to_group` / `collapse_group` / `set_tab_badge` / `schedule_tab` / `close_tab`（待機中のタブに /exit → tmux 終了 → タブ削除。作業中・入力待ち・司令塔・表示中のタブは拒否。`dry_run` 可。記録は `~/.mimiterm/closed-tabs.jsonl`） / `set_background`
- 司令塔系: `conductor_status`（指示してよいタブの現況と直近イベント、対象外タブの一覧） / `set_conductor_tab` / `exclude_tab_from_conductor`（対象外にするのみ。解除はUIから）
- ブラウザ系: `browser_navigate` / `browser_get_page` / `browser_get_selection` / `browser_get_styles`（セルの計算済み背景色） / `browser_click` / `browser_type` / `browser_screenshot` / `bookmark_list` / `bookmark_add` / `bookmark_remove`
- その他: `copy_to_clipboard`（貼り付け用の文面をターミナル表示を経由せずクリップボードへ）

## セキュリティに関する注意

- MCPサーバーは `127.0.0.1` のみにバインドし、Bearerトークン（`~/.mimiterm/mcp.json`、パーミッション600、定数時間比較）で認証する。ブラウザ由来のクロスオリジン要求（DNSリバインディング）は拒否する。トークンを共有・コミットしないこと
- MCPには**任意コマンド実行ツールもターミナルへの入力ツールも意図的に存在しない**。Claudeが操作できるのはタブ整理・スケジュール・外観・ブラウザペインのみ
- 埋め込みブラウザはSSOセッションを専用プロファイルに保持する。`browser_click` / `browser_type` を**SSO/MFA等の認証承認画面に使わないこと**（各ツールの説明文にも明記済み）。認証の承認は必ず人間が行う
- `claudeModel` / `autoTrustImports` / `autoTrustNewTabs` は既定OFF。有効化は各自の判断と責任で
  - `autoTrustNewTabs`: タブ作成時にそのcwd（UI新規タブはホーム）のClaude Trustダイアログを事前承認する。信頼できないリポジトリを開く運用では有効化しないこと

## 開発

```sh
npm start            # 開発起動（アプリ名がElectronになるのは仕様）
npm run deploy       # パッケージ + /Applications へ反映（MimiTerm.app実行中は先に終了）
```

**deployは必ずアプリを終了してから行い、直後に再起動すること。** 実行中のアプリの下でrsync反映すると、メインプロセスは旧コードのままレンダラだけがクラッシュ→再起動で新コードを読み、世代混在で新規タブがPTY作成前に失敗する（真っ白なタブになる）。タブはすべてtmuxバックのため、アプリを終了・再起動してもセッションは失われない。

## トラブルシューティング

| 症状 | 対処 |
|------|------|
| rebuildで `'functional' file not found` | CLTのlibc++破損。`setup.sh build` が自動でSDK直指定リトライする |
| タブのコンテキスト%が出ない | statuslineステップ実施済みか確認。タブ内でclaudeが1回以上応答してから表示される |
| 今日パネルにカレンダーが出ない | `~/.mimiterm/calendar-cache.json` が無い・`date` が今日でない・JSONが壊れているのいずれか。予定も再開予定日タブも無ければパネル自体が非表示（仕様） |
| ブラウザでSSOが弾かれる | Chrome相当UAを名乗る対策済み。デバイス準拠ポリシー必須の環境では不可 |
| タブを閉じてもtmuxセッションが残った | `tmux kill-session -t <mimi-...>` で手動削除 |
| 新規タブが真っ白（何も描画されない） | アプリ実行中にdeployした際のプロセス世代混在が典型原因。MimiTermを完全終了（Cmd+Q）→再起動 |

## アンインストール

以下の順で実施してください（リポジトリ削除より先にstatusLineを戻すこと）:

```sh
# 1. statusLine設定を元に戻す（バックアップから statusLine の項を復元するか、項ごと削除）
#    バックアップ: ~/.claude/settings.json.mimiterm-backup
# 2. MCP登録を解除
claude mcp remove --scope user mimiterm
# 3. アプリと設定を削除
rm -rf /Applications/MimiTerm.app ~/.mimiterm
# 4. MimiTermのtmuxセッションを終了（mimi-* のみを対象にする。
#    tmux kill-server はMimiTerm以外のtmuxセッションも全て終了させるため使わないこと）
tmux ls -F '#{session_name}' | grep '^mimi-' | while read -r s; do tmux kill-session -t "$s"; done
# 5. クローンしたリポジトリを削除
```
