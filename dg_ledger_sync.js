#!/usr/bin/env node
/*
 * 危险品收运台账自动回填（独立小程序，不依赖 ULD 应用）
 *
 * 作用：读取货站「收运检查记录」接口 → 挑出危险品/锂电池运单 → 拉运单详情 →
 *       按《危险品收运台账》的列生成待回填行 → 与台账已有运单号比对去重 →
 *       输出 out/pending.tsv / out/pending.json（供粘贴或由连接器写入金山文档）。
 *
 * 用法：
 *   node dg_ledger_sync.js                       # 默认：昨天 ~ 今天
 *   node dg_ledger_sync.js --from 2026-12-27 --to 2026-12-29
 *   node dg_ledger_sync.js --date 2026-12-28 --flight JG2109
 *   node dg_ledger_sync.js --push                # 生成待回填行后，直接调用金山文档连接器写入表格并记快照
 *   node dg_ledger_sync.js --from ... --mark-written   # 手动写入金山文档成功后，把运单号记入 ledger_known.json
 *
 * 配置：同目录 config.json（货站地址、token、userCode、金山文档 fileId/worksheetId）
 * --push 依赖金山文档授权：先运行 get-token.js 完成一次 WPS 授权（写入 ~/.mcporter/mcporter.json 的 kdocs-workbuddy）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const DIR = __dirname;
const CFG_PATH = path.join(DIR, 'config.json');
const KNOWN_PATH = path.join(DIR, 'ledger_known.json');
const OUT_DIR = path.join(DIR, 'out');

const COLUMNS = ['收运日期', '航班号', '运单号', '品名', 'UN编号', '件数', '重量', '类别', '符合包装说明', '入库时间', '出库时间', '目的站', '备注', '图片'];

/* ---------- 小工具 ---------- */

function pad2(n) { return ('0' + n).slice(-2); }
function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function addDays(d, n) { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
function cnDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return String(s || '');
  return m[1] + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
}
function digits(s) { return String(s == null ? '' : s).replace(/[^0-9]/g, ''); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function parseArgs(argv) {
  const out = { from: '', to: '', date: '', flight: '', mark: false, push: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') out.from = argv[++i] || '';
    else if (a === '--to') out.to = argv[++i] || '';
    else if (a === '--date') out.date = argv[++i] || '';
    else if (a === '--flight') out.flight = String(argv[++i] || '').toUpperCase();
    else if (a === '--mark-written') out.mark = true;
    else if (a === '--push') out.push = true;
    else if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
  }
  if (out.date) { out.from = out.date; out.to = out.date; }
  if (!out.from) out.from = ymd(addDays(today(), -1));
  if (!out.to) out.to = ymd(today());
  return out;
}

function printHelp() {
  console.log([
    '危险品收运台账回填',
    '  node dg_ledger_sync.js [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--flight 航班号] [--push] [--mark-written]',
    '  --from/--to  收运日期区间（按货站运单的 flightDate 过滤），默认 昨天~今天',
    '  --flight     只处理某个航班号（可选）',
    '  --push       直接通过金山文档连接器把待回填行追加进《危险品收运台账》，成功后自动记入 ledger_known.json',
    '  --mark-written 手动粘贴写入后，把本次待回填行的运单号记入 ledger_known.json'
  ].join('\n'));
}

function loadConfig() {
  if (!fs.existsSync(CFG_PATH)) {
    console.error('缺少配置文件 config.json');
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
  if (!cfg.cargoBase || !cfg.cargoToken) {
    console.error('config.json 需包含 cargoBase 与 cargoToken');
    process.exit(1);
  }
  return cfg;
}

/* ---------- 货站接口 ---------- */

async function cargoGet(cfg, apiPath, query) {
  const qs = Object.keys(query || {}).filter(function (k) { return query[k] !== undefined && query[k] !== null && query[k] !== ''; })
    .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&');
  const url = cfg.cargoBase.replace(/\/+$/, '') + apiPath + (qs ? '?' + qs : '');
  const headers = { token: cfg.cargoToken, userCode: String(cfg.userCode || ''), source: 'PCadmin', Origin: 'http://www.zuhuld.xyz' };
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: headers, signal: AbortSignal.timeout(20000) });
      const json = await res.json();
      if (json && (json.code === 1 || json.code === 0 || json.code === '1')) return json.data;
      const msg = String((json && (json.message || json.msg)) || ('code ' + (json && json.code)));
      if (/1003|登录|token|失效|过期/i.test(msg)) throw new Error('货站登录已失效，请更新 config.json 里的 cargoToken（' + msg + '）');
      throw new Error('货站接口返回错误：' + msg + ' @ ' + apiPath);
    } catch (e) {
      lastErr = e;
      if (/登录已失效/.test(String(e.message))) break;
      await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr || new Error('货站接口请求失败 @ ' + apiPath);
}

/* 读取某一天的收运检查记录（分页，直到取完） */
async function fetchPickupRecords(cfg, date) {
  let page = 1;
  const size = 200;
  const all = [];
  for (;;) {
    const data = await cargoGet(cfg, '/waybills/waybillInfo/getCheckPageInt', {
      pageNum: page, pageSize: size, flightDate: date, flightDateEnd: date
    });
    const recs = (data && Array.isArray(data.records)) ? data.records : [];
    all.push.apply(all, recs);
    const total = Number(data && data.total) || 0;
    if (!recs.length || all.length >= total || page >= 20) break;
    page++;
  }
  return all;
}

/* 危险品类检查单（「防止隐含危险品检查」每票普货都会做，不能当作危险品依据） */
const DANGER_TYPE_RE = /tPickupLithium|tPickupDangerous|tPickupNonradioactive|tPickupDryice/i;
const DG_ONLY_RE = /tPickupLithium|tPickupNonradioactive|tPickupDryice/i;
const DANGER_LIST_NAME = { tPickupLithium: '锂电池检查', tPickupDangerous: '防止隐含危险品检查', tPickupNonradioactive: '非放射性危险品检查', tPickupDryice: '干冰检查' };

function truthyFlag(v) {
  if (v === true || v === 1) return true;
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return s === '1' || s === '是' || s === 'Y' || s === 'TRUE';
}

/* 是否危险品/锂电池运单：货站「是否危险品=是」或挂有锂电池/非放射性/干冰检查单 */
function isDangerous(rec) {
  if (truthyFlag(rec && rec.isDanger)) return true;
  const sit = String((rec && rec.checkSituation) || '') + ',' + String((rec && rec.actualSituation) || '');
  if (DG_ONLY_RE.test(sit)) return true;
  const dl = (rec && rec.detailList) || [];
  for (let i = 0; i < dl.length; i++) {
    if (dl[i] && DG_ONLY_RE.test(String(dl[i].pickupType || ''))) return true;
  }
  return false;
}

/* 运单号 61911033890 → 619-11033890（台账习惯格式） */
function formatWaybill(code) {
  const d = digits(code);
  if (d.length === 11) return d.slice(0, 3) + '-' + d.slice(3);
  return String(code || '');
}

function pickName(detail, rec) {
  const cand = [];
  if (detail) {
    const cn = String(detail.commodityName || '').replace(/\s+/g, ' ').trim();
    if (cn && !/^VARIOUS\b/i.test(cn)) cand.push(cn);
    const other = String(detail.commodityOtherName || '').replace(/\s+/g, ' ').trim();
    if (other) cand.push(other);
  }
  const g = String((rec && rec.goodsName) || '').replace(/\s+/g, ' ').trim();
  if (g && !/^VARIOUS\b/i.test(g)) cand.push(g);
  return cand.length ? cand[0] : (g || '');
}

function checkSummary(rec) {
  const dl = (rec && rec.detailList) || [];
  const parts = [];
  let seen = {};
  for (let i = 0; i < dl.length; i++) {
    const d = dl[i];
    if (!d) continue;
    const type = String(d.pickupType || '');
    if (!DG_ONLY_RE.test(type) || seen[type]) continue;
    seen[type] = 1;
    const name = DANGER_LIST_NAME[type] || d.pickupName || type.replace('tPickup', '');
    const st = String(d.pickupDetail) === '0' ? '通过' : (String(d.pickupDetail) === '1' ? '不通过' : String(d.pickupDetail == null ? '未填' : d.pickupDetail));
    const who = d.pickupUserName ? ' ' + d.pickupUserName : '';
    const tm = d.pickupTime ? ' ' + String(d.pickupTime).slice(0, 16) : '';
    parts.push(name + st + who + tm);
  }
  return parts.join('；');
}

/* 组一行台账数据（14 列） */
function buildRow(rec, detail) {
  const date = String((rec && rec.flightDate) || '').slice(0, 10);
  const quantity = (detail && detail.traQuantity != null) ? detail.traQuantity : rec.traQuantity;
  let weight = detail && detail.traWeightD != null ? detail.traWeightD : null;
  if (weight == null && rec.traWeight != null) weight = Math.round(Number(rec.traWeight) / 1000);
  const dest = (detail && detail.destinationStation) || rec.destinationStation || '';
  const remark = '自动回填' + (checkSummary(rec) ? '；' + checkSummary(rec) : '');
  return [
    cnDate(date),                               // 0 收运日期
    String(rec.flightCode || ''),               // 1 航班号
    formatWaybill(rec.waybillCode),             // 2 运单号
    pickName(detail, rec),                      // 3 品名
    '',                                         // 4 UN编号（货站收运记录不含，待人工补）
    quantity == null ? '' : String(quantity),   // 5 件数
    weight == null ? '' : String(weight),       // 6 重量(kg)
    '',                                         // 7 类别
    '',                                         // 8 符合包装说明
    '',                                         // 9 入库时间
    '',                                         // 10 出库时间
    String(dest),                               // 11 目的站
    remark,                                     // 12 备注
    ''                                          // 13 图片
  ];
}

function loadKnown() {
  if (!fs.existsSync(KNOWN_PATH)) return { rows: [] };
  try { return JSON.parse(fs.readFileSync(KNOWN_PATH, 'utf8')); } catch (e) { return { rows: [] }; }
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/* ---------- 金山文档写入（通过 mcporter + kdocs-workbuddy 授权） ---------- */

function mcporterConfigPath() {
  return path.join(os.homedir(), '.mcporter', 'mcporter.json');
}

function mcporterReady() {
  const p = mcporterConfigPath();
  if (!fs.existsSync(p)) return { ok: false, msg: '未找到金山文档授权配置 ' + p + '，请先运行 get-token.js 完成 WPS 授权' };
  let txt = '';
  try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { return { ok: false, msg: '读取授权配置失败：' + e.message }; }
  if (txt.indexOf('kdocs-workbuddy') < 0) return { ok: false, msg: '授权配置中没有 kdocs-workbuddy，请重新运行 get-token.js 授权' };
  return { ok: true, path: p };
}

function findMcporterCli() {
  const local = path.join(path.dirname(process.execPath), 'node_modules', 'mcporter', 'dist', 'cli.js');
  if (fs.existsSync(local)) return { cmd: process.execPath, pre: [local] };
  return { cmd: process.platform === 'win32' ? 'mcporter.cmd' : 'mcporter', pre: [], shell: process.platform === 'win32' };
}

function parseMcpText(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) {}
  const m = /"code"\s*:\s*"?(0|-?\d+)"?/.exec(t);
  if (m) return { code: Number(m[1]), msg: t };
  return null;
}

function kdocsCall(tool, args) {
  const cli = findMcporterCli();
  const argv = cli.pre.concat(['call', '--server', 'kdocs-workbuddy', '--tool', tool, '--args', JSON.stringify(args), '--output', 'json', '--config', mcporterConfigPath()]);
  const r = spawnSync(cli.cmd, argv, { encoding: 'utf8', timeout: 90000, maxBuffer: 20 * 1024 * 1024, shell: !!cli.shell, windowsHide: true });
  if (r.error) return { ok: false, msg: '调用金山文档连接器失败：' + r.error.message };
  const out = String(r.stdout || '').trim();
  const err = String(r.stderr || '').trim();
  if (r.status !== 0 && !out) return { ok: false, msg: '连接器退出码 ' + r.status + (err ? '：' + err.slice(0, 300) : '') };
  let j = null;
  try { j = JSON.parse(out); } catch (e) {}
  if (j && Array.isArray(j.content)) {
    const text = j.content.map(function (c) { return (c && c.text) || ''; }).join('\n');
    const inner = parseMcpText(text);
    if (inner && inner.code !== undefined) return { ok: Number(inner.code) === 0, msg: String(inner.msg || text) };
    if (j.isError) return { ok: false, msg: text || err || '连接器返回错误' };
    return { ok: true, msg: text };
  }
  if (j && j.code !== undefined) return { ok: Number(j.code) === 0, msg: String(j.message || j.msg || out) };
  if (j) return { ok: true, msg: out };
  const loose = parseMcpText(out);
  if (loose && loose.code !== undefined) return { ok: Number(loose.code) === 0, msg: String(loose.msg || out) };
  if (err && /error|failed|invalid/i.test(err) && !/success/i.test(out)) return { ok: false, msg: out || err };
  return { ok: /success|成功|ok/i.test(out), msg: out || err || '空响应' };
}

function rowToRangeData(row) {
  const arr = [];
  for (let i = 0; i < row.length; i++) {
    const v = row[i] == null ? '' : String(row[i]);
    if (v === '') continue;
    arr.push({ op_type: 'cell_operation_type_formula', col: i, formula: v });
  }
  return arr;
}

async function pushPending(cfg, pending, known) {
  const kc = cfg.kdocs || {};
  if (!kc.fileId || !kc.worksheetId) return { ok: 0, fail: pending.length, msg: 'config.json 缺少 kdocs.fileId 或 kdocs.worksheetId' };
  let ok = 0, fail = 0;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i];
    const core = require('./dg_core.js');
    const res = core.insertRowSorted(kc, p.row);
    if (res.ok) {
      ok++;
      p.pushed = true;
      if (!known.rows.some(function (r) { return r && r.wb === p.wb; })) {
        known.rows.push({ wb: p.wb, waybill: p.waybill, date: p.row[0], flight: p.row[1] });
        known.updatedAt = new Date().toISOString();
        fs.writeFileSync(KNOWN_PATH, JSON.stringify(known, null, 1), 'utf8');
      }
      console.log('  ✓ ' + (res.msg || '已写入') + ' ' + p.waybill + '（' + p.row[0] + ' ' + p.row[1] + '）');
    } else {
      fail++;
      console.error('  ✗ 写入失败 ' + p.waybill + '：' + String(res.msg || '').slice(0, 300));
    }
    if (i < pending.length - 1) { /* 逐行写入，稍作间隔避免触发限流 */ await sleep(600); }
  }
  return { ok: ok, fail: fail };
}

/* ---------- 主流程 ---------- */

(async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const known = loadKnown();
  const knownSet = {};
  (known.rows || []).forEach(function (r) { if (r && r.wb) knownSet[String(r.wb)] = r; });

  const dates = [];
  for (let d = new Date(args.from + 'T00:00:00'); ymd(d) <= args.to; d = addDays(d, 1)) dates.push(ymd(d));
  if (!dates.length) { console.error('日期区间无效'); process.exit(1); }

  console.log('货站：' + cfg.cargoBase + '   区间：' + args.from + ' ~ ' + args.to + (args.flight ? '   航班：' + args.flight : ''));

  let scanned = 0, danger = 0;
  const pending = [];
  const seen = {};

  for (const d of dates) {
    let recs = [];
    try { recs = await fetchPickupRecords(cfg, d); }
    catch (e) { console.error('[' + d + '] 读取收运检查记录失败：' + e.message); process.exitCode = 1; continue; }
    let dayDanger = 0;
    for (const rec of recs) {
      if (!rec || !rec.waybillCode) continue;
      if (args.flight && String(rec.flightCode || '').toUpperCase() !== args.flight) continue;
      scanned++;
      if (!isDangerous(rec)) continue;
      dayDanger++; danger++;
      const wb = digits(rec.waybillCode);
      if (knownSet[wb]) { continue; }          // 台账已有，跳过
      if (seen[wb]) { continue; }              // 本次重复出现
      seen[wb] = 1;
      let detail = null;
      try { detail = await cargoGet(cfg, '/waybills/waybillInfo/getByCodeComInt', { waybillCode: rec.waybillCode }); }
      catch (e) { console.error('  运单详情读取失败 ' + rec.waybillCode + '：' + e.message); }
      pending.push({
        wb: wb,
        waybill: formatWaybill(rec.waybillCode),
        flight: rec.flightCode,
        date: String(rec.flightDate || d).slice(0, 10),
        row: buildRow(rec, detail)
      });
    }
    console.log('  ' + d + '：运单 ' + recs.length + ' 票，危险品 ' + dayDanger + ' 票');
  }

  const stamp = new Date();
  const tag = stamp.getFullYear() + pad2(stamp.getMonth() + 1) + pad2(stamp.getDate()) + '_' + pad2(stamp.getHours()) + pad2(stamp.getMinutes()) + pad2(stamp.getSeconds());

  if (!pending.length) {
    console.log('扫描 ' + scanned + ' 票运单，危险品 ' + danger + ' 票，全部已在台账中，无需回填。');
    return;
  }

  const tsvHeader = COLUMNS.join('\t');
  const tsv = pending.map(function (p) { return p.row.join('\t'); }).join('\n');
  writeText(path.join(OUT_DIR, 'pending.tsv'), tsvHeader + '\n' + tsv + '\n');
  writeText(path.join(OUT_DIR, 'pending.json'), JSON.stringify({
    generatedAt: stamp.toISOString(), from: args.from, to: args.to, flight: args.flight || '', columns: COLUMNS,
    rows: pending.map(function (p) { return p.row; }),
    items: pending
  }, null, 1));
  writeText(path.join(OUT_DIR, 'pending_' + tag + '.json'), JSON.stringify({
    generatedAt: stamp.toISOString(), from: args.from, to: args.to, flight: args.flight || '', columns: COLUMNS,
    rows: pending.map(function (p) { return p.row; }), items: pending
  }, null, 1));

  console.log('\n待回填 ' + pending.length + ' 行（台账中尚无的运单）：');
  console.log(COLUMNS.join(' | '));
  pending.forEach(function (p) { console.log('  ' + p.row.join(' | ')); });
  console.log('\n已输出：' + path.join(OUT_DIR, 'pending.tsv') + '（TSV，可直接粘贴进金山文档表尾）');
  console.log('        ' + path.join(OUT_DIR, 'pending.json') + '（JSON，供连接器写入）');

  let pushedAll = false;
  if (args.push) {
    const ready = mcporterReady();
    if (!ready.ok) {
      console.error('\n无法写入金山文档：' + ready.msg);
      process.exitCode = 1;
    } else {
      console.log('\n正在通过金山文档连接器追加 ' + pending.length + ' 行到《' + ((cfg.kdocs && cfg.kdocs.fileName) || '危险品收运台账.xlsx') + '》…');
      const r = await pushPending(cfg, pending, known);
      console.log('写入完成：成功 ' + r.ok + ' 行，失败 ' + r.fail + ' 行' + (r.fail ? '（失败原因见上）' : ''));
      if (r.fail) process.exitCode = 1;
      pushedAll = (r.fail === 0);
    }
  }

  if (args.mark) {
    let added = 0;
    pending.forEach(function (p) {
      if (known.rows.some(function (r) { return r && r.wb === p.wb; })) return;
      known.rows.push({ wb: p.wb, waybill: p.waybill, date: p.row[0], flight: p.row[1] });
      added++;
    });
    known.updatedAt = stamp.toISOString();
    fs.writeFileSync(KNOWN_PATH, JSON.stringify(known, null, 1), 'utf8');
    console.log('已把 ' + added + ' 票运单号记入 ledger_known.json');
  }

  if (!args.push && !args.mark) {
    console.log('提示：UN编号 / 类别 / 符合包装说明 / 入库出库时间 货站收运记录里没有，留空待人工补；加 --push 可直接写入金山文档，写入成功后自动记入台账快照。');
  } else if (args.push && pushedAll) {
    console.log('已自动记入 ledger_known.json，再跑同一区间不会重复写入。');
  }
})().catch(function (e) {
  console.error('运行失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});
