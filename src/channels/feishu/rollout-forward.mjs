// rollout-forward.mjs — 灰度分流钩子（E11 #156 A1）。
//
// dsh-im 成为唯一飞书长连接 client 后，入站私聊消息在准入判定之前按灰度表分流：
// 显式 dsh 的老师走原有 DSH 准入，其余一切转发 Hermes 的 webhook 入口。
// 判定口径镜像 e11-hermes 的 ops/rollout.py（唯一真源）：老师键为空、表里没有该行、
// 显式 hermes、文件缺失/读不出/解析错，一律落旧路径（hermes）——迁移方向只能是
// 「新的不生效，旧的继续用」，反过来会让老师在灰度期收不到回复。
//
// 两个文件每个事件现读（本地小文件）：回退改表后不用重启即生效。
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extractText } from './message-utils.mjs';

const DEFAULT_TIMEOUT_MS = 5_000;
// 网络错/5xx 的指数退避：250ms / 500ms / 1000ms，共重试 3 次。
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 250;

// 与 rollout.py 的兜底原因同一口径（排障时这几句话就是答案）。
const REASON_NO_TEACHER = '没有老师键';
const REASON_NOT_LISTED = '不在灰度名单（默认走 hermes）';
const REASON_ROLLED_BACK = '名单显式设为 hermes';

// 与 rollout.py 的 FLOWS / TRANSPORTS 同一集合；写错是整张表读不出，不是静默落默认。
const FLOWS = new Set(['chat', 'calendar', 'settlement']);
const TRANSPORTS = new Set(['hermes', 'dsh']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 归一化 bot 配置里的可选 rolloutForward 块。
 * 返回 undefined = 未配置（行为与现在完全一致）；返回 null = 配置了但形状不对
 * （由调用方按非法配置处理，不能静默当成未配置——那会把未灰度的老师放进 DSH）。
 */
export function normalizeRolloutForwardConfig(value) {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return null;
  const rolloutFile = nonEmptyString(value.rolloutFile);
  const teachersFile = nonEmptyString(value.teachersFile);
  const forwardUrl = nonEmptyString(value.forwardUrl);
  const secret = nonEmptyString(value.secret);
  if (!rolloutFile || !teachersFile || !forwardUrl || !secret) return null;
  const timeoutMs = value.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : value.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  return Object.freeze({ rolloutFile, teachersFile, forwardUrl, secret, timeoutMs });
}

/** 镜像 RolloutPlan.of_json：任何一行形状不对，整张表视为读不出（不猜）。 */
function parseRolloutEntries(data) {
  if (!isRecord(data)) throw new Error('灰度表不是对象');
  const rawEntries = data.entries ?? [];
  if (!Array.isArray(rawEntries)) throw new Error('灰度表的 entries 不是数组');
  return rawEntries.map((raw) => {
    if (!isRecord(raw)) throw new Error('灰度表的每一行必须是对象');
    const teacher = nonEmptyString(raw.teacher) ?? '';
    const flow = nonEmptyString(raw.flow) ?? '';
    const transport = nonEmptyString(raw.transport) ?? '';
    if (!teacher) throw new Error('灰度表的老师键不能为空');
    if (!FLOWS.has(flow)) throw new Error(`未知流程：${flow}`);
    if (!TRANSPORTS.has(transport)) throw new Error(`未知传输：${transport}`);
    return { teacher, flow, transport };
  });
}

/** 镜像 hook-teachers.json 的形状：teachers 必须是「open_id → 非空老师名」。 */
function parseTeachers(data) {
  if (!isRecord(data) || !isRecord(data.teachers)) throw new Error('老师映射不是对象');
  return data.teachers;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 创建一个分流器。`route(event)` 返回 true 表示「继续走 DSH 准入」，
 * 返回 false 表示「已转发 Hermes（或转发最终失败），不得再进入 DSH」。
 * fail 方向永远是旧路径：钩子自己绝不把未命中的消息放进 DSH。
 */
export function createRolloutForwarder({ config, logger = console, sleepImpl = defaultSleep }) {
  // 工厂自己守不变量：调用方传裸对象也必须过同一份归一化（含 timeoutMs 默认值）。
  const normalized = normalizeRolloutForwardConfig(config);
  if (!normalized) throw new TypeError('createRolloutForwarder requires a valid rolloutForward config');
  config = normalized;

  async function readTeacher(senderOpenId) {
    let data;
    try {
      data = JSON.parse(await readFile(config.teachersFile, 'utf8'));
    } catch (error) {
      return { error: `老师映射读不出：${error?.message ?? error}` };
    }
    let teachers;
    try {
      teachers = parseTeachers(data);
    } catch (error) {
      return { error: `老师映射读不出：${error?.message ?? error}` };
    }
    const teacher = nonEmptyString(teachers[senderOpenId]);
    return teacher ? { teacher } : { error: REASON_NO_TEACHER };
  }

  // 缺文件 = 空表（还没灰度，不是错误）；坏文件 = 读不出（抛给调用方落 hermes）。
  async function readRolloutEntries() {
    let raw;
    try {
      raw = await readFile(config.rolloutFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new Error(`灰度表读不出：${error?.message ?? error}`);
    }
    if (!raw.trim()) return [];
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw new Error(`灰度表读不出：不是合法 JSON：${error?.message ?? error}`);
    }
    try {
      return parseRolloutEntries(data);
    } catch (error) {
      throw new Error(`灰度表读不出：${error?.message ?? error}`);
    }
  }

  async function forward(event, teacher, reason) {
    const messageId = nonEmptyString(event?.message?.message_id) ?? '';
    logger.info?.(
      `[dsh-feishu-rollout] 转发 Hermes：message_id=${messageId || '-'}`
        + ` teacher=${teacher ?? '-'} reason=${reason}`,
    );
    const body = JSON.stringify({
      sender_open_id: nonEmptyString(event?.sender?.sender_id?.open_id) ?? '',
      sender_name: teacher ?? '',
      chat_id: nonEmptyString(event?.message?.chat_id) ?? '',
      chat_type: nonEmptyString(event?.message?.chat_type) ?? '',
      message_id: messageId,
      text: extractText(event) ?? '',
      feishu_event: event,
    });
    const signature = `sha256=${createHmac('sha256', config.secret).update(body).digest('hex')}`;
    let lastError = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      if (attempt > 0) await sleepImpl(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
      try {
        const response = await fetch(config.forwardUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Hub-Signature-256': signature,
            'X-GitHub-Delivery': messageId,
          },
          body,
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        if (response.ok) return false;
        lastError = new Error(`HTTP ${response.status}`);
        // 4xx 是契约错误，重试无意义；只有网络错与 5xx 才退避重试。
        if (response.status < 500) break;
      } catch (error) {
        lastError = error;
      }
    }
    // 最终失败不静默吞、也不放进 DSH：打 error 带 message_id，供人工重放。
    logger.error?.(
      `[dsh-feishu-rollout] 转发失败（已重试 ${MAX_RETRIES} 次）：message_id=${messageId || '-'}`
        + ` error=${lastError?.message ?? lastError}`,
    );
    return false;
  }

  return Object.freeze({
    async route(event) {
      const senderOpenId = nonEmptyString(event?.sender?.sender_id?.open_id);
      const mapped = senderOpenId
        ? await readTeacher(senderOpenId)
        : { error: REASON_NO_TEACHER };
      if (mapped.error) return forward(event, null, mapped.error);
      let entries;
      try {
        entries = await readRolloutEntries();
      } catch (error) {
        return forward(event, mapped.teacher, error.message);
      }
      const entry = entries.find((item) => item.teacher === mapped.teacher && item.flow === 'chat');
      if (!entry) return forward(event, mapped.teacher, REASON_NOT_LISTED);
      if (entry.transport === 'dsh') return true;
      return forward(event, mapped.teacher, REASON_ROLLED_BACK);
    },
  });
}
