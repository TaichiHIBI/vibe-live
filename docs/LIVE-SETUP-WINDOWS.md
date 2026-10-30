# ライブ文字起こし版 Vibe のセットアップ(Windows)

このリポジトリ(`live` ブランチ)は、Vibe にライブ文字起こしを足したものです。
公式配布の Vibe にはライブ機能がないため、**ソースからビルドしてインストールします**。
上から順にコマンドを実行すれば、インストーラーが作られ、それが vibe-live を入れて起動します。
公式版の Vibe とは別のアプリなので、両方を並べて入れておけます。

- 対象: 64 ビット版(x64)の Windows 11 / Windows 10。ARM 版の Windows には対応していません(サーバーが使う部品に x64 版しかないため)
- 空き容量: 30 GB 程度(ビルド用のツール 約10 GB + ビルド成果物 約11 GB + モデル 約1.6 GB。目安です)
- 時間: ツールの準備に30分ほど、初回ビルドに数十分かかります
- Windows での動作確認はまだ済んでいません。うまくいかなかった点は、末尾の「うまくいかないとき」と照らし合わせてください

モデルの入れ方と、ライブ文字起こしの使い方は Mac 版と共通です。この手順書では、Windows で違うところだけを書いています。
設計やプロトコルの詳細は [LIVE.md](LIVE.md) を参照してください。

## 1. 必要なツールを入れる(初回のみ)

コマンドはすべて PowerShell で実行します。スタートメニューで「PowerShell」(Windows 11 では「ターミナル」でも可)を開いてください。管理者として開く必要はありません。

- 途中で「このアプリがデバイスに変更を加えることを許可しますか?」と出たら「はい」を押します
- winget を初めて使うと、ソース契約への同意を求められます。`Y` を押して進めます
- 各ツールを入れたあとは、**PowerShell を一度閉じて開き直して**ください(PATH を反映させるため)

### Visual Studio Build Tools(C++ のコンパイラ)

```powershell
winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--passive --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

数 GB をダウンロードするので、10分以上かかります。進行状況のウィンドウが閉じ、PowerShell に戻れば完了です。

### LLVM

```powershell
winget install -e --id LLVM.LLVM
```

サーバーのビルドが、C のヘッダーを読み込むのに使います。

### Rust

```powershell
winget install -e --id Rustlang.Rustup
```

PowerShell を開き直してから:

```powershell
rustup default stable
```

### Git

```powershell
winget install -e --id Git.Git
```

### Node.js

```powershell
winget install -e --id OpenJS.NodeJS.LTS
```

### pnpm

```powershell
winget install -e --id pnpm.pnpm
```

pnpm は **winget で** 入れてください。npm や corepack で入れた pnpm では、手順3が「`pnpm.exe is not on PATH`」で止まります。chore はシェルを通さずにプログラムを起動するので、拡張子が `.exe` のものしか見つけられません。npm や corepack が入れるのは `pnpm.cmd` です。

### chore(このリポジトリのタスクランナー)

```powershell
irm https://getchore.github.io/chore/install.ps1 | iex
```

### 確認

PowerShell を開き直して、次の5つがすべてバージョンを表示すれば準備完了です。

```powershell
cargo -V; node -v; pnpm -v; chore --version; git --version
```

## 2. リポジトリを取得する(初回のみ)

```powershell
git clone -c core.autocrlf=false -b live https://github.com/TaichiHIBI/vibe-live.git C:\vibe-live
```

置き場所は、**空白を含まないパス**にしてください。ビルドの途中のタスクが空白でパスを区切ってしまうので、`C:\Users\Taro Yamada\vibe-live` のような場所ではビルドできません(手順3の最初に止まります)。
`C:\` の直下に作れない場合は、`D:\vibe-live` など、空白を含まない別の場所を使い、以降の `C:\vibe-live` を読み替えてください。

`-c core.autocrlf=false` は、ファイルの改行を Mac で編集されたときの形のまま取り出す指定です。

## 3. ビルドしてインストールする

```powershell
cd C:\vibe-live; chore live-install
```

このコマンドは次の5つを順に実行します。

1. pnpm と LLVM が入っているかを確かめる(`chore windows-prereqs`)
2. フロントエンドの依存を入れる(`chore install`)
3. ffmpeg を取得する(`chore setup`)
4. ライブ対応のサーバーを `server/` のソースからビルドして差し替える(`chore server-build`)
5. アプリのインストーラーを作り、それを実行して vibe-live を起動する(`chore upgrade-windows`)

最後のインストーラーは質問をせずに進み、進行状況だけを表示します。起動中の vibe-live があれば、自動で終了させます。
入る場所は、既定では `%LOCALAPPDATA%\vibe-live` です。スタートメニューとデスクトップにショートカットができます。
公式版の Vibe が入っていても置き換えず、別のアプリとして並べて入ります。公式版が入っていれば、vibe-live は最初の起動時にその設定を引き継ぎ、ダウンロード済みのモデルも公式版と同じフォルダのものを使います。

## 4. モデルを入れる

Mac 版と同じです。[LIVE-SETUP.md の「4. モデルを入れる」](LIVE-SETUP.md#4-モデルを入れる)を参照してください。

## 5. ライブ文字起こしを使う

操作は Mac 版と同じです([LIVE-SETUP.md の「5. ライブ文字起こしを使う」](LIVE-SETUP.md#5-ライブ文字起こしを使う))。違うのは、録音の許可の扱いです。

- **マイク**: Windows の「設定」→「プライバシーとセキュリティ」→「マイク」で、「マイクへのアクセス」と「デスクトップ アプリがマイクにアクセスできるようにする」がオンになっているか確かめてください。オフのままだと、マイクの音が届きません
- **PC で再生している音**(会議の相手の声など): デバイスの一覧で、スピーカーやヘッドホンなどの出力デバイスを選びます。Windows では許可のダイアログは出ません。出力デバイスからは、何かを再生している間だけ音が届きます

### ライブの表示が遅れる場合

Windows では、GPU を Vulkan 経由で使います。NVIDIA、AMD、Intel の GPU は、ドライバーが新しければ Vulkan に対応しています。
GPU を使えない場合は CPU だけで処理するので、Whisper では話す速さに追いつかないことがあります。そのときは、軽い Nemotron をライブ専用に入れてください。入れ方は [LIVE-SETUP.md の「Mac が非力で、ライブの表示が遅れる場合」](LIVE-SETUP.md#mac-が非力でライブの表示が遅れる場合)と同じです。

## 更新するとき

```powershell
cd C:\vibe-live; git pull; chore live-install
```

## 注意

- **vibe-live は公式版のアップデートを確認しません。** 公式版の Vibe は公式版としてアップデートされますが、vibe-live には影響しません。

## うまくいかないとき

- **`pnpm.exe is not on PATH`**: 手順1の pnpm を winget で入れて、PowerShell を開き直してください。
- **`libclang was not found`、または `Unable to find libclang`**: 手順1の LLVM が入っていません。LLVM を `C:\Program Files\LLVM` 以外に入れた場合は、`libclang.dll` のあるフォルダーを環境変数 `LIBCLANG_PATH` に設定してください。
- **`linker 'link.exe' not found`、または `the msvc targets depend on the msvc linker`**: 手順1の Visual Studio Build Tools が入っていないか、C++ のワークロードが入っていません。手順1のコマンドをもう一度実行してください。
- **`the repository path has a space`**: 手順2の置き場所に空白が含まれています。空白を含まない場所に取得し直してください。
- **ビルドの途中でダウンロードに失敗する**: ネットワークを確かめて、`chore live-install` をもう一度実行してください(途中まで済んだ分は再利用されます)。
- **ライブを始めてもすぐエラーになる**: サーバーが公式版のままの可能性があります。`chore server-build` を実行したあと、`chore upgrade-windows` を実行してください。
- ログは `%APPDATA%\github.com.taichihibi.vibe-live\log_*.txt` にあります。エクスプローラーのアドレス欄に `%APPDATA%\github.com.taichihibi.vibe-live` と入れると開けます。
