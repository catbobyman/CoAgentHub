#!/usr/bin/env node

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const pidFile = process.argv[2];
if (!pidFile) process.exit(2);
const heartbeatFile = `${pidFile}.heartbeat`;
const nonceFile = `${pidFile}.nonce`;

// 本实例的身份令牌。清理方必须核对 nonce 与心跳新鲜度，
// 不得只凭一个迟到的 PID 文件杀进程（PID 可能已被系统复用）。
const nonce = crypto.randomBytes(16).toString('hex');

// 先清掉同路径的上一实例残留：迟到的读者不得把旧文件错认成本实例。
for (const file of [pidFile, heartbeatFile, nonceFile]) {
  try {
    fs.rmSync(file);
  } catch {
    // 文件本就不存在，正常。
  }
}

const tool = spawn(
  process.execPath,
  [
    '-e',
    "const fs=require('node:fs');const file=process.argv[1];const nonce=process.argv[2];" +
      "process.on('SIGTERM',()=>{});" +
      "const beat=()=>fs.appendFileSync(file,JSON.stringify({pid:process.pid,nonce,ts:Date.now()})+'\\n');" +
      'beat();setInterval(beat,20)',
    heartbeatFile,
    nonce,
  ],
  { stdio: 'ignore' },
);
if (tool.pid === undefined) process.exit(3);
fs.writeFileSync(pidFile, String(tool.pid), 'utf8');
fs.writeFileSync(nonceFile, `${nonce}\n`, 'utf8');

// 普通 stop 的前两级都不响应，强制走最终 SIGKILL。
process.stdin.resume();
process.stdin.on('end', () => undefined);
process.on('SIGTERM', () => undefined);
setInterval(() => undefined, 1000);
