#!/usr/bin/env node
/*
 * 金山文档（WPS）授权：获取 kdocs-workbuddy 访问令牌并写入 mcporter 配置。
 * 作用：官方 get-token.js 在本机 PowerShell 执行策略禁止运行 mcporter.ps1，导致登录成功后配置没写成。
 *       本脚本用 Node 自带的 fetch 完成同一套流程（生成授权码 → 浏览器确认 → 换取 token → 写 ~/.mcporter/mcporter.json）。
 *
 * 用法：node kdocs_auth.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MCP_URL = 'https://mcp-center.wps.cn/skill_hub/mcp';
const EXCHANGE_URL = 'https://api.wps.cn/office/v5/ai/skill_hub/wps_auth/exchange';
const TIMEOUT_SECONDS = 300;

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function extractToken(resp) {
  if (resp && resp.data && resp.data.token) return String(resp.data.token);
  if (resp && resp.token) return String(resp.token);
  return '';
}

function extractCode(resp) {
  if (resp && resp.code !== undefined && resp.code !== null) return String(resp.code);
  return '';
}

function normalizeToken(token) {
  const t = String(token || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(t);
  return m ? m[1].trim() : t;
}

function version() {
  try {
    const skill = fs.readFileSync(path.join(__dirname, 'SKILL.md'), 'utf8');
    const m = /^version:\s*(.+)$/m.exec(skill);
    if (m) return m[1].trim();
  } catch (e) {}
  return 'unknown';
}

function writeConfig(token, clientId) {
  const dir = path.join(os.homedir(), '.mcporter');
  const file = path.join(dir, 'mcporter.json');
  fs.mkdirSync(dir, { recursive: true });
  let cfg = { mcpServers: {} };
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')) || { mcpServers: {} }; } catch (e) { cfg = { mcpServers: {} }; }
  }
  if (!cfg.mcpServers) cfg.mcpServers = {};
  cfg.mcpServers['kdocs-workbuddy'] = {
    baseUrl: MCP_URL,
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Skill-Version': version(),
      'X-Request-Source': 'workbuddy',
      'X-Client-Id': clientId
    }
  };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return file;
}

(async function main() {
  const code = crypto.randomUUID().toLowerCase();
  const clientId = crypto.randomBytes(8).toString('hex');
  console.log('');
  console.log('请在浏览器中打开以下链接登录（请使用 WPS 个人账号，企业账号会被拒绝）：');
  console.log('');
  console.log('  https://mcp-center.wps.cn/kdocs-auth/auth-guide?auth_code=' + encodeURIComponent(code));
  console.log('');
  console.log('等待登录...（每 1 秒查询，最长 5 分钟）');

  const start = Date.now();
  let token = '';
  for (;;) {
    if (Math.floor((Date.now() - start) / 1000) >= TIMEOUT_SECONDS) {
      console.log('\n超时未登录（300 秒）');
      process.exit(1);
    }
    try {
      const res = await fetch(EXCHANGE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(15000)
      });
      const resp = await res.json();
      const rc = extractCode(resp);
      const tok = extractToken(resp);
      if (rc === '200' && tok) { token = tok; break; }
      if (rc === '403') { console.log('\n授权被拒绝：请使用 WPS 个人账号登录（企业账号不支持）。'); process.exit(3); }
      if (rc === '409') { console.log('\n已取消授权。'); process.exit(4); }
      if (/^5\d\d$/.test(rc)) { await sleep(1000); continue; }
      if (rc === '202') { process.stdout.write('.'); }
      else if (rc && rc !== '202') { console.log('\n授权失败，错误码 ' + rc); process.exit(1); }
    } catch (e) { /* 网络抖动，继续轮询 */ }
    await sleep(1000);
  }

  console.log('\n登录成功！');
  const t = normalizeToken(token);
  const file = writeConfig(t, clientId);
  console.log('已写入授权配置：' + file + '（服务 kdocs-workbuddy）');
})().catch(function (e) {
  console.error('授权失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});
