'use strict';
/*
 * dg_core.js — 危险品台账回填的共用逻辑（CLI 与本地服务/网页共用）
 * 只放纯函数与网络/接口封装，不做命令行解析、不写业务输出文件。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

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

/* ---------- 识别与组行 ---------- */
const DANGER_TYPE_RE = /tPickupLithium|tPickupDangerous|tPickupNonradioactive|tPickupDryice/i;
/* 「防止隐含危险品检查」每票普货都会做，不能当作危险品依据 */
const DG_ONLY_RE = /tPickupLithium|tPickupNonradioactive|tPickupDryice/i;
const DANGER_LIST_NAME = {
  tPickupLithium: '锂电池检查',
  tPickupDangerous: '防止隐含危险品检查',
  tPickupNonradioactive: '非放射性危险品检查',
  tPickupDryice: '干冰检查'
};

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
  const seen = {};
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

/* 收运时间：取收运检查单里最早的检查时间（pickupTime），没有则退回运单详情创建时间 */
function pickupTimeOf(rec, detail) {
  const dl = (rec && rec.detailList) || [];
  let best = '';
  for (let i = 0; i < dl.length; i++) {
    const t = dl[i] && dl[i].pickupTime != null ? String(dl[i].pickupTime).trim() : '';
    if (!t) continue;
    if (!best || t < best) best = t;
  }
  if (!best && detail && detail.createTime) best = String(detail.createTime).trim();
  return best;
}

/* 从时间字符串里取 HH:MM（台账入库/出库时间列的习惯格式） */
function hmOf(t) {
  const m = /(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return '';
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return '';
  return pad2(h) + ':' + m[2];
}

/* HH:MM 加若干小时，跨天按 24 小时取模 */
function addHoursHm(hm, hours) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hm || ''));
  if (!m) return '';
  const total = (((Number(m[1]) * 60 + Number(m[2]) + hours * 60) % 1440) + 1440) % 1440;
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}

/* 收运日期 = 收运时间的日期部分（无收运时间时退回航班日期） */
function recvDateOf(rec, pickupAt) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(pickupAt || '').trim());
  if (m) return m[1];
  return String((rec && rec.flightDate) || '').slice(0, 10);
}

/* 组一行台账数据（14 列） */
function buildRow(rec, detail) {
  const pickupAt = pickupTimeOf(rec, detail);          /* 收运时间，如 2026-12-23 15:44:46 */
  const date = recvDateOf(rec, pickupAt);              /* 收运日期（不是航班日期） */
  const quantity = (detail && detail.traQuantity != null) ? detail.traQuantity : rec.traQuantity;
  let weight = detail && detail.traWeightD != null ? detail.traWeightD : null;
  if (weight == null && rec.traWeight != null) weight = Math.round(Number(rec.traWeight) / 1000);
  const dest = (detail && detail.destinationStation) || rec.destinationStation || '';
  const cs = checkSummary(rec);
  const remark = '自动回填' + (cs ? '；' + cs : '');
  const inTime = hmOf(pickupAt);                        /* 入库时间 = 收运时间 */
  const outTime = inTime ? addHoursHm(inTime, 2) : ''; /* 出库时间 = 入库时间 + 2 小时 */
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
    inTime,                                     // 9 入库时间（收运时间 HH:MM）
    outTime,                                    // 10 出库时间（入库 +2 小时 HH:MM）
    String(dest),                               // 11 目的站
    remark,                                     // 12 备注
    ''                                          // 13 图片
  ];
}

/* ---------- 货站接口 ---------- */
async function cargoGet(cfg, apiPath, query) {
  const qs = Object.keys(query || {}).filter(function (k) { return query[k] !== undefined && query[k] !== null && query[k] !== ''; })
    .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&');
  const url = String(cfg.cargoBase || '').replace(/\/+$/, '') + apiPath + (qs ? '?' + qs : '');
  const headers = { token: cfg.cargoToken, userCode: String(cfg.userCode || ''), source: 'PCadmin' };
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: headers, signal: AbortSignal.timeout(20000) });
      const json = await res.json();
      if (json && (json.code === 1 || json.code === 0 || json.code === '1')) return json.data;
      const msg = String((json && (json.message || json.msg)) || ('code ' + (json && json.code)));
      if (/1003|登录|token|失效|过期/i.test(msg)) throw new Error('货站登录已失效，请更新货站 token（' + msg + '）');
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

/* 并发执行，保持结果顺序；limit 控制并发数 */
async function runPool(len, limit, worker) {
  let next = 0;
  const runners = [];
  const n = Math.max(1, Math.min(limit, len));
  for (let k = 0; k < n; k++) {
    runners.push((async function () {
      for (;;) {
        const i = next++;
        if (i >= len) return;
        await worker(i);
      }
    })());
  }
  await Promise.all(runners);
}

/* 扫描区间，返回逐日统计 + 危险品条目（含已在台账 / 待回填两种状态）
 * 日期之间、运单详情之间并发读取，进度通过 opts.onEvent 推送 */
async function scanRange(cfg, opts) {
  const from = opts.from, to = opts.to, flight = String(opts.flight || '').toUpperCase().replace(/\s+/g, '');
  const known = opts.known || { rows: [] };
  const emit = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};
  const knownSet = {};
  (known.rows || []).forEach(function (r) { if (r && r.wb) knownSet[String(r.wb)] = r; });

  const dates = [];
  for (let d = new Date(from + 'T00:00:00'); ymd(d) <= to; d = addDays(d, 1)) dates.push(ymd(d));
  if (!dates.length) throw new Error('日期区间无效');

  const DAY_CONC = Math.max(1, Math.min(Number(opts.dayConcurrency) || 4, 6));
  const DETAIL_CONC = Math.max(1, Math.min(Number(opts.detailConcurrency) || 4, 6));

  let scanned = 0, danger = 0, dayDoneCount = 0;
  const errors = [];
  const dayResults = new Array(dates.length);

  /* 第一阶段：并发读取每一天的收运检查记录 */
  await runPool(dates.length, DAY_CONC, async function (idx) {
    const d = dates[idx];
    emit({ phase: 'day-start', date: d, done: dayDoneCount, total: dates.length, scanned: scanned, danger: danger });
    let recs = [], err = '';
    try { recs = await fetchPickupRecords(cfg, d); }
    catch (e) { err = e.message; }
    let dayDanger = 0;
    if (!err) {
      for (const rec of recs) {
        if (!rec || !rec.waybillCode) continue;
        if (flight && String(rec.flightCode || '').toUpperCase() !== flight) continue;
        scanned++;
        if (!isDangerous(rec)) continue;
        dayDanger++; danger++;
      }
    } else {
      errors.push({ date: d, msg: err });
    }
    dayResults[idx] = { d: d, recs: recs, err: err, dayDanger: dayDanger };
    dayDoneCount++;
    emit({
      phase: 'day-done', date: d, done: dayDoneCount, total: dates.length,
      scanned: scanned, danger: danger, dayTotal: recs.length, dayDanger: dayDanger,
      error: err || undefined
    });
  });

  /* 第二阶段：按日期顺序整理危险品条目，需要回填的先占位 */
  const days = [];
  const items = [];
  const pending = [];
  const seen = {};
  const detailJobs = [];
  for (const r of dayResults) {
    if (r.err) { days.push({ date: r.d, total: 0, danger: 0, error: r.err }); continue; }
    for (const rec of r.recs) {
      if (!rec || !rec.waybillCode) continue;
      if (flight && String(rec.flightCode || '').toUpperCase() !== flight) continue;
      if (!isDangerous(rec)) continue;
      const wb = digits(rec.waybillCode);
      if (seen[wb]) continue;
      seen[wb] = 1;
      const base = {
        wb: wb,
        waybill: formatWaybill(rec.waybillCode),
        flight: rec.flightCode,
        date: recvDateOf(rec, pickupTimeOf(rec, null)),
        goods: rec.goodsName || '',
        dest: rec.destinationStation || '',
        checks: checkSummary(rec),
        inLedger: !!knownSet[wb]
      };
      if (base.inLedger) {
        items.push(Object.assign(base, { status: 'known', row: null, note: '台账已有，跳过' }));
        continue;
      }
      const item = Object.assign(base, { status: 'pending', row: null, note: '' });
      items.push(item);
      pending.push(item);
      detailJobs.push({ item: item, rec: rec });
    }
    days.push({ date: r.d, total: r.recs.length, danger: r.dayDanger });
  }

  /* 第三阶段：并发读取待回填运单的详情，生成台账行 */
  const detailTotal = detailJobs.length;
  if (detailTotal) {
    let detailDone = 0;
    emit({ phase: 'detail-start', done: 0, total: detailTotal });
    await runPool(detailTotal, DETAIL_CONC, async function (idx) {
      const j = detailJobs[idx];
      let detail = null, detailErr = '';
      try { detail = await cargoGet(cfg, '/waybills/waybillInfo/getByCodeComInt', { waybillCode: j.rec.waybillCode }); }
      catch (e) { detailErr = e.message; }
      j.item.row = buildRow(j.rec, detail);
      j.item.note = detailErr ? ('运单详情读取失败：' + detailErr) : '';
      detailDone++;
      emit({ phase: 'detail-done', done: detailDone, total: detailTotal, waybill: j.item.waybill });
    });
  }

  return { from: from, to: to, flight: flight, scanned: scanned, danger: danger, days: days, items: items, pending: pending, errors: errors };
}

/* ---------- 金山文档写入（mcporter + kdocs-workbuddy 授权） ---------- */
function mcporterConfigPath() {
  return path.join(os.homedir(), '.mcporter', 'mcporter.json');
}

function mcporterReady() {
  const p = mcporterConfigPath();
  if (!fs.existsSync(p)) return { ok: false, msg: '未找到金山文档授权配置 ' + p + '，请先运行授权（kdocs_auth.js 或 授权.bat）' };
  let txt = '';
  try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { return { ok: false, msg: '读取授权配置失败：' + e.message }; }
  if (txt.indexOf('kdocs-workbuddy') < 0) return { ok: false, msg: '授权配置中没有 kdocs-workbuddy，请重新运行授权' };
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
    if (inner && inner.code !== undefined) return { ok: Number(inner.code) === 0, msg: String(inner.msg || inner.message || text), data: inner.data };
    if (j.isError) return { ok: false, msg: text || err || '连接器返回错误' };
    return { ok: true, msg: text };
  }
  if (j && j.code !== undefined) return { ok: Number(j.code) === 0, msg: String(j.message || j.msg || out), data: j.data };
  if (j) return { ok: true, msg: out };
  const loose = parseMcpText(out);
  if (loose && loose.code !== undefined) return { ok: Number(loose.code) === 0, msg: String(loose.message || loose.msg || out) };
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

/* 追加一行到金山文档 */
function appendRow(kdocsCfg, row) {
  return kdocsCall('sheet.add_row', {
    file_id: kdocsCfg.fileId,
    worksheet_id: Number(kdocsCfg.worksheetId),
    range_data: rowToRangeData(row)
  });
}

/* ---------- 金山文档读取（只读，用于对比） ---------- */
function kdocsSheetInfo(kdocsCfg) {
  const r = kdocsCall('sheet.get_sheets_info', { file_id: kdocsCfg.fileId });
  if (!r.ok) throw new Error('读取工作表信息失败：' + r.msg);
  const detail = (r.data && r.data.detail) || r.data || {};
  const list = detail.sheetsInfo || [];
  if (!list.length) throw new Error('金山文档未返回工作表信息');
  let sh = null;
  const wantId = Number(kdocsCfg.worksheetId);
  for (let i = 0; i < list.length; i++) if (Number(list[i].sheetId) === wantId) { sh = list[i]; break; }
  if (!sh) for (let i = 0; i < list.length; i++) if (String(list[i].sheetName || '') === String(kdocsCfg.sheetName || '')) { sh = list[i]; break; }
  if (!sh) sh = list[0];
  return sh;
}

/* 把 get_range_data 返回的单元格解析成运单条目（按运单号列识别有效数据行） */
function parseLedgerCells(sh, rowTo, colTo, rd) {
  const grid = {};
  rd.forEach(function (c) {
    const rr = Number(c.rowFrom);
    if (!grid[rr]) grid[rr] = {};
    grid[rr][Number(c.colFrom)] = String(c.cellText == null ? '' : c.cellText).trim();
  });
  const rowIdxs = Object.keys(grid).map(Number).sort(function (a, b) { return a - b; });
  if (!rowIdxs.length) throw new Error('台账为空');
  let headerRow = rowIdxs[0];
  for (let k = 0; k < Math.min(rowIdxs.length, 5); k++) {
    const g = grid[rowIdxs[k]] || {};
    const hasWb = Object.keys(g).some(function (c) { return /运单号/.test(g[c]); });
    if (hasWb) { headerRow = rowIdxs[k]; break; }
  }
  const hg = grid[headerRow] || {};
  let colDate = 0, colFlight = 1, colWb = 2, colGoods = 3, colPcs = 5, colWeight = 6, colRemark = 12, colIn = 9;
  Object.keys(hg).forEach(function (c) {
    const t = hg[c], ci = Number(c);
    if (/收运日期/.test(t)) colDate = ci;
    else if (/航班号/.test(t)) colFlight = ci;
    else if (/运单号/.test(t)) colWb = ci;
    else if (/^品名/.test(t)) colGoods = ci;
    else if (/件数/.test(t)) colPcs = ci;
    else if (/重量/.test(t)) colWeight = ci;
    else if (/备注/.test(t)) colRemark = ci;
    else if (/入库时间/.test(t)) colIn = ci;
  });
  const entries = [];
  const byWb = {};
  rowIdxs.forEach(function (ri) {
    if (ri <= headerRow) return;
    const g = grid[ri] || {};
    const rawWb = g[colWb] || '';
    const wb = digits(rawWb);
    if (wb.length < 8) return;
    const e = {
      wb: wb,
      waybill: formatWaybill(rawWb),
      date: g[colDate] || '',
      flight: g[colFlight] || '',
      goods: g[colGoods] || '',
      pcs: g[colPcs] || '',
      weight: g[colWeight] || '',
      time: g[colIn] || '',
      remark: g[colRemark] || '',
      excelRow: ri + 1
    };
    entries.push(e);
    if (!byWb[wb]) byWb[wb] = [];
    byWb[wb].push(e);
  });
  const duplicates = [];
  Object.keys(byWb).forEach(function (wb) {
    if (byWb[wb].length > 1) {
      duplicates.push({
        wb: wb, waybill: byWb[wb][0].waybill, count: byWb[wb].length,
        excelRows: byWb[wb].map(function (x) { return x.excelRow; }),
        date: byWb[wb][0].date, flight: byWb[wb][0].flight
      });
    }
  });
  duplicates.sort(function (a, b) { return a.excelRows[0] - b.excelRows[0]; });
  return {
    sheetId: Number(sh.sheetId), sheetName: sh.sheetName || '',
    rowTo: rowTo, totalCells: rd.length,
    entries: entries, byWb: byWb, duplicates: duplicates
  };
}

/* 读取整张台账 → 解析成运单条目（按运单号列识别有效数据行） */
function readLedger(kdocsCfg) {
  const sh = kdocsSheetInfo(kdocsCfg);
  const rowTo = Math.min(Number(sh.rowTo == null ? 0 : sh.rowTo), 8000);
  const colTo = Math.min(Number(sh.colTo == null ? 13 : sh.colTo), 40);
  const r = kdocsCall('sheet.get_range_data', {
    file_id: kdocsCfg.fileId,
    worksheet_id: Number(sh.sheetId),
    response_mode: 'display',
    range: { rowFrom: 0, rowTo: rowTo, colFrom: 0, colTo: colTo }
  });
  if (!r.ok) throw new Error('读取台账数据失败：' + r.msg);
  const detail = (r.data && r.data.detail) || r.data || {};
  return parseLedgerCells(sh, rowTo, colTo, detail.rangeData || []);
}

/* ---------- 金山文档直连 HTTP（复用会话，免每次启动 mcporter 进程，供对比读取加速） ---------- */
let mcpSession = null;

function readMcpServerCfg() {
  const p = mcporterConfigPath();
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const s = (j.mcpServers || j.servers || {})['kdocs-workbuddy'];
  if (!s || !s.baseUrl) throw new Error('mcporter 配置缺少 kdocs-workbuddy 的 baseUrl');
  return { baseUrl: s.baseUrl, headers: s.headers || {} };
}

function parseMcpHttpResponse(text, contentType) {
  const payloads = [];
  if (/text\/event-stream/i.test(String(contentType || ''))) {
    String(text || '').split(/\r?\n/).forEach(function (line) {
      const m = /^data:\s*(.*)$/.exec(line);
      if (m && m[1].trim()) payloads.push(m[1]);
    });
  } else {
    payloads.push(text);
  }
  for (const p of payloads) {
    let j = null;
    try { j = JSON.parse(p); } catch (e) { continue; }
    if (j && j.error) throw new Error((j.error && j.error.message) || 'MCP 返回错误');
    if (j && j.result) return j.result;
  }
  return null;
}

async function mcpInitialize(cfg) {
  const headers = Object.assign({ 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }, cfg.headers);
  const res = await fetch(cfg.baseUrl, {
    method: 'POST', headers: headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dg-ledger', version: '1.0' } } }),
    signal: AbortSignal.timeout(30000)
  });
  const txt = await res.text();
  if (!res.ok) throw new Error('MCP 初始化失败：HTTP ' + res.status + ' ' + txt.slice(0, 150));
  const sid = res.headers.get('mcp-session-id');
  if (sid) {
    try {
      await fetch(cfg.baseUrl, {
        method: 'POST',
        headers: Object.assign({}, headers, { 'Mcp-Session-Id': sid }),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: AbortSignal.timeout(15000)
      }).then(function (r) { return r.text(); });
    } catch (e) {}
  }
  return sid;
}

/* 异步调用金山文档工具，返回结构与 kdocsCall 一致：{ok, msg, data} */
async function kdocsCallHttp(tool, args) {
  const cfg = readMcpServerCfg();
  const headers = Object.assign({ 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }, cfg.headers);
  const doCall = async function (sid) {
    const h = Object.assign({}, headers);
    if (sid) h['Mcp-Session-Id'] = sid;
    const res = await fetch(cfg.baseUrl, {
      method: 'POST', headers: h,
      body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(60000)
    });
    const text = await res.text();
    if (!res.ok) { const err = new Error('HTTP ' + res.status + ' ' + text.slice(0, 150)); err.status = res.status; throw err; }
    const r = parseMcpHttpResponse(text, res.headers.get('content-type'));
    const innerText = (r && Array.isArray(r.content)) ? r.content.map(function (c) { return (c && c.text) || ''; }).join('\n') : '';
    if (r && r.isError) return { ok: false, msg: innerText || '连接器返回错误' };
    const inner = parseMcpText(innerText);
    if (inner && inner.code !== undefined) return { ok: Number(inner.code) === 0, msg: String(inner.message || inner.msg || innerText), data: inner.data };
    if (inner) return { ok: true, msg: innerText, data: inner };
    return { ok: true, msg: innerText };
  };
  if (!mcpSession) mcpSession = await mcpInitialize(cfg);
  try {
    return await doCall(mcpSession);
  } catch (e) {
    if (e && (e.status === 400 || e.status === 404)) {
      mcpSession = await mcpInitialize(cfg);
      return await doCall(mcpSession);
    }
    throw e;
  }
}

async function kdocsSheetInfoAsync(kdocsCfg) {
  const r = await kdocsCallHttp('sheet.get_sheets_info', { file_id: kdocsCfg.fileId });
  if (!r.ok) throw new Error('读取工作表信息失败：' + r.msg);
  const detail = (r.data && r.data.detail) || r.data || {};
  const list = detail.sheetsInfo || [];
  if (!list.length) throw new Error('金山文档未返回工作表信息');
  let sh = null;
  const wantId = Number(kdocsCfg.worksheetId);
  for (let i = 0; i < list.length; i++) if (Number(list[i].sheetId) === wantId) { sh = list[i]; break; }
  if (!sh) for (let i = 0; i < list.length; i++) if (String(list[i].sheetName || '') === String(kdocsCfg.sheetName || '')) { sh = list[i]; break; }
  if (!sh) sh = list[0];
  return sh;
}

async function readLedgerAsync(kdocsCfg, shOpt) {
  const sh = shOpt || await kdocsSheetInfoAsync(kdocsCfg);
  const rowTo = Math.min(Number(sh.rowTo == null ? 0 : sh.rowTo), 8000);
  const colTo = Math.min(Number(sh.colTo == null ? 13 : sh.colTo), 40);
  const r = await kdocsCallHttp('sheet.get_range_data', {
    file_id: kdocsCfg.fileId,
    worksheet_id: Number(sh.sheetId),
    response_mode: 'display',
    range: { rowFrom: 0, rowTo: rowTo, colFrom: 0, colTo: colTo }
  });
  if (!r.ok) throw new Error('读取台账数据失败：' + r.msg);
  const detail = (r.data && r.data.detail) || r.data || {};
  return parseLedgerCells(sh, rowTo, colTo, detail.rangeData || []);
}

/* ---------- 按收运时间插入到对应位置 ---------- */
function parseDateKey(s) {
  s = String(s || '').trim();
  let m = /^(\d{4})年(\d{1,2})月(\d{1,2})[日号]/.exec(s);
  if (m) return m[1] + pad2(m[2]) + pad2(m[3]);
  m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s);
  if (m) return m[1] + pad2(m[2]) + pad2(m[3]);
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return m[1] + pad2(m[2]) + pad2(m[3]);
  return '';
}
function parseHmKey(s) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '').trim());
  return m ? pad2(m[1]) + ':' + m[2] : '';
}
function timeSortKey(dateStr, timeStr) {
  const d = parseDateKey(dateStr);
  if (!d) return '99999999 99:99';
  return d + ' ' + (parseHmKey(timeStr) || '00:00');
}

/* 写入一行，并按（收运日期 + 入库时间）移动到排序后的位置；只移动该单行，合并块整体顺移 */
function insertRowSorted(kdocsCfg, row) {
  const led0 = readLedger(kdocsCfg);
  const sid = led0.sheetId;
  const newKey = timeSortKey(row[0], row[9]);
  const newWb = digits(row[2]);
  let targetIdx = -1;
  for (let i = 0; i < led0.entries.length; i++) {
    const e = led0.entries[i];
    /* 只把“有收运日期”的行当作记录块起点；日期空的合并续行不能作为插入点 */
    if (!parseDateKey(e.date)) continue;
    if (timeSortKey(e.date, e.time) > newKey) { targetIdx = e.excelRow - 1; break; }
  }
  const ar = appendRow(kdocsCfg, row);
  if (!ar.ok) return { ok: false, msg: ar.msg || '写入失败' };
  if (targetIdx < 0) return { ok: true, msg: '已写入表尾', moved: false, insertedAt: -1 };
  // 找到新追加的行
  const led1 = readLedger(kdocsCfg);
  let newIdx = -1;
  led1.entries.forEach(function (e) {
    if (e.wb === newWb && (e.excelRow - 1) > newIdx) newIdx = e.excelRow - 1;
  });
  if (newIdx < 0) return { ok: true, msg: '已写入（未定位新行，留在表尾）', moved: false, insertedAt: -1 };
  if (newIdx <= targetIdx) return { ok: true, msg: '已写入第' + (newIdx + 1) + '行', moved: false, insertedAt: newIdx };
  let mv = null;
  for (let t = 0; t < 3; t++) {
    mv = kdocsCall('sheet.move_rows_cols', { file_id: kdocsCfg.fileId, worksheet_id: sid, dimension_type: 'row', move_range_from: newIdx, move_range_to: newIdx, target_pos: targetIdx });
    if (mv && mv.ok && /成功|success/i.test(String(mv.msg || ''))) break;
    if (t < 2) { /* 稍后重试 */ }
  }
  const moved = !!(mv && mv.ok && /成功|success/i.test(String(mv.msg || '')));
  if (!moved) return { ok: true, msg: '已写入（自动排序移动失败，留在表尾）', moved: false, insertedAt: newIdx };
  return { ok: true, msg: '已写入并插入到第' + (targetIdx + 1) + '行', moved: true, insertedAt: targetIdx };
}

module.exports = {
  COLUMNS: COLUMNS,
  pad2: pad2, ymd: ymd, today: today, addDays: addDays, cnDate: cnDate, digits: digits, sleep: sleep,
  isDangerous: isDangerous, formatWaybill: formatWaybill, pickName: pickName, checkSummary: checkSummary, buildRow: buildRow,
  cargoGet: cargoGet, fetchPickupRecords: fetchPickupRecords, scanRange: scanRange,
  mcporterConfigPath: mcporterConfigPath, mcporterReady: mcporterReady, kdocsCall: kdocsCall, rowToRangeData: rowToRangeData, appendRow: appendRow,
  kdocsSheetInfo: kdocsSheetInfo, readLedger: readLedger, parseLedgerCells: parseLedgerCells,
  kdocsCallHttp: kdocsCallHttp, kdocsSheetInfoAsync: kdocsSheetInfoAsync, readLedgerAsync: readLedgerAsync,
  parseDateKey: parseDateKey, parseHmKey: parseHmKey, timeSortKey: timeSortKey, insertRowSorted: insertRowSorted
};
