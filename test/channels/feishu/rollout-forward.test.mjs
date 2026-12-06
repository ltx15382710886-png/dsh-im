import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createRolloutForwarder,
  normalizeRolloutForwardConfig,
} from '../../../src/channels/feishu/rollout-forward.mjs';
import { PluginConfigStore } from '../../../src/channels/feishu/plugin-config-store.mjs';
import { FeishuRuntime } from '../../../src/channels/feishu/feishu-runtime.mjs';
import { keepEventLoopAlive } from '../../helpers/loop-keeper.mjs';

keepEventLoopAlive();

const SECRET = 'test-secret';

function p2pEvent({ openId = 'ou_teacher', messageId = 'om_msg1', text = '你好' } = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      message_id: messageId,
      chat_type: 'p2p',
      chat_id: 'oc_chat',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

function captureLogger() {
  const infos = [];
  const errors = [];
  return {
    infos,
    errors,
    logger: {
      info: (...args) => infos.push(args.join(' ')),
      warn() {},
      error: (...args) => errors.push(args.join(' ')),
    },
  };
}

async function startStubServer(handler = () => ({ status: 200 })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const result = handler(requests.length) ?? { status: 200 };
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/webhooks/test`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function fixture(t, { teachers, rollout } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rollout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const teachersFile = join(dir, 'hook-teachers.json');
  const rolloutFile = join(dir, 'rollout.json');
  if (teachers !== undefined) {
    await writeFile(teachersFile, typeof teachers === 'string' ? teachers : JSON.stringify(teachers));
  }
  if (rollout !== undefined) {
    await writeFile(rolloutFile, typeof rollout === 'string' ? rollout : JSON.stringify(rollout));
  }
  return { teachersFile, rolloutFile };
}

function forwarderConfig({ teachersFile, rolloutFile, url, timeoutMs }) {
  return {
    rolloutFile,
    teachersFile,
    forwardUrl: url,
    secret: SECRET,
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

const noSleep = () => Promise.resolve();

test('命中显式 dsh：route 返回 true，不发任何 HTTP 请求', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_teacher: '王尔康' } },
    rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'dsh' }] },
  });
  const { logger, infos } = captureLogger();
  const forwarder = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: stub.url }),
    logger,
    sleepImpl: noSleep,
  });
  assert.equal(await forwarder.route(p2pEvent()), true);
  assert.equal(stub.requests.length, 0);
  assert.equal(infos.length, 0);
});

test('未命中（表里没有该行）：转发且签名、delivery-id、body 字段正确', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_teacher: '王尔康' } },
    rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'calendar', transport: 'dsh' }] },
  });
  const { logger, infos } = captureLogger();
  const forwarder = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: stub.url }),
    logger,
    sleepImpl: noSleep,
  });
  const event = p2pEvent({ text: '在吗' });
  assert.equal(await forwarder.route(event), false);
  assert.equal(stub.requests.length, 1);
  const [request] = stub.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/webhooks/test');
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.headers['x-github-delivery'], 'om_msg1');
  const expectedSignature = `sha256=${createHmac('sha256', SECRET).update(request.body).digest('hex')}`;
  assert.equal(request.headers['x-hub-signature-256'], expectedSignature);
  const body = JSON.parse(request.body);
  assert.equal(body.sender_open_id, 'ou_teacher');
  assert.equal(body.sender_name, '王尔康');
  assert.equal(body.chat_id, 'oc_chat');
  assert.equal(body.chat_type, 'p2p');
  assert.equal(body.message_id, 'om_msg1');
  assert.equal(body.text, '在吗');
  assert.deepEqual(body.feishu_event, event);
  assert.ok(infos.some((line) => line.includes('不在灰度名单')));
});

test('显式 hermes 与未映射 sender 都转发；未映射时 sender_name 为空', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_teacher: '王尔康' } },
    rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'hermes' }] },
  });
  const { logger, infos } = captureLogger();
  const forwarder = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: stub.url }),
    logger,
    sleepImpl: noSleep,
  });
  assert.equal(await forwarder.route(p2pEvent({ messageId: 'om_rolled_back' })), false);
  assert.equal(await forwarder.route(p2pEvent({ openId: 'ou_stranger', messageId: 'om_stranger' })), false);
  assert.equal(stub.requests.length, 2);
  assert.equal(JSON.parse(stub.requests[0].body).sender_name, '王尔康');
  assert.ok(infos.some((line) => line.includes('名单显式设为 hermes')));
  const stranger = JSON.parse(stub.requests[1].body);
  assert.equal(stranger.sender_open_id, 'ou_stranger');
  assert.equal(stranger.sender_name, '');
  assert.ok(infos.some((line) => line.includes('没有老师键')));
});

test('rolloutFile 缺失按空表转发；读不出或行形状非法一律转发', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const teachers = { version: 1, generated_at: '2026-12-06', teachers: { ou_teacher: '王尔康' } };
  const cases = [
    { name: '缺失', rollout: undefined, reason: '不在灰度名单' },
    { name: '坏 JSON', rollout: '{oops', reason: '灰度表读不出' },
    { name: '未知传输', rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'pigeon' }] }, reason: '灰度表读不出' },
    { name: 'entries 非数组', rollout: { version: 1, entries: {} }, reason: '灰度表读不出' },
  ];
  for (const [index, entry] of cases.entries()) {
    const files = await fixture(t, { teachers, rollout: entry.rollout });
    const { logger, infos } = captureLogger();
    const forwarder = createRolloutForwarder({
      config: forwarderConfig({ ...files, url: stub.url }),
      logger,
      sleepImpl: noSleep,
    });
    assert.equal(await forwarder.route(p2pEvent({ messageId: `om_case_${index}` })), false, entry.name);
    assert.ok(infos.some((line) => line.includes(entry.reason)), entry.name);
  }
  assert.equal(stub.requests.length, cases.length);
});

test('teachersFile 缺失或损坏：转发，不进入 DSH', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const rollout = { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'dsh' }] };
  for (const teachers of [undefined, '{broken', { version: 1 }]) {
    const files = await fixture(t, { teachers, rollout });
    const { logger } = captureLogger();
    const forwarder = createRolloutForwarder({
      config: forwarderConfig({ ...files, url: stub.url }),
      logger,
      sleepImpl: noSleep,
    });
    assert.equal(await forwarder.route(p2pEvent()), false);
  }
  assert.equal(stub.requests.length, 3);
});

test('5xx 与网络错指数退避重试 3 次后成功；最终失败打 error 带 message_id', async (t) => {
  const flaky = await startStubServer((count) => ({ status: count < 3 ? 500 : 200 }));
  t.after(() => flaky.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_teacher: '王尔康' } },
  });
  const { logger, errors } = captureLogger();
  const forwarder = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: flaky.url }),
    logger,
    sleepImpl: noSleep,
  });
  assert.equal(await forwarder.route(p2pEvent({ messageId: 'om_flaky' })), false);
  assert.equal(flaky.requests.length, 3);
  assert.equal(errors.length, 0);

  const alwaysDown = await startStubServer(() => ({ status: 500 }));
  t.after(() => alwaysDown.close());
  const failing = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: alwaysDown.url }),
    logger,
    sleepImpl: noSleep,
  });
  assert.equal(await failing.route(p2pEvent({ messageId: 'om_down' })), false);
  assert.equal(alwaysDown.requests.length, 4);
  assert.ok(errors.some((line) => line.includes('om_down')));

  const badRequest = await startStubServer(() => ({ status: 400 }));
  t.after(() => badRequest.close());
  const rejected = createRolloutForwarder({
    config: forwarderConfig({ ...files, url: badRequest.url }),
    logger,
    sleepImpl: noSleep,
  });
  assert.equal(await rejected.route(p2pEvent({ messageId: 'om_bad' })), false);
  assert.equal(badRequest.requests.length, 1, '4xx 不重试');
});

test('normalizeRolloutForwardConfig：未配置 undefined，非法 null，合法冻结', () => {
  assert.equal(normalizeRolloutForwardConfig(undefined), undefined);
  assert.equal(normalizeRolloutForwardConfig(null), undefined);
  assert.equal(normalizeRolloutForwardConfig({ rolloutFile: '/a' }), null);
  assert.equal(normalizeRolloutForwardConfig({
    rolloutFile: '/a', teachersFile: '/b', forwardUrl: 'http://127.0.0.1:1/h', secret: 's', timeoutMs: 0,
  }), null);
  const config = normalizeRolloutForwardConfig({
    rolloutFile: '/a', teachersFile: '/b', forwardUrl: 'http://127.0.0.1:1/h', secret: 's',
  });
  assert.equal(config.timeoutMs, 5_000);
  assert.ok(Object.isFrozen(config));
});

test('PluginConfigStore 携带 rolloutForward；形状非法按非法 bot 拒绝', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await new PluginConfigStore(join(dir, 'config.json')).load();
  const bot = {
    id: 'bot_a',
    appId: 'cli_a',
    secretRef: 'FEISHU_APP_SECRET_A',
    ownerOpenIds: ['ou_owner'],
    rolloutForward: {
      rolloutFile: '/data/rollout.json',
      teachersFile: '/data/hook-teachers.json',
      forwardUrl: 'http://127.0.0.1:8765/webhooks/feishu',
      secret: 's',
      timeoutMs: 3_000,
    },
  };
  await store.saveBot(bot);
  assert.deepEqual(store.getBot('bot_a').rolloutForward, bot.rolloutForward);
  await assert.rejects(
    () => store.saveBot({ ...bot, id: 'bot_b', appId: 'cli_b', secretRef: 'FEISHU_APP_SECRET_B', rolloutForward: { rolloutFile: '/a' } }),
    /Refusing to persist/,
  );
  // 未配置的 bot：rolloutForward 为 null，行为与现在完全一致。
  await store.saveBot({ id: 'bot_c', appId: 'cli_c', secretRef: 'FEISHU_APP_SECRET_C', ownerOpenIds: ['ou_owner'] });
  assert.equal(store.getBot('bot_c').rolloutForward, null);
});

// —— Runtime 接线：钩子挂在准入判定之前 ——

class FakeClient {
  static instances = [];
  static sent = [];

  constructor(options) {
    this.options = options;
    this.im = {
      v1: {
        message: {
          create: async (payload) => {
            FakeClient.sent.push(payload);
            return { code: 0, data: { message_id: `message-${FakeClient.sent.length}` } };
          },
        },
      },
    };
    FakeClient.instances.push(this);
  }
}

class FakeDispatcher {
  register(handlers) {
    this.handlers = handlers;
    return this;
  }
}

class FakeWSClient {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.state = 'idle';
    FakeWSClient.instances.push(this);
  }

  async start({ eventDispatcher } = {}) {
    this.state = 'connecting';
    this.dispatcher = eventDispatcher;
  }

  becomeReady() {
    this.state = 'connected';
    this.options.onReady();
  }

  close() {
    this.state = 'closed';
  }
}

function fakeLark() {
  FakeWSClient.instances.length = 0;
  FakeClient.instances.length = 0;
  FakeClient.sent.length = 0;
  return {
    Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
    LoggerLevel: { info: 'info' },
    Client: FakeClient,
    EventDispatcher: FakeDispatcher,
    WSClient: FakeWSClient,
    defaultHttpInstance: {
      request: async (options) => options,
      post: async (_url, _data, options) => options,
      patch: async (_url, _data, options) => options,
    },
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function startRuntime(t, options = {}) {
  const seen = new Set();
  const runtime = new FeishuRuntime({
    lark: fakeLark(),
    botId: 'bot_rollout',
    appId: 'cli_rollout',
    appSecret: 'secret',
    ownerOpenIds: ['ou_owner'],
    harness: { async ensureRunning() {}, async listWorkspaces() { return []; } },
    state: {
      hasSeen: (messageId) => seen.has(messageId),
      async markSeen(messageId) { seen.add(messageId); },
      sessionFor: () => null,
      includesArchivedSessions: () => false,
    },
    logger: { info() {}, warn() {}, error() {} },
    ...options,
  });
  t.after(() => runtime.stop());
  const starting = runtime.start();
  await new Promise((resolve) => setImmediate(resolve));
  FakeWSClient.instances[0].becomeReady();
  await starting;
  return { runtime, seen };
}

test('Runtime：未命中 sender 的私聊被转发，不进入 DSH 准入', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_owner: '王尔康' } },
    rollout: { version: 1, entries: [] },
  });
  await startRuntime(t, {
    rolloutForward: forwarderConfig({ ...files, url: stub.url }),
  });
  const handlers = FakeWSClient.instances[0].dispatcher.handlers;
  handlers['im.message.receive_v1'](p2pEvent({ openId: 'ou_stranger', messageId: 'om_forwarded' }));
  await waitFor(() => stub.requests.length === 1);
  assert.equal(JSON.parse(stub.requests[0].body).message_id, 'om_forwarded');
  // 再补一拍确认没有任何 DSH 侧动作（菜单卡片、已读标记都没有）。
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeClient.sent.length, 0);
});

test('Runtime：命中 dsh 的私聊走原有准入路径', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_owner: '王尔康' } },
    rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'dsh' }] },
  });
  await startRuntime(t, {
    rolloutForward: forwarderConfig({ ...files, url: stub.url }),
  });
  const handlers = FakeWSClient.instances[0].dispatcher.handlers;
  handlers['im.message.receive_v1'](p2pEvent({ openId: 'ou_owner', messageId: 'om_dsh', text: '/m' }));
  await waitFor(() => FakeClient.sent.length > 0);
  assert.equal(FakeClient.sent[0]?.data?.msg_type, 'interactive');
  assert.equal(stub.requests.length, 0);
});

test('Runtime：群消息不经过钩子；未配置 rolloutForward 时私聊直进准入', async (t) => {
  const stub = await startStubServer();
  t.after(() => stub.close());
  const files = await fixture(t, {
    teachers: { version: 1, generated_at: '2026-12-06', teachers: { ou_owner: '王尔康' } },
    rollout: { version: 1, entries: [{ teacher: '王尔康', flow: 'chat', transport: 'dsh' }] },
  });
  const { seen } = await startRuntime(t, {
    rolloutForward: forwarderConfig({ ...files, url: stub.url }),
  });
  const handlers = FakeWSClient.instances[0].dispatcher.handlers;
  handlers['im.message.receive_v1']({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_group',
      chat_type: 'group',
      chat_id: 'oc_group',
      message_type: 'text',
      content: JSON.stringify({ text: '群里说话' }),
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stub.requests.length, 0, '群消息不转发');
  assert.equal(seen.has('om_group'), false, '群消息未被钩子吞掉，走的原有忽略路径');

  // 未配置 = 零改动路径：构造参数里没有 rolloutForward。
  // 注意 fakeLark() 会重置 instances，第二个 runtime 的 WS client 仍在下标 0。
  await startRuntime(t, {});
  const plainHandlers = FakeWSClient.instances[0].dispatcher.handlers;
  plainHandlers['im.message.receive_v1'](p2pEvent({ openId: 'ou_owner', messageId: 'om_plain', text: '/m' }));
  await waitFor(() => FakeClient.sent.length > 0);
  assert.equal(stub.requests.length, 0);
});
