# 危险品收运台账自动回填

读取货站「收运检查记录」，挑出危险品/锂电池运单，按《危险品收运台账》的列生成待回填行，
与台账已有运单号比对去重后输出待写入数据。独立小程序，不依赖 ULD 应用，也不改 ULD 应用。

## 目录

| 文件 | 说明 |
| --- | --- |
| `dg_ledger_sync.js` | 主程序（Node.js，需 Node 18+；`--push` 需本机 mcporter） |
| `config.json` | 货站地址 / token / userCode，金山文档 fileId、worksheetId |
| `ledger_known.json` | 台账已有运单号快照（354+ 条），用于去重 |
| `同步.bat` | 双击运行（默认扫描 昨天~今天，可跟在后面加参数如 `同步.bat --push`） |
| `out/pending.tsv` | 最近一次待回填行（TSV，14 列，可直接粘贴到金山文档表尾） |
| `out/pending.json` | 最近一次待回填行（JSON，供金山文档连接器写入） |
| `危险品台账回填.html` | 网页版界面（扫描、回填、与金山文档对比） |
| `bridge_server.js` | 网页版本地服务（默认 `http://127.0.0.1:8765`），代理货站接口与金山文档 |
| `启动.bat` | 双击启动网页版本地服务并打开页面 |
| `dg_core.js` | 命令行与网页版共用的核心逻辑 |

## 用法

```bat
:: 默认：昨天 ~ 今天
双击 同步.bat

:: 指定区间 / 航班
node dg_ledger_sync.js --from 2026-12-27 --to 2026-12-29
node dg_ledger_sync.js --date 2026-12-28 --flight JG2109

:: 写入金山文档成功后，把运单号记入快照，避免重复回填
node dg_ledger_sync.js --from 2026-12-28 --to 2026-12-28 --mark-written
```

## 识别规则

- 危险品运单：货站运单「是否危险品 = 是」，或挂了「锂电池检查 / 非放射性危险品检查 / 干冰检查」。
  （「防止隐含危险品检查」每票普货都会做，不当作危险品依据。）
- 已在 `ledger_known.json` 里的运单号跳过；同一批里重复的只留一条。

## 回填的列

| 列 | 来源 |
| --- | --- |
| 收运日期 | 收运时间（收运检查单 `pickupTime`，如 `2026-12-23 15:44:46`）的日期部分，格式 `2026年12月23日`；无收运时间时才用航班日期 |
| 航班号 | `flightCode` |
| 运单号 | `waybillCode`，转成 `619-11033923` 格式 |
| 品名 | 运单详情 `commodityName`（无意义如 `VARIOUS` 时改用 `commodityOtherName`，如 `危险品（锂电池第二部分）`） |
| 件数 | 运单详情 `traQuantity` |
| 重量 | 运单详情 `traWeightD`（kg） |
| 目的站 | `destinationStation` |
| 备注 | `自动回填；锂电池检查通过 郭书艺 2026-12-27 17:09`（取自收运检查单） |
| 入库时间 | 收运检查单最早的检查时间 `pickupTime`（无则取运单详情 `createTime`），格式 `HH:MM` |
| 出库时间 | 入库时间 + 2 小时，格式 `HH:MM`（跨天按 24 小时取模） |
| UN编号 / 类别 / 符合包装说明 / 图片 | 货站收运记录没有这些字段，留空待人工补 |

## 写入金山文档

**自动写入（完成一次授权后）**：`node dg_ledger_sync.js --push`（或 `同步.bat --push`），以及在网页端点「回填到台账」，会通过金山文档连接器
（mcporter 的 `kdocs-workbuddy`）写入待回填行：先追加一行，再按「收运日期 + 入库时间」把它移动到对应位置（自动保持按收运时间从早到晚的顺序，
合并单元格块整体顺移），每成功一行立即记入 `ledger_known.json`，重跑不会重复写。

**授权**：首次使用或授权过期时，运行 `node kdocs_auth.js`（或双击 `授权.bat`），用 WPS 个人账号打开输出的链接确认授权。
脚本会把令牌写入 `C:\Users\lenovo\.mcporter\mcporter.json` 的 `kdocs-workbuddy`。
（官方技能自带的 `get-token.js` 在本机会因 PowerShell 执行策略禁止运行 `mcporter.ps1` 而写配置失败，所以改用 `kdocs_auth.js`。）

**手动方式（无需授权）**：
- 打开 `out/pending.tsv`，整行复制，粘贴到《危险品收运台账.xlsx》Sheet1 表尾；粘贴后加 `--mark-written` 跑一次更新快照。
- 或让助手把 `out/pending.json` 写入金山文档。

## 网页版用法

双击 `启动.bat`，浏览器打开 `http://127.0.0.1:8765/`：选日期 → 扫描 → 写入金山文档。
扫描和读取金山文档对比时，页面会显示进度条和当前进度（第几天 / 已读取行数 / 百分比），进度由 `/api/scan-stream`、
`/api/compare-stream` 流式推送（NDJSON）；原来的 `/api/scan`、`/api/compare` 仍保留。
页面第 3 步「与金山文档对比」实时读取线上台账（只读），对照本地快照与当前扫描结果，列出：
线上新增（快照没有）、快照多出（线上没有）、线上重复运单号、扫描危险品但线上缺失；
可点「用线上台账更新本地快照」把 `ledger_known.json` 重建为线上实际运单（不改表格）。

## 维护

- `config.json` 的 `cargoToken` 是货站登录 token，过期后接口返回「登录失效」，重新粘贴新 token 即可。
- `ledger_known.json` 可随时用最新台账重新生成（从台账导出运单号列表）。
