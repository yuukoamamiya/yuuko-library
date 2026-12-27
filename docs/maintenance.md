# 日常维护

本指南集中记录上架、下载、部署与恢复的常用步骤。每个命令的完整选项以对应 CLI 的 `--help` 和实现为准。

## 交接速查（批量新增/更新）

1. 读取 EPUB OPF 的 ISBN，与 `catalog/books/` 比对：不存在为新增，存在为更新。
2. 源目录若混有旧文件，用 SHA-256 与正式书目比对，只删除完全匹配的旧文件；新文件和未确认文件保留。
3. 写 `.local/manifests/<date>-<batch>.json`。更新条目用 `update: true`，省略 `categories` 保留原分类。AI 译本填维护者给的翻译模型，中文出版物转录用 `kind: "transcription"`。有修订的书按[更新日志与校对模型](#更新日志与校对模型)填写 `change.note`。
4. `book prepare --manifest` → `book validate --plan`。从本地报告核对本次修订说明和模型分工。
5. `r2 check` → 单本样本 `r2 upload --book` → 整批 `r2 upload --plan`；报告必须 `verified`。
6. `pages prepare --plan --report` → deploy → verify。这一步先把新书目同步到正式书目，此时网盘镜像为空。
7. 百度：`baidu status` / `prepare` → `publish`。确认新分享存在后，再删除旧分享和旧文件；旧 R2 对象也在新对象验证后删除。
8. 提交 `catalog/` 和 `public/covers/` 并自动 push：push 前 `pages prepare --site-only` 并核对快照，push 后 deploy、verify。最后按书抽查 `maintenance health`。

批量替换的关键是顺序：**新对象先验证，旧对象后删除；先同步正式书目，再写网盘镜像；最后重建一次站点。**

## 环境与本地验收

需要 Node.js 24+、npm 和 Git。Windows 日常命令使用 Git Bash；结构化数据处理优先 Python。百度等 Windows 原生工具的镜像流程不使用 WSL。

```bash
npm ci
npm run dev
npm run verify
```

`npm run verify` 依次执行 check、test、build 和 diff 空白检查。纯文档变更使用 `npm run verify -- --docs`，它只检查 Markdown 本地链接和 diff 空白。正式书目、封面已在 Git 中，本地浏览无需 EPUB 或云凭据。

要在完整验收时加跑浏览器交互测试，请将 `BOOK_TEST_BROWSER` 指向本机 Chromium 或 Chrome 可执行文件。已有最新的 `dist/` 时，也可单独执行 `npm run test:browser`。测试通过 Playwright 在独立的无头浏览器中读取静态产物，模拟评论 API 和编辑器，不登录 GitHub 或下载 EPUB。

```bash
BOOK_TEST_BROWSER='D:/PortableApps/ChromiumPortable/App/Chromium/chrome.exe' npm run verify
```

电子书 EPUB 由维护者手动保存在 Calibre；本仓库不集成 Calibre，不管理原书备份。不要将 EPUB、`.env.local`、Wrangler 凭据或 `.local/` 维护数据提交到 Git。

## 维护代码边界

`src/lib/book.ts` 定义纯书目类型与核心校验；`src/lib/catalog.server.ts` 是站点与工具共用的原始书目读取层，`tools/catalog.ts` 提供 CAS 写入和统一摘要。站点的 `src/lib/books.ts` 只为渲染克隆并降级隐藏无效网盘镜像记录；maintenance health 读原始记录并报告 `unconfirmed`。镜像 provider 注册表在 `src/lib/mirrors.ts`，百度实现位于 `src/lib/baidu.ts`。计划由 `tools/book/plan.ts` 与 `workflow.ts` 共享；CLI 解析参数后调用 book、R2、Pages 或 maintenance 服务。R2 workflow 接收 root；Pages 目标按 `site.config.json` 中显式的 `cloudflareAccountId`、项目和区域配置确定，不从 R2 endpoint 推导账号。

## 新增或更新图书

站点、维护工具和评论 Worker 共用 `src/lib/book-id.ts` 的 ID 格式校验，长度上限为 80 个字符。每本图书使用 ISBN-13 作为 ID（13 位数字且校验位有效）；没有 ISBN 的作品先在 `catalog/no-isbn.json` 登记原文标题，再使用原文标题的 slug（保持原文语种，转写为小写 ASCII），不得根据中文书名自拟描述性 ID。`prepare` 会读取 EPUB OPF 的 ISBN 标识：metadata 缺失时给出警告，与 `--id` 不一致时也会警告；出现警告应回到刮削/书目流程核对，不能凭书名猜 ID。历史 ID 迁移只改变详情页地址；已上传的 R2/网盘对象路径保持不变，避免重复上传和分享失效，旧页面地址不再保留兼容跳转。AI 译本需填维护者提供的模型名；中文出版物转录用 `transcription`，不填模型。新增图书须选择 1–2 个 `src/lib/categories.ts` 中定义的分类。原始 EPUB subjects 会作为标签保留。

```bash
npm run book -- prepare --id 9787305231148 --epub 'D:/Books/example.epub' --model '模型名称' --category philosophy
npm run book -- prepare --id 9787305231148 --update --epub 'D:/Books/example-new.epub' --model '模型名称' --category philosophy
npm run book -- prepare --id 9787532182862 --epub 'D:/Books/chinese.epub' --kind transcription --category history
```

更新既有 ID 必须用 `--update`；同名但不同作者的书保留不同 ID。批量上架使用 JSON manifest：

```json
[
  {"id":"9787305231148","epub":"D:/Books/example.epub","model":"模型名称","categories":["philosophy"]},
  {"id":"9787532182862","epub":"D:/Books/chinese.epub","kind":"transcription","update":true}
]
```

保存后运行 `npm run book -- prepare --manifest FILE`。批量 manifest 放在 `.local/manifests/<date>-<batch>.json`，不要提交。更新条目省略 `categories` 时沿用正式书目中的现有分类；清单其他字段和规则见 `npm run book -- --help`。无 ISBN 的例外 ID 以 `catalog/no-isbn.json` 为准。网盘镜像由独立命令管理。

### 更新日志与校对模型

每次更新先核对维护者说明和新旧版本。可用 Git 中的 `file.sha256` 匹配本地留存的 EPUB，比较正文、注释链接、目录和样式。哈希变化只能证明文件不同，不能证明重新翻译或校对。单纯重打包、站点书目纠正、ID 迁移或下载地址变化不写入日志。

有可核实的修订时，用 manifest（单本也可）在对应条目的 `change.note` 写清读者能看到的变化。以下是霍夫曼一书的历史示例。

```json
[
  {
    "id": "9789004300729",
    "epub": "D:/Books/hoffmann.epub",
    "update": true,
    "model": "Gemini 4 Hydrogen",
    "proofreader": "GPT 6.3 Astra",
    "change": { "date": "2026-12-23", "note": "由 GPT 6.3 Astra 校对译文。" }
  }
]
```

- `change.date` 默认取准备计划当天的北京时间。补录或跨日发布时可指定实际修订日期。首次记录修订时，若首次上架日期更早，工具会一并补上“首次上架”。原日志保留，同日同文不重复追加。
- AI 译本的 `model` 填翻译模型，`proofreader` 单独记录维护者确认的校对模型。沿用原翻译模型时默认保留原校对模型，填 `null` 可清除。更换翻译模型时不自动沿用原校对模型。
- EPUB 变化而未填说明时，`prepare` 只提示，保留原日志并继续。无法确认具体改动时不猜测。详情页按日期倒序展示，没有记录的书不显示该栏。
- 在本地 `report.md` 核对说明和模型，预览详情页，发布后抽查相应页面。只补录历史时，按当次书目时间换算北京时间，用 `tools/catalog.ts` 的 `readCatalogBook` 和 `writeCatalogBook` 追加 `changelog`，保留原文件、下载记录、上架和内容更新时间。

### 本地预览与校验

`prepare` 生成冻结的本地审核计划，不修改正式书目，也不上传云端：

```bash
npm run book -- preview --plan PLAN
npm run book -- validate --plan PLAN
npm run book -- status --plan PLAN
```

工作区源码、依赖、配置、正式书目或计划快照变化可能使 plan stale；重新 prepare，不绕过检查。原始 EPUB 在冻结后变化不会自动进入计划。

常规上架流程从 EPUB metadata 准备页面，完成 R2 上传并验证公开文件的完整 SHA-256 后，再用上传报告准备 Pages 快照、部署并验证线上页面。常规流程只写 R2；网盘镜像不属于常规上架流程，只有用户另行要求时才发布。ID、版本类型、模型和分类按 EPUB metadata 与既有规则确定，资料不足时再向维护者确认，不猜测。

首页可检索书名、作者署名、作者别名、ISBN-13、简介和标签。ISBN 可带空格或连字符。站点生成索引与 `maintenance health` 核对索引共用 `src/lib/search-entries.ts`，保留原始署名，把补充检索名放在 `authorAliases`，简介最多取前 500 个 Unicode 码点。

首页默认按首次上架时间排序（最新上传）；切换到“最近更新”后按最近一次内容更新时间排序，更新旧书的元数据不会改变其首次上架位置。

## 批量新增、更新与替换

### 判定新增、更新与旧文件

更新时逐本核对[修订说明](#更新日志与校对模型)，只给实际修订的书追加日志。两阶段发布中的网盘同步无需再记一次。

- 从 EPUB OPF 的 `dc:identifier` 取 ISBN，与 `catalog/books/` 比对：不存在是新增，存在是更新；更新条目必须 `update: true`。
- 源目录可能同时放有已上传的旧文件和新文件。用完整 SHA-256 与正式书目 `file.sha256` 比对：完全相同的才是已上传旧文件，可以清理；其余一律保留。不要按文件名、大小或修改时间猜。
- 旧 R2 key、百度 share ID 和网盘路径从**旧正式书目**读取；删除的是旧记录指向的对象，不要根据新文件名或书籍 ID 拼路径。
- 中文出版社、中文 ISBN、CIP、译者序通常是中文出版物转录（`kind: transcription`，模型 null）；外文出版社、机翻痕迹或占位符通常是 AI 译本。模型名只采用维护者提供的值；更新既有 AI 译本默认沿用原 `edition.model`，不要统一改成新批次模型。

### 清单、上传与两阶段发布

更新条目省略 `categories` 会保留原分类；新增条目必须选择 1–2 个分类。建议 manifest 放在 `.local/manifests/<date>-<batch>.json`，不要提交。

```bash
npm run book -- prepare --manifest .local/manifests/2026-01-01-batch.json
npm run book -- validate --plan PLAN
```

第一阶段（R2 与正式书目同步）：

```bash
npm run r2 -- check
npm run r2 -- upload --plan PLAN --book SAMPLE_ID
npm run r2 -- upload --plan PLAN
npm run pages -- prepare --plan PLAN --report .local/uploads/PLAN-upload.json
# deploy / verify 该 RELEASE
```

第二阶段（网盘、清理、最终站点）：

```bash
npm run baidu -- status --id ID
npm run baidu -- prepare --id ID
npm run baidu -- publish --id ID
# 确认新分享可用后，删除旧分享和旧文件（见下）
# 提交 catalog 与 covers
npm run pages -- prepare --site-only
# deploy / verify 新的 RELEASE
```

含网盘更新的批次通常会有两次部署：第一次 deploy/verify 是为了让 `pages verify` 把新书目同步到仓库，百度 publish 才能读到匹配的当前 SHA；百度写入 `downloads.mirrors` 后必须提交书目并再部署一次。两次部署之间不要跳过 verify。

### 删除旧 R2 与百度对象

先确认新对象、新分享已 `verified`，正式书目已指向新 SHA，再删除旧对象。删除前列出旧书目中的 `downloads.r2Key`、`downloads.mirrors.baidu.meta.shareId` 和 `meta.path`，逐本核对。

百度原生 CLI 的 POSIX 路径在 Git Bash 下会被转换成 Windows 路径；用 Python `subprocess` 传参数，或在单条命令前加 `MSYS_NO_PATHCONV=1`：

```bash
APP="$LOCALAPPDATA/YuukoLibrary/tools/BaiduPCS-Go-v4.0.2/BaiduPCS-Go.exe"
CONFIG="$LOCALAPPDATA/YuukoLibrary/credentials/baidupcs-config"
MSYS_NO_PATHCONV=1 BAIDUPCS_GO_CONFIG_DIR="$CONFIG" "$APP" share cancel SHARE_ID
MSYS_NO_PATHCONV=1 BAIDUPCS_GO_CONFIG_DIR="$CONFIG" "$APP" rm "/yuuko-library/books/..."
```

删除后检查 `share list` 不再包含旧 share ID，`meta` 旧路径返回“文件或目录不存在”。旧 R2 对象没有 CLI 删除命令；用 `@aws-sdk/client-s3` 的 `DeleteObjectCommand`，凭据与 endpoint 复用 `tools/r2/config.ts`，再用 `HeadObjectCommand` 确认返回 `NotFound`。不要用 ETag 代替 SHA-256。

### 标签重打（例外）

只有维护者指出标签口径不符时才重打。先备份原 EPUB 到 `.local/backups/`，再改 OPF 的 `dc:subject`，保持 3–5 个与库内同系列书一致的中文规范词，重打包 zip 后重新 `prepare`。不要为了凑数添加宽泛标签，也不要顺手改简介、作者或出版信息。

### 中断、锁与已知误报

- 换对话窗口或 agent 续跑前，先看本地状态：计划在 `.local/plans/<PLAN>/`，R2 报告在 `.local/uploads/`，发布快照在 `.local/releases/`，百度进度在 `.local/baidu/journal.json`。按已有状态续跑，不重复上传或重复创建分享。
- 百度进程被中断后可能残留 `.local/baidu/project.lock`、`.local/baidu/journal.json.lock`、`.local/baidu/archive-journal.json.lock` 或 `.local/baidu/archives/<id>/<sha>/<name>.rar.lock`。先读锁内 PID，用 `tasklist /FI "PID eq PID"` 或 `ps -p PID` 确认进程已退出，再删除锁文件；进程仍存在时不要删。
- 百度 publish 中断时先看 `status`：`uploaded` 会续跑上传回读，`uncertain` 必须人工核对 `share list` 后再 `recover`，不能盲目重发。

## RSS 订阅

`/rss.xml` 由 `src/pages/rss.xml.ts` 从正式书目生成，按首次上架时间倒序列出书名、详情链接、作者、简介与上架时间，未发布记录不会进入 feed。新书完成 Pages 发布后自动出现在 feed；`public/_headers` 对 `/rss.xml` 使用 `max-age=0, must-revalidate`，避免边缘缓存延迟。页面 `<head>` 和页脚提供订阅入口。

`/sitemap-index.xml` 由 `@astrojs/sitemap` 在构建时生成，书籍详情页带 `lastmod`；`/robots.txt` 由 `src/pages/robots.txt.ts` 生成并声明该 sitemap，`src/pages/404.astro` 提供真正的 404 页面。部署后在 Google Search Console 提交 `sitemap-index.xml`。

## 作者别名与索引页

`catalog/authors.json` 维护作者页的别名合并。同一作者的原文名与中文译名登记在同一条目，作者页会把它们合并；书目中的 `authors` 保持 EPUB 原始署名，不修改元数据。

```json
{
  "schemaVersion": 1,
  "authors": [
    { "id": "michael-heinrich", "name": "Michael Heinrich", "aliases": ["米夏埃尔·海因里希"] }
  ]
}
```

- `name` 是作者页标题使用的规范名；`aliases` 列出同一作者的其他署名，包括中文译名。名称按 NFC 去首尾空白后比较，必须全局唯一。
- `id` 可选，是作者页的 URL 段，长度 1–80，不能是 `.` 或 `..`，不能包含 `/ \ ? # %`。省略时使用规范名的 ASCII slug；纯中文名保留中文，URL 由 `encodeURIComponent` 编码。
- 只有确认是同一作者时才新增别名，不按相似拼写推测。修改后运行 `npm run check` 和 `npm run build`；文件缺失表示没有别名，JSON 或结构无效时构建报 `catalog/authors.json 格式无效`。

分类页、标签页与作者页在构建时由正式书目生成：`/categories/<id>/` 对应 `src/lib/categories.ts` 中的分类；`/tags/<tag>/` 只为至少两本书携带的标签生成，其余标签仍回到首页筛选；`/authors/` 是作者索引，`/authors/<id>/` 按 AI 译本与中文出版物转录分组。页面、sitemap 条目和 `/llms.txt` 都随构建更新，不需要单独命令。`robots.txt` 允许常见 AI 爬虫读取这些页面。

## 封面与缓存

正式封面的原件在 `public/covers/<ID>/<SHA>.<ext>`，由书目中的 `cover` 字段引用；文件名带内容哈希，同名文件不得覆盖，更换封面只新增文件。构建时会按正式书目自动在 `dist` 生成 `<SHA>-180`、`<SHA>-360`、`<SHA>-540` 三档 WebP 和 AVIF 变体，不写入 Git；书架卡片和详情页通过 `<picture>` 依次尝试 AVIF、WebP，正式构建的 `<img>` 回退到 540px 档 WebP。每个书架页面的前四张书卡优先加载封面，仅在 24px 模糊 WebP 的数据 URL 不超过 1024 个字符时内联占位图。其余书卡保留封面尺寸和背景色，使用原生 `loading="lazy"`。缩略图生成逻辑在 `astro.config.mjs`，占位图在 `src/lib/cover-variants.ts`，均依赖 `sharp`。

`public/_headers` 对 `/covers/*` 和 `/_astro/*` 设置一年 `immutable` 缓存；因为路径由内容哈希决定，文件内容变化会得到新 URL。新增或更换封面后照常构建、部署即可，不需要单独运行生成命令；验证时确认构建日志出现 `generated N cover variants`，且线上封面响应带 `immutable`。

## R2 上传与公开下载

复制 `.env.example` 为 `.env.local`，配置 `R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY`。桶、下载域名与账号级 S3 endpoint 来自 `site.config.json`。凭据仅留在本机。

```bash
npm run r2 -- check
npm run r2 -- upload --plan PLAN --book BOOK
npm run r2 -- upload --plan PLAN
npm run r2 -- verify --plan PLAN
```

`check` 只读。上传前先做单本样本；上传/验证报告保存在 `.local/uploads/`。只有报告 `status=verified`、`verified=expected` 且 `failures` 为空，才能报告整批通过。上传会公开文件；逐本核对公开 GET 的完整 SHA-256、字节数、MIME 和文件名。一致对象可复用，冲突对象不覆盖。`verify` 只读复核，不补传文件。R2 上传不会同步正式书目或部署网站。替换版本时，新对象 verified 后按“批量新增、更新与替换”的顺序删除旧对象。

## 下载镜像（可选扩展）

常规上架只写 R2，`downloads.mirrors` 保持为空。需要额外网盘分享时，先取得本次明确授权，再使用镜像入口。provider 必须在 `src/lib/mirrors.ts` 注册校验与展示名，在 `tools/maintenance/mirror-health.ts` 注册公开可用性检查，在 `tools/mirrors/registry.ts` 注册 CLI；核心上架流程不因新增 provider 而改动。每个镜像记录 `provider`、`url`、`code`、`fileSha256`（必须等于当前 EPUB SHA-256）、`verifiedAt`，可选 `archive` 和 provider 私有 `meta`。未知 provider 不会在站点渲染，写入正式书目时会被拒绝。

```bash
npm run mirror -- status --id ID --provider baidu
npm run mirror -- prepare --id ID --provider baidu
npm run mirror -- publish --id ID --provider baidu
npm run mirror -- recover --id ID --provider baidu
```

`--provider` 默认为 `baidu`，其余参数原样转发给对应 provider 的 CLI；百度实现也可直接运行 `npm run baidu -- ...`。镜像发布发生在常规 R2/Pages 发布之后：provider 需要正式书目中已有匹配的当前 EPUB。镜像写入正式书目后，需要重新执行一次 `npm run pages -- prepare --site-only` 并 deploy/verify，让详情页和线上书目同步；同一批多个 provider 只需在全部发布完成后重建一次。

以下为百度 provider 的操作细节。百度工具使用 Windows 原生 BaiduPCS-Go，不使用 WSL。当前可执行文件路径为 `%LOCALAPPDATA%/YuukoLibrary/tools/BaiduPCS-Go-v4.0.2/BaiduPCS-Go.exe`；RAR 需安装 WinRAR，程序路径为 `%ProgramFiles%/WinRAR/Rar.exe`。凭据 JSON 位于 `%LOCALAPPDATA%/YuukoLibrary/credentials/baidu.json`；CLI 配置位于 `%LOCALAPPDATA%/YuukoLibrary/credentials/baidupcs-config`，通过 `BAIDUPCS_GO_CONFIG_DIR` 使用。不得输出或提交凭据。

```bash
npm run baidu -- status --id ID
npm run baidu -- prepare --id ID
npm run baidu -- publish --id ID
npm run baidu -- recover --id ID
```

`status` / `prepare` 只读；`publish` 是显式云写入，需有与正式书目当前 SHA 和大小匹配的本地 EPUB。完整选项见 `npm run baidu -- --help`。

百度 journal 按书籍 ID 与 EPUB SHA 保存版本历史。同字节的元数据更新可复用已验证分享；文件 SHA 改变时新版本使用独立目录，不沿用旧链接。上传和回读检查点可续跑。若分享操作结果未知，先检查 `status` 和百度 `share list`，再使用 `recover` 精确确认既有 share ID 与提取码；不能盲目重建分享。旧版本未知状态会阻断新版本发布，直到人工核实并恢复。RAR 只在维护者指定文件名和密码后准备：`prepare-archive` 生成本地 manifest，`publish-archive --manifest FILE` 发布或复核；RAR 未知分享通过 `recover --manifest FILE --share-id ID --code CODE` 恢复。raw EPUB 历史版本需显式指定原 SHA 并确认已有分享：

```bash
npm run baidu -- recover --id ID --source-sha SHA --share-id SHARE_ID --code CODE
```

保持旧 journal、`.schema1.bak` 和 migration 记录，不手工删除或改写以绕过保护。替换版本时先发布并核对新分享，再按“批量新增、更新与替换”删除旧分享和旧文件。

## Pages 部署

Pages 是 Direct Upload；Git push 不会自动部署。项目、域名、R2 地址等以 `site.config.json` 和线上 `release.json` 为准。网络需要本机代理时，在 Git Bash 单条命令设置 `HTTP_PROXY`、`HTTPS_PROXY` 为 `http://127.0.0.1:10809`；Node 原生 fetch 同时设置 `NODE_USE_ENV_PROXY=1`。不要改系统全局代理。

Wrangler 登录失效时先检查身份，需要时重新登录：

```bash
HTTPS_PROXY=http://127.0.0.1:10809 HTTP_PROXY=http://127.0.0.1:10809 npx wrangler whoami
HTTPS_PROXY=http://127.0.0.1:10809 HTTP_PROXY=http://127.0.0.1:10809 npx wrangler login --device --scopes account:read user:read pages:write zone:read workers_scripts:write workers_routes:write workers_kv:write
```

OAuth 凭据由 Wrangler 保存在仓库外。

准备全站发布快照：

```bash
npm run pages -- prepare --plan PLAN --report UPLOAD_REPORT
```

仅修改站点页面或分类导航时，不需要 EPUB/R2 上传：

```bash
npm run pages -- prepare --site-only
```

prepare 返回本机固定 `RELEASE`。部署前确认本次有发布授权；部署后必须 verify：

```bash
HTTPS_PROXY=http://127.0.0.1:10809 HTTP_PROXY=http://127.0.0.1:10809 NODE_USE_ENV_PROXY=1 npm run pages -- deploy --release RELEASE
HTTPS_PROXY=http://127.0.0.1:10809 HTTP_PROXY=http://127.0.0.1:10809 NODE_USE_ENV_PROXY=1 npm run pages -- verify --release RELEASE --url https://library.amamiyayuuko.com
```

准备快照、线上验证和日常体检都核对详情页的下载链接。直链必须是同一个 `a.download-button` 元素的 `href`，且与本书 R2 地址一致。预览标记或禁止索引的页面无法通过验收。

只有在 `site.config.json` 的生产域名上验证通过，才会同步正式书目、记录 `published` 并解除对应的发布占用。对其他 HTTPS 域名验证成功会返回 `verified-read-only` 和 `localCatalogSynced: false`，仍需在生产域名执行同一版本的 verify。

| 中断位置 | 下一步 |
| --- | --- |
| 本地审核 | `book status` / `validate`；stale 时重新 prepare |
| R2 上传中断 | 查看报告；确认计划仍有效后重跑 upload，核对公开 GET 完整 SHA |
| Pages 提交中断或结果未知 | `pages status --release RELEASE` 并查线上 release；未知时不要重试 |
| Pages 已发布 | 对同一 RELEASE 执行 verify，完成索引、详情与书目同步 |
| 远端明确 failure / canceled | 查明原因后才用 `deploy --retry` |
| 本地书目同步中断 | 对同一 RELEASE 重跑 verify；源码或书目改动可能阻止覆盖 |

Pages deploy 成功不等于线上验证完成。任务产生需入库的改动且验收通过后，主代理自动提交并 push，无需再次确认；用户明确要求不提交或不推送时照办。待推送内容影响网页产物时先 `prepare --site-only`，push 后 deploy 与 verify；纯文档只 push、不触发部署。push 不改变 R2 上传、分享或文件清理的授权要求。部署结果未知时先查 status 和线上状态，不重复提交。

批量含网盘时会有两次部署：第一次在 R2 上传后用 `prepare --plan --report` + deploy + verify 同步正式书目；百度 publish 写入 mirrors 后，提交 `catalog/` 和 `public/covers/`，再 `prepare --site-only` + deploy + verify。部署要求 clean commit；dirty 报错会列出前 10 个路径。push 前先 fetch 并核对 `git log origin/main..HEAD`，push 后再做最终部署。

## 线上体检与本地清理盘点

```bash
npm run maintenance -- health
npm run maintenance -- health --book ID
npm run maintenance -- health --full-download
npm run maintenance -- cleanup-preview
```

`health` 只读检查正式书目对应的网页、索引、详情、封面与下载，并默认逐条调用已注册 provider 的匿名检查（百度为 PCS 提取码 challenge endpoint）。该挑战不下载文件，不等于完整内容 SHA 验证。下载默认用 HEAD 检查响应头；只有 `--full-download` 才读取完整文件并核对大小与 SHA。`--book ID` 是样本检查，不能称全馆通过；`--skip-provider PROVIDER` 跳过指定 provider，`--skip-baidu` 是 `--skip-provider baidu` 的别名。未知 provider 只计为未配置并给出警告。

`cleanup-preview` 只读盘点 `.local` 快照，不移动或删除文件；近期快照、活跃/不确定状态、依赖闭包、当前线上版本以及除当前线上外最近两份已验证成功发布受保护。当前存在未知旧快照证据，需先人工核对来源与依赖；在核实前不清理。若未来需要实际清理，须逐项列出精确目标并获得本次明确授权。旧 EPUB 由维护者手动保存在 Calibre；本工具不清理旧 EPUB 或远端 R2 对象。

## 评论区管理

详情页评论由独立 Worker 提供读取 API，评论仍存放在公开仓库 [`yuukoamamiya/yuuko-library-comments`](https://github.com/yuukoamamiya/yuuko-library-comments)。列表在滚动接近评论区时才请求 `GET /api/comments/<id>`；API 返回 `bookId`、已知 `issueNumber`（否则 `null`）、`locked`、`count`、评论列表和 `syncedAt`。浏览器可缓存成功响应 30 秒，页面不会轮询。GitHub Webhook 触发同步，另在每天 UTC 00、06、12、18 时各执行一次兜底同步（北京时间 02、08、14、20 时）。快照保存在 `COMMENTS_CACHE` 的 `comments:v1`。同步失败保留上次快照，缺失、超过 24 小时或无效快照返回 `503`。Worker 路由为 `library.amamiyayuuko.com/api/comments/*`，配置在 `workers/comments/wrangler.jsonc`，与 Pages 发布独立。不要添加公开刷新入口。

### 启用 GitHub Webhook

以下配置涉及线上变更，取得本次发布授权后执行。仅提交代码不会启用 Webhook。

1. 用密码管理器生成一份独立的高强度随机密钥。通过 `npx wrangler secret put GITHUB_WEBHOOK_SECRET --config workers/comments/wrangler.jsonc` 的交互提示设置 Worker secret，随后按下方流程部署 Worker。不要把密钥写进命令行、仓库或日志，也不要复用 `GITHUB_TOKEN`。
2. 在评论仓库的 **Settings → Webhooks** 中添加或更新同一条 Webhook。Payload URL 填 `https://library.amamiyayuuko.com/api/comments/hooks/github`，Content type 选 `application/json`，Secret 填相同密钥。启用 SSL 验证和 Active，仅订阅 **Issues** 和 **Issue comments**。
3. 在 **Recent Deliveries** 确认签名 `ping` 返回 `200`。没有可用快照时它会触发首次同步，已有有效快照时只检查缓存，无需发布测试评论。检查 Worker 日志和已有讨论的 `syncedAt`、评论内容。后续图书讨论变更应返回 `202`，重送已成功处理的同一通知可能被去重。

Worker 只接受签名有效、来自指定评论仓库的 JSON 通知，按原始请求体验证 `X-Hub-Signature-256`，请求体上限 1 MiB。快照有效且事件字段完整时，评论的新增、编辑、删除和讨论的创建、锁定、解锁可直接更新 KV，无需请求 GitHub API。Worker 会核对讨论编号、评论所属地址、时间顺序和评论数。快照过期、事件不完整、计数或关联冲突，以及讨论改名、关闭、重开、转移或删除时，会回读 GitHub API。PR、无关标题和其他事件返回 `204`。缺失密钥返回 `503`，签名错误返回 `401`，仓库不符返回 `403`。

`202` 表示已接收，更新在后台执行。单个 Worker 实例会合并 1.5 秒内的通知，正在读取时收到的变更会在之后再同步。KV 元数据只保留最近 12 个成功处理的请求体摘要，重复通知不会重复拉取。跨实例去重受 KV 最终一致性限制。后台失败时检查 `comments sync failed` 日志，排除问题后可在 GitHub 重送失败的事件，或等待兜底同步。没有配置 Webhook 时，只有每 6 小时一次的定时同步。

### 快照与故障恢复

Worker 在读取 KV 时校验书籍 ID、线程、评论、时间及重复记录。若同一本书对应多个同名 issue，日志会记录 `comments issue conflict`、书籍 ID 和冲突编号。该书的 API 暂时返回 `503`，其余书照常同步。核对后只为正确的 issue 保留 `book:<稳定书籍 ID>` 标题，等待下一次成功同步。

增量更新只改变最近同步时间 `syncedAt`，保留上次完整核对时间 `fullSyncAt`，并清除旧 ETag。若连续 24 小时没有成功和 GitHub API 核对，即使有新通知也停止提供过期快照。增量通知中的 Markdown 源文以纯文本显示，完整核对时使用 GitHub 提供的纯文本。

当 issue 和评论列表都不足一整页、没有后续页且均有有效 ETag 时，下一轮同步会发送条件请求。两边都返回 `304` 时只更新快照时间。任一列表变化时会补取另一侧所需的数据，避免遗漏编辑、删除、锁定或改名。多页、缺少 ETag 或旧快照失效时重新完整读取。同步失败可在日志中按 `comments sync failed` 排查。

兜底核对默认使用匿名 GitHub API。若日志中出现 `403` 且 `x-ratelimit-remaining=0`，可根据 `x-ratelimit-reset`（Unix 秒）检查配额恢复时间。若经常受限，可在 Worker secret 中配置可选 `GITHUB_TOKEN`。该 token 应是仅针对评论公开仓库的 fine-grained token，权限只给 Issues: read；不得复用 `gh` 凭据。列表与 utterances 均不需要站点保存 GitHub 凭据。utterances 只在读者点击“发表评论”后加载，读者用 GitHub 登录发表。

utterances 使用 `issue-term` 回退匹配：已知对应 issue number 时，组件将 `issue-term` 替换为 `issue-number`；尚无 issue 时使用 `book:<稳定书籍 ID>`。utterances 创建新 issue 后，Worker 在下一次同步中发现该 term 并返回 issue number，读者点击“发表评论”时据此传入 `issue-number`。不要因书名或 URL 变化而改 ID。utterances GitHub App 对评论仓库只需 metadata 只读、Issues 读写；关闭 Issues 会阻止新线程创建。

Wrangler 按配置中的 `COMMENTS_CACHE` binding 自动创建并关联 KV namespace；不依赖或假设 namespace 的显示名称。数据 key 固定为 `comments:v1`。首次发布前做 dry run：检查 wrangler 配置、route/zone、binding、凭据来源和待部署 diff；`npx wrangler deploy --dry-run --config workers/comments/wrangler.jsonc` 仅检查打包，不发布。正式 Worker 部署需本次会话明确授权，使用 `npx wrangler deploy --config workers/comments/wrangler.jsonc`；这不部署 Pages。部署后分别检查 worker 日志、匿名 `GET /api/comments/<有效 ID>` 状态与 JSON 字段、评论计数和 `syncedAt`。响应 `503` 时先看 Cron 执行与 GitHub API 状态；快照超过 24 小时即视为 stale，不要用手工写入伪造快照或增加公开刷新接口。

若评论内容需隐藏或删除，在 GitHub 评论仓库对应 issue 中按 GitHub 流程处理；已删除或被最小化的评论会在下一次成功同步时从列表消失。误关或误锁可在 GitHub 重新打开或解锁；GitHub 删除的 issue/comment 通常无法恢复，需新建 issue 并按原 `book:<稳定书籍 ID>` term 关联，或接受其不再显示。若确认 KV 中仍有必须立即隐藏的旧评论，可在 GitHub 审核后通过已认证 Wrangler 只删除 `comments:v1`，使读取暂时 fail-closed 返回 `503`，等待下一次成功的 Webhook 同步或 Cron 重建快照：

```bash
npx wrangler kv key delete comments:v1 --binding COMMENTS_CACHE --remote --config workers/comments/wrangler.jsonc
```

此 KV 删除须本次明确授权；先确认 Wrangler 账号、配置中的 binding 和 key，严禁删除 namespace 或其他 key。不要写入手工拼造的快照。Worker 回滚使用已审核的 Worker 版本恢复，不回滚 Pages；恢复后检查 GET 与 KV 快照时间。

## 参考配置

站点名、域名和前端文案约束见 [`DESIGN.md`](../DESIGN.md)；术语见 [`CONTEXT.md`](../CONTEXT.md)。类别 ID 以 `src/lib/categories.ts` 为准。完整 CLI 选项请分别运行 `book`、`r2`、`mirror`、`baidu`、`pages`、`maintenance` 的 `--help`。
