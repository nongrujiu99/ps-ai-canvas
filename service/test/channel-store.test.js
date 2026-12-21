const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createChannelStore, fromEnv, isOpenAiAlias, migrate } = require('../src/channel-store');

function fakeStore(initial = null) {
  let value = initial;
  return {
    read: async () => value,
    save: async (next) => { value = next; },
    clear: async () => { value = null; },
    peek: () => value
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'studio-channel-'));
}

const GEMINI_BLOCK = { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'sk-gemini', sizeMode: 'tier' };

// ── 协议徽章：describe().protocol 的三值 ────────────────────────────────────
// 设置页组标题旁那枚徽章（Gemini API / Vertex AI / 兼容中转）读的就是这里，
// 面板不自己猜。三种地址对应三条真实路径，混一条就是 404/401：
//   generativelanguage → /v1beta/models/{id}:generateContent（native）
//   aiplatform         → /v1/publishers/google/models/{id}（vertex）
//   其余中转站          → OpenAI 兼容 /images/edits（openai）
// 历史坑：generativelanguage 曾被算成 vertex（两者共同的地址判定顺序写反了），
// 界面写「Vertex」、实际打 Gemini API。这条测试就是钉住那个顺序。
test('protocol 先判 native 再判 vertex，徽章才不会把 Gemini 直连说成 Vertex', async () => {
  const stone = (baseUrl) => createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  async function protocolFor(baseUrl) {
    const store = stone(baseUrl);
    await store.save({ gemini: { ...GEMINI_BLOCK, baseUrl } });
    return (await store.describe()).gemini.protocol;
  }

  assert.equal(await protocolFor('https://generativelanguage.googleapis.com'), 'native');
  assert.equal(await protocolFor('https://generativelanguage.googleapis.com/v1beta'), 'native');
  assert.equal(await protocolFor('https://aiplatform.googleapis.com/v1'), 'vertex');
  assert.equal(await protocolFor('https://ai.comfly.org/v1'), 'openai');
});

// ── 路由：按操作分配渠道，不再全局选一个 ─────────────────────────────────
test('nothing has been saved: 固定路由已经定好，两个渠道都还没配', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();
  assert.equal(view.gemini.hasKey, false);
  assert.equal(view.bfl.hasKey, false);
  // 路由表必须覆盖契约里的每一条操作（2026-12-11 补 cutout / decompose：
  // 之前 describe() 手抄四条，T12 加了操作却漏了视图，面板靠「缺键默认 gemini」蒙对）。
  assert.deepEqual(view.routes, {
    editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl',
    upscale: 'gemini', cutout: 'gemini', decompose: 'gemini', extractText: 'gemini'
  });
  assert.equal((await store.resolve('editMasked')).route, 'gemini');
  assert.equal((await store.resolve('editWhole')).route, 'gemini');
  assert.equal((await store.resolve('expand')).route, 'bfl');
  // 放大固定走 Gemini：中转站与 FLUX 都没有「把图变细」的能力，
  // 让它跟随 generate 的渠道就会变成送去 FLUX 的 fill——整张重绘、还收费。
  assert.equal((await store.resolve('upscale')).route, 'gemini');
  // 溶图（2026-11-19 回退）没有自己的路由键：它就是 editMasked，
  // 跟着那条走，包括 STUDIO_ROUTE_EDIT_MASKED 的实验开关。
  assert.equal(view.routes.blend, undefined, 'blend 不应再出现在路由表里');
});

test('选区编辑和扩图各走各的渠道，互不干扰', async () => {
  const dir = tempDir();
  const gemini = fakeStore();
  const bfl = fakeStore();
  const store = createChannelStore({ dir, gemini, bfl });
  await store.save({ gemini: GEMINI_BLOCK });
  await store.save({ bfl: { apiKey: 'bfl-key' } });

  const masked = await store.resolve('editMasked');
  const expand = await store.resolve('expand');
  assert.equal(masked.kind, 'openai');
  assert.equal(masked.route, 'gemini');
  assert.equal(masked.apiKey, 'sk-gemini');
  assert.equal(masked.model, 'gemini-3.1-flash-image');

  assert.equal(expand.kind, 'bfl');
  assert.equal(expand.route, 'bfl');
  assert.equal(expand.apiKey, 'bfl-key');
  assert.equal(expand.baseUrl, 'https://api.bfl.ai');
});

test('resolveChannel 能拿到「不在这条路由上」的渠道，供大照片扩图借用 Gemini', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await store.save({ gemini: GEMINI_BLOCK });
  await store.save({ bfl: { apiKey: 'bfl-key' } });

  // 路由表仍然写「扩图走 FLUX」——这条兜底不改路由，只借用另一个渠道的配置。
  assert.equal((await store.resolve('expand')).route, 'bfl');
  const gemini = await store.resolveChannel('gemini');
  assert.equal(gemini.kind, 'openai');
  assert.equal(gemini.route, 'gemini');
  assert.equal(gemini.apiKey, 'sk-gemini');
  assert.equal(gemini.model, 'gemini-3.1-flash-image');

  const bfl = await store.resolveChannel('bfl');
  assert.equal(bfl.kind, 'bfl');
  assert.equal(bfl.apiKey, 'bfl-key');
});

// v1.23：没有「可切换的那条路由」了。旧面板还会发 generate，理解成「想换渠道」也不行——
// 它现在既不动路由，也不会被存进配置。这条测试钉住「发了也没用，而且不报错」。
test('旧面板发来的 generate 不再影响任何路由，也不会被存下来', async () => {
  const dir = tempDir();
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  await store.save({ bfl: { apiKey: 'bfl-key' } });

  await store.save({ generate: 'bfl' });
  const view = await store.describe();
  assert.equal(view.routes.generate, undefined);
  assert.equal(view.routes.editMasked, 'gemini');
  assert.equal(view.routes.expand, 'bfl');
  // 四条固定路由一条都不该被「想换渠道」的旧请求带跑
  assert.equal((await store.resolve('editMasked')).route, 'gemini');
  assert.equal((await store.resolve('expand')).route, 'bfl');
  assert.equal((await store.resolve('upscale')).route, 'gemini');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channel.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'generate'), false);
});

// ── 保存与凭据 ──────────────────────────────────────────────────────────
test('saving Gemini takes effect immediately without restarting', async () => {
  const dir = tempDir();
  const gemini = fakeStore();
  const bfl = fakeStore();
  const store = createChannelStore({ dir, gemini, bfl });

  await store.save({ gemini: GEMINI_BLOCK });
  const resolved = await store.resolve('editMasked');
  assert.equal(resolved.baseUrl, GEMINI_BLOCK.baseUrl);
  assert.equal(resolved.model, GEMINI_BLOCK.model);
  assert.equal(resolved.apiKey, 'sk-gemini');
  assert.equal(gemini.peek().apiKey, 'sk-gemini');
  assert.equal(bfl.peek(), null, '保存 Gemini 不该碰 BFL 的凭据槽');
});

test('the API key never lands in channel.json', async () => {
  const dir = tempDir();
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  await store.save({ gemini: GEMINI_BLOCK });
  const raw = fs.readFileSync(path.join(dir, 'channel.json'), 'utf8');
  assert.equal(raw.includes('sk-gemini'), false);
  assert.equal(raw.includes('https://aiplatform.googleapis.com/v1'), true);
});

test('editing the URL or model alone keeps the stored key', async () => {
  const gemini = fakeStore({ apiKey: 'sk-existing', workspaceId: 'aiplatform.googleapis.com' });
  const store = createChannelStore({ dir: tempDir(), gemini, bfl: fakeStore() });
  await store.save({ gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3-pro-image' } });
  const resolved = await store.resolve('editMasked');
  assert.equal(resolved.apiKey, 'sk-existing');
  assert.equal(resolved.model, 'gemini-3-pro-image');
});

test('editing from the panel does not reset the pixel ceiling', async () => {
  // 面板 UI 没有 maxPixels 字段。改模型时如果不沿用旧值，4K 画布会被悄悄降采样。
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await store.save({ gemini: { baseUrl: 'https://a.com/v1', model: 'a', apiKey: 'sk-1', maxPixels: 16777216 } });
  assert.equal((await store.resolve('editMasked')).maxPixels, 16777216);
  await store.save({ gemini: { baseUrl: 'https://a.com/v1', model: 'b' } });
  assert.equal((await store.resolve('editMasked')).maxPixels, 16777216);
  assert.equal((await store.resolve('editMasked')).model, 'b');
});

test('invalid channel input is rejected with a readable reason', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await assert.rejects(() => store.save({ gemini: { baseUrl: 'a.com', model: 'x', apiKey: 'k' } }), (error) => error.code === 'INVALID_CHANNEL');
  await assert.rejects(() => store.save({ gemini: { baseUrl: 'https://a.com/v1', model: '', apiKey: 'k' } }), (error) => error.code === 'INVALID_CHANNEL' && /模型/.test(error.message));
  await assert.rejects(() => store.save({ gemini: { baseUrl: 'https://a.com/v1', model: 'm' } }), (error) => error.code === 'INVALID_CHANNEL' && /API Key/.test(error.message));
});

// 百炼移除后最危险的一种情况：旧面板副本还在发 kind:'aliyun'。
// 静默当成 Gemini 会让用户以为配置生效了，其实什么也没存——必须明确拒绝。
test('百炼已经移除：旧面板发来的 aliyun 配置被明确拒绝', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await assert.rejects(
    () => store.save({ kind: 'aliyun', workspaceId: 'ws_1', apiKey: 'k' }),
    (error) => error.code === 'INVALID_CHANNEL' && /百炼/.test(error.message)
  );
  await assert.rejects(
    () => store.resolveDraft({ kind: 'aliyun', apiKey: 'k' }),
    (error) => error.code === 'INVALID_CHANNEL'
  );
});

// ── env ────────────────────────────────────────────────────────────────
test('a channel pinned by the environment file is read-only from the panel', async () => {
  const env = { STUDIO_PROVIDER: 'openai', STUDIO_LOCK_PROVIDER: '1', STUDIO_BASE_URL: 'https://pinned.example.com/v1', STUDIO_API_KEY: 'sk-env', STUDIO_MODEL: 'gemini-3.1-flash-image' };
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore(), env });
  const view = await store.describe();
  assert.equal(view.locked, true);
  assert.equal(view.gemini.baseUrl, 'https://pinned.example.com/v1');
  assert.equal(view.gemini.hasKey, true);
  assert.equal(view.lockedNote.length > 0, true);

  const resolved = await store.resolve('editMasked');
  assert.equal(resolved.source, 'env');
  assert.equal(resolved.apiKey, 'sk-env');
  // 锁定只影响 Gemini 那条；扩图仍然走 BFL，不该被一起锁死
  assert.equal((await store.resolve('expand')).route, 'bfl');

  await assert.rejects(() => store.save({ gemini: GEMINI_BLOCK }), (error) => error.code === 'CHANNEL_LOCKED');
});

// 锁定只锁 Gemini 那一块：BFL 凭据该能改，扩图才能换 Key。
// （以前这里还顺带验「切文生图路由」，那条路 v1.23 已经不存在了。）
test('锁定 Gemini 时仍可保存 FLUX 凭据，且固定路由不受影响', async () => {
  const env = { STUDIO_PROVIDER: 'openai', STUDIO_LOCK_PROVIDER: '1', STUDIO_BASE_URL: 'https://pinned.example.com/v1', STUDIO_API_KEY: 'sk-env', STUDIO_MODEL: 'gemini-3.1-flash-image' };
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore(), env });
  await store.save({ bfl: { apiKey: 'bfl-key', model: 'flux-pro-1.1' } });

  const view = await store.describe();
  assert.equal(view.locked, true, 'Gemini 仍然锁着');
  assert.equal(view.gemini.baseUrl, 'https://pinned.example.com/v1', 'env 值没被写坏');
  assert.equal(view.bfl.hasKey, true);
  assert.equal(view.routes.expand, 'bfl', '固定路由不受影响');
  assert.equal(view.routes.upscale, 'gemini');

  await assert.rejects(() => store.save({ gemini: GEMINI_BLOCK }), (error) => error.code === 'CHANNEL_LOCKED');
});

test('provider aliases from the environment file are recognised', () => {
  for (const value of ['openai', 'openai-compat', 'compat', 'thirdparty', 'third-party', ' OpenAI ']) {
    assert.equal(isOpenAiAlias(value), true, value);
  }
  for (const value of ['', 'aliyun', 'bailian', undefined]) {
    assert.equal(isOpenAiAlias(value), false, String(value));
  }
  assert.equal(fromEnv({ STUDIO_PROVIDER: 'aliyun' }), null);
  assert.equal(fromEnv({ STUDIO_PROVIDER: 'openai', STUDIO_BASE_URL: 'https://a.com/v1' }).baseUrl, 'https://a.com/v1');
});

test('STUDIO_PROVIDER alone is a default, not a lock', async () => {
  // start-openai.js 会自动补 STUDIO_PROVIDER=openai。如果它等于「锁定」，
  // 面板里的渠道设置就永远改不动了——这里把这个行为钉死。
  const env = { STUDIO_PROVIDER: 'openai', STUDIO_BASE_URL: 'https://env.example.com/v1', STUDIO_API_KEY: 'sk-env', STUDIO_MODEL: 'env-model' };
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore(), env });

  const initial = await store.describe();
  assert.equal(initial.locked, false);
  assert.equal(initial.gemini.baseUrl, 'https://env.example.com/v1');

  await store.save({ gemini: GEMINI_BLOCK });
  const after = await store.describe();
  assert.equal(after.locked, false);
  assert.equal(after.gemini.baseUrl, GEMINI_BLOCK.baseUrl);
  assert.equal((await store.resolve('editMasked')).source, 'panel');
});

test('a corrupt channel.json does not break the panel', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'channel.json'), '{not json', 'utf8');
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();
  assert.equal(view.gemini.hasKey, false);
  // 仍然可以正常保存，覆盖掉坏文件
  await store.save({ gemini: GEMINI_BLOCK });
  assert.equal((await store.describe()).gemini.model, GEMINI_BLOCK.model);
});

// ── 旧配置迁移 ──────────────────────────────────────────────────────────
// 磁盘上现存的配置是 v1（{kind, openai, bfl, aliyun}）。升级后如果读不出来，
// 用户会看到「服务没配渠道」而不知道自己的 Key 还在。
test('v1 配置会被迁移：openai 块成为 gemini，aliyun 块被丢弃', () => {
  const legacy = {
    kind: 'openai',
    openai: { baseUrl: 'https://relay.example.com/v1', model: 'gemini-3.1-flash-image', name: '我的中转站', sizeMode: 'tier', maxPixels: 16777216 },
    aliyun: { workspaceId: 'ws-legacy' },
    bfl: { model: 'flux-2-pro-preview' }
  };
  const next = migrate(legacy);
  assert.equal(next.version, 5);
  assert.equal(next.channels.length, 1);
  assert.equal(next.channels[0].baseUrl, 'https://relay.example.com/v1');
  assert.equal(next.channels[0].name, '我的中转站');
  assert.equal(next.channels[0].credTarget, 'Studio.AiImg.ThirdParty');
  assert.equal(next.bfl.model, 'flux-2-pro-preview');
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'generate'), false, 'v3 不再存文生图路由');
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'aliyun'), false, 'aliyun 块必须被丢掉');
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'kind'), false, 'kind 已经不再有意义');
});

// v1 里 kind=bfl 只说明「当年文生图用的是 BFL」。v3 不再有这个概念，
// 所以只搬 bfl 凭据块——扩图本来就走它，行为不变。
test('v1 里 kind=bfl 的用户升级后只留凭据，不再有文生图字段', () => {
  const next = migrate({ kind: 'bfl', bfl: { model: 'flux-pro-1.1' } });
  assert.equal(next.version, 5);
  assert.equal(next.bfl.model, 'flux-pro-1.1');
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'generate'), false);
});

test('v1 里 kind=aliyun 的用户升级后不会静默变成别的渠道', async () => {
  // 没有可迁移的 Gemini 配置，所以迁移后就是「未配置」，等用户去设置页填。
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ kind: 'aliyun', aliyun: { workspaceId: 'ws-legacy' } }), 'utf8');
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();
  assert.equal(view.gemini.hasKey, false);
  assert.equal(view.gemini.baseUrl, '');
  assert.equal(view.bfl.hasKey, false);
});

test('迁移结果会写回磁盘：aliyun 块不再留在配置里', async () => {
  // 只在内存里迁的话，磁盘上会一直留着 v1 结构，用户打开 channel.json 看到的是
  // 两条互相矛盾的定义，而且每次启动都要重迁一遍。
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({
    kind: 'aliyun',
    openai: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', sizeMode: 'tier' },
    aliyun: { workspaceId: 'ws-legacy' },
    bfl: { model: 'flux-pro-1.1' }
  }), 'utf8');
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  await store.describe();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'channel.json'), 'utf8'));
  assert.equal(onDisk.version, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(onDisk, 'aliyun'), false);
  // 旧 openai 块迁移为 channels[0]，一个字都不能丢——那是用户测通过的配置。
  assert.equal(onDisk.channels[0].models[0], 'gemini-3.1-flash-image');
  assert.equal(onDisk.channels[0].baseUrl, 'https://aiplatform.googleapis.com/v1');
  assert.equal(onDisk.bfl.model, 'flux-pro-1.1');
});

// ── 连通测试草稿 ────────────────────────────────────────────────────────
test('resolveDraft builds a testable draft from unsaved panel input', async () => {
  const dir = tempDir();
  const gemini = fakeStore();
  const store = createChannelStore({ dir, gemini, bfl: fakeStore() });

  const draft = await store.resolveDraft({ kind: 'openai', baseUrl: 'https://ai.example.com/v1', apiKey: 'sk-typed', model: 'gemini-3.1-flash-image', sizeMode: 'tier' });
  assert.equal(draft.kind, 'openai');
  assert.equal(draft.baseUrl, 'https://ai.example.com/v1');
  assert.equal(draft.model, 'gemini-3.1-flash-image');
  assert.equal(draft.apiKey, 'sk-typed');
  assert.equal(draft.sizeMode, 'tier');
  assert.equal(draft.protocol, 'openai');
  assert.equal(gemini.peek(), null, '测试不应该写凭据库');
  assert.equal(fs.existsSync(path.join(dir, 'channel.json')), false, '测试不应该写 channel.json');
});

test('resolveDraft reuses the saved key when the panel leaves it blank', async () => {
  const gemini = fakeStore();
  const store = createChannelStore({ dir: tempDir(), gemini, bfl: fakeStore() });
  await store.save({ gemini: GEMINI_BLOCK });

  const draft = await store.resolveDraft({ kind: 'openai', baseUrl: GEMINI_BLOCK.baseUrl, model: 'gemini-3-pro-image', apiKey: '' });
  assert.equal(draft.apiKey, 'sk-gemini');
  assert.equal(draft.model, 'gemini-3-pro-image');
});

test('resolveDraft refuses incomplete input with a message the panel can show', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await assert.rejects(store.resolveDraft({ kind: 'openai', baseUrl: 'api.example.com', model: 'm', apiKey: 'k' }), /http/);
  await assert.rejects(store.resolveDraft({ kind: 'openai', baseUrl: 'https://ai.example.com/v1', model: '', apiKey: 'k', }), /模型|API Key/);
  await assert.rejects(store.resolveDraft({ kind: 'openai', baseUrl: 'https://ai.example.com/v1', model: 'm', apiKey: '' }), /API Key/);
});

// ── 显示名称 ────────────────────────────────────────────────────────────
// 面板顶部那一行左边显示的就是这个名字。它纯属显示层——写错不影响任何请求，
// 所以不做「像不像名字」的校验，但必须做两件：去掉换行（会撑破单行胶囊）、截断。
test('the channel display name is stored, trimmed and reflected back to the panel', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });

  await store.save({ gemini: { ...GEMINI_BLOCK, name: '  我的中转站  ' } });
  assert.equal((await store.describe()).gemini.name, '我的中转站');
  assert.equal((await store.resolve('editMasked')).name, '我的中转站');

  // 留空 = 回落成默认称呼，由面板决定文案，服务端只回空串
  await store.save({ gemini: { ...GEMINI_BLOCK, apiKey: '', name: '   ' } });
  assert.equal((await store.describe()).gemini.name, '');

  // 换行/制表符会撑破一行高度的胶囊，统一压成空格
  await store.save({ gemini: { ...GEMINI_BLOCK, apiKey: '', name: 'a\nb\tc' } });
  assert.equal((await store.describe()).gemini.name, 'a b c');

  // 24 字上限：再长就截断，避免把顶部一整行挤满
  await store.save({ gemini: { ...GEMINI_BLOCK, apiKey: '', name: 'x'.repeat(40) } });
  assert.equal((await store.describe()).gemini.name.length, 24);
});

// ── 两块配置互不覆盖 ────────────────────────────────────────────────────
// 用户最怕的是「换一家就把上一家冲掉了」。两块各存各的、Key 各用各的凭据槽。
test('两个渠道各存各的，保存 BFL 不会冲掉 Gemini', async () => {
  const gemini = fakeStore();
  const bfl = fakeStore();
  const store = createChannelStore({ dir: tempDir(), gemini, bfl });

  await store.save({ gemini: { baseUrl: 'https://relay.example.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'sk-x', name: '中转站' } });
  await store.save({ bfl: { apiKey: 'bfl-key', model: 'flux-2-pro-preview', name: 'FLUX' } });

  assert.equal(gemini.peek().apiKey, 'sk-x');
  assert.equal(bfl.peek().apiKey, 'bfl-key');

  const view = await store.describe();
  assert.equal(view.gemini.baseUrl, 'https://relay.example.com/v1');
  assert.equal(view.gemini.model, 'gemini-3.1-flash-image');
  assert.equal(view.gemini.name, '中转站');
  assert.equal(view.bfl.baseUrl, 'https://api.bfl.ai');
  assert.equal(view.bfl.model, 'flux-2-pro-preview');
  assert.equal(view.bfl.hasKey, true);

  // 再改 Gemini 一次，BFL 那块仍然在
  await store.save({ gemini: { baseUrl: 'https://relay.example.com/v1', model: 'gemini-3-pro-image', name: '中转站' } });
  const back = await store.describe();
  assert.equal(back.bfl.model, 'flux-2-pro-preview');
  assert.equal(back.gemini.model, 'gemini-3-pro-image');
});

test('BFL 的地址可以留空，回落到官方域名；模型留空交给适配器默认值', async () => {
  const bfl = fakeStore();
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl });
  const view = await store.save({ bfl: { apiKey: 'bfl-key' } });
  assert.equal(view.bfl.baseUrl, 'https://api.bfl.ai');
  assert.equal(view.bfl.model, '');

  const resolved = await store.resolve('expand');
  assert.equal(resolved.kind, 'bfl');
  assert.equal(resolved.apiKey, 'bfl-key');
  assert.equal(resolved.baseUrl, 'https://api.bfl.ai');
});

test('BFL 没有 Key 时明确报错，而不是保存成功却在生成时才炸', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await assert.rejects(() => store.save({ bfl: {} }), { code: 'INVALID_CHANNEL' });
});

// ── 就绪检查 ────────────────────────────────────────────────────────────
test('readiness 按操作判断，缺什么就说缺什么', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });

  const expand = await store.readiness('expand');
  assert.equal(expand.ok, false);
  assert.equal(expand.route, 'bfl');
  assert.match(expand.reason, /FLUX/);

  const masked = await store.readiness('editMasked');
  assert.equal(masked.ok, false);
  assert.equal(masked.route, 'gemini');
  assert.match(masked.reason, /Gemini/);

  await store.save({ gemini: GEMINI_BLOCK, bfl: { apiKey: 'bfl-key' } });
  assert.equal((await store.readiness('editMasked')).ok, true);
  assert.equal((await store.readiness('expand')).ok, true);
});

test('describe 一次回两块配置和路由表，面板切 tab 才能立刻回填', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();
  assert.equal(view.version, 5);
  for (const key of ['gemini', 'bfl']) {
    assert.ok(view[key], '缺少 ' + key + ' 块');
    assert.equal(typeof view[key].hasKey, 'boolean');
  }
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'aliyun'), false, 'describe 不该再回百炼');
  assert.equal(typeof view.routes.expand, 'string');
  assert.equal(typeof view.routeLabels.gemini, 'string');
});

// wincred.ps1 的 -Target 参数有一道 ValidatePattern 白名单。新增一个凭据槽
// 如果只改 Node 侧、忘了改这个正则，脚本会以参数校验失败退出，
// 表面症状是「无法保存 API 凭据」——既不说哪个 target，也不说为什么。
// 单测全是假 store，碰不到真脚本，所以只能直接盯文件。
test('凭据脚本的白名单覆盖代码里用到的每一个凭据槽', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'wincred.ps1'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'channel-store.js'), 'utf8');
  const targets = new Set();
  for (const m of source.matchAll(/target:\s*'(Studio\.[A-Za-z0-9._]+)'/g)) targets.add(m[1]);
  for (const m of source.matchAll(/'Studio\.AiImg\.[A-Za-z0-9._]+'/g)) targets.add(m[0].replace(/'/g, ''));
  assert.ok(targets.size >= 2, '至少应该认出 ThirdParty / BFL 两个槽，实际：' + [...targets].join(','));
  assert.ok(targets.has('Studio.AiImg.ThirdParty'), 'Gemini 用的是 ThirdParty 槽');
  assert.ok(targets.has('Studio.AiImg.BFL'), 'BFL 用自己的槽');
  const pattern = /ValidatePattern\('(\^Studio[^']+\$)'\)/.exec(script);
  assert.ok(pattern, '没找到校验正则，脚本结构可能变了');
  const re = new RegExp(pattern[1]);
  for (const target of targets) {
    const sample = target.endsWith('.') ? target + 'sample-1' : target;
    assert.ok(
      re.test(sample),
      '凭据脚本不认识 ' + target + '：代码里在用它，但 ValidatePattern 不匹配 ' + sample
    );
  }
});

// ── v3：配置里不再有「文生图用哪个」（T3 / v1.23）────────────────────────
// 生成下线后，`generate` 这个字段已经没有任何消费方：路由表由 FIXED_ROUTES 决定，
// 契约层也拒掉 generate。留在配置里只会让下一个改动照着旧形状写。
test('配置形状升到 v3：不再存「文生图用哪个」，路由表也不再回 generate', async () => {
  const dir = tempDir();
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();

  assert.equal(view.version, 5);
  assert.deepEqual(Object.keys(view.routes).sort(), ['cutout', 'decompose', 'editMasked', 'editWhole', 'expand', 'extractText', 'upscale']);
  assert.equal(view.gemini.sizeMode, undefined, '尺寸模式属于文生图，不该再回给面板');

  await store.save({ gemini: { ...GEMINI_BLOCK } });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channel.json'), 'utf8'));
  assert.equal(saved.version, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'generate'), false, 'generate 必须从磁盘上消失');
});

test('v2 配置迁移到 v5：generate 被清掉，凭据迁移为默认渠道并保留 BFL', () => {
  const next = migrate({
    version: 2,
    generate: 'bfl',
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', sizeMode: 'tier' },
    bfl: { baseUrl: 'https://api.bfl.ai', model: 'flux-pro-1.1' }
  });
  assert.equal(next.version, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'generate'), false);
  assert.equal(next.channels.length, 1);
  assert.equal(next.channels[0].id, 'default');
  assert.equal(next.channels[0].credTarget, 'Studio.AiImg.ThirdParty');
  assert.deepEqual(next.channels[0].models, ['gemini-3.1-flash-image']);
  assert.equal(next.channels[0].sizeMode, undefined, 'v4+ 尺寸拼法由模型推导，不再存');
  assert.equal(next.bfl.model, 'flux-pro-1.1');
});

// 兜底改成显式报错：以前未登记的 key 会按 saved.generate 猜一个渠道，
// 猜错就是「静默送到另一家、还照常扣费」，这是这个项目最怕的失败方式。
test('未登记的操作不再按 generate 兜底，而是明确报错', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  await assert.rejects(() => store.resolve('generate'), (error) => error.code === 'INVALID_OPERATION');
  await assert.rejects(() => store.resolve('blend'), (error) => error.code === 'INVALID_OPERATION');
});

// ── v4：尺寸拼法由模型推导（T1b）──────────────────────────────────────────
// 它从来不是用户选项：旧面板在「选中模型」时把它顺手写进配置
// （channel-view 的 MODELS 每项自带 sizeMode：gemini-*-image / nano-banana → tier）。
// 控件删掉之后，继续存一份就成了没人能改、却会改变请求形状的字段——
// 用户点一次保存就可能把它悄悄换成另一个值，这是最难查的失败方式。
test('尺寸拼法不再存盘，也不再出现在对外视图里', async () => {
  const dir = tempDir();
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });
  await store.save({ gemini: { ...GEMINI_BLOCK, sizeMode: 'pixels' } });

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channel.json'), 'utf8'));
  assert.equal(saved.version, 5);
  assert.equal(saved.channels[0].sizeMode, undefined, '面板发过来的 sizeMode 也不该被存下来');

  const view = await store.describe();
  assert.equal(view.gemini.sizeMode, undefined, '对外视图不暴露（面板没有这个控件）');
});

test('档位拼法跟着模型走：Gemini 图像模型用档位，gpt-image 用像素尺寸', async () => {
  const dir = tempDir();
  const store = createChannelStore({ dir, gemini: fakeStore(), bfl: fakeStore() });

  for (const model of ['gemini-nano-banana-3', 'nano-banana-pro', 'gemini-3.1-flash-image']) {
    await store.save({ gemini: { ...GEMINI_BLOCK, model } });
    assert.equal((await store.resolve('editMasked')).sizeMode, 'tier', model + ' 应该走档位');
  }

  await store.save({ gemini: { ...GEMINI_BLOCK, model: 'gpt-image-2.6-flare' } });
  assert.equal((await store.resolve('editMasked')).sizeMode, 'pixels', 'gpt-image 只认像素 size');
});

// STUDIO_SIZE_MODE 仍然是逃生口：自建中转把 gemini 模型包成只认 size="..." 时用它。
test('STUDIO_SIZE_MODE 可以覆盖推导结果', async () => {
  const store = createChannelStore({
    dir: tempDir(),
    gemini: fakeStore(),
    bfl: fakeStore(),
    env: { STUDIO_PROVIDER: 'openai', STUDIO_BASE_URL: 'https://relay.example.com/v1', STUDIO_MODEL: 'gemini-3.1-flash-image', STUDIO_SIZE_MODE: 'pixels' }
  });
  assert.equal((await store.resolve('editMasked')).sizeMode, 'pixels');
});

// 路由表的键集合必须**等于**契约的操作清单。这条是给后来加操作的人兜底的：
// T12 加 cutout / decompose 时 describe() 漏了两条，而面板那句「缺键默认 gemini」
// 恰好蒙对（这两条本来就该走 Gemini），于是 315 条全绿也没抓出来——「碰巧对」不是覆盖。
test('路由表覆盖契约里的每一条操作，加操作忘了改视图会红', async () => {
  const { OPERATIONS } = require('../src/contract');
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });
  const view = await store.describe();
  assert.deepEqual(
    Object.keys(view.routes).sort(),
    Array.from(OPERATIONS).sort(),
    'describe().routes 与 contract.OPERATIONS 必须一一对应'
  );
});

// ── 能力表：面板的文案必须跟着模型能力走，而不是跟着「我们记得的能力」 ──────
// 放大提示条曾写死「构图、文字与 LOGO 保持不变，只补纹理」，而那只是 Nano Banana 3
// 的 upscale 能力；换成 gemini-3-pro-image 时实际走「补画布 + 提示词重绘」，
// 提示条就在说谎——用户按「文字不变」验收，拿回一张 LOGO 被重画的图。
// 所以 describe() 必须把 MODEL_CAPS 透出，面板只读不算。
test('describe().gemini.caps 按模型透出能力，面板不自己猜型号', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });

  await store.save({ gemini: { ...GEMINI_BLOCK, model: 'gemini-nano-banana-3' } });
  const nb3 = (await store.describe()).gemini.caps;
  assert.equal(nb3.upscale, true, 'NB3 才有直通超分');
  assert.equal(nb3.mask, true);
  assert.equal(nb3.transparent, true);

  await store.save({ gemini: { ...GEMINI_BLOCK, model: 'gemini-3-pro-image' } });
  const pro = (await store.describe()).gemini.caps;
  assert.equal(pro.upscale, false, '3-pro-image 没有超分，放大只能重绘');
  assert.equal(pro.thinking, false, '质量档对它无效，面板要靠这条决定发不发 thinkingLevel');
});

test('describe() 按协议收敛 caps：OpenAI 通用渠道下即使选 NB3 也不误报 thinking/upscale/transparent', async () => {
  const store = createChannelStore({ dir: tempDir(), gemini: fakeStore(), bfl: fakeStore() });

  await store.save({
    channel: {
      id: 'comfly-openai',
      name: 'Comfly OpenAI',
      baseUrl: 'https://ai.comfly.org/v1',
      protocol: 'openai',
      models: ['gemini-nano-banana-3', 'gpt-image-2.6-sunburst'],
      apiKey: 'sk-test'
    },
    activeChannelId: 'comfly-openai',
    activeModel: 'gemini-nano-banana-3'
  });
  const openaiView = await store.describe();
  const openaiCh = openaiView.channels.find((c) => c.id === 'comfly-openai');
  assert.equal(openaiView.gemini.caps.thinking, false, 'OpenAI 通用走 openai-compat.js，不支持 thinking 质量档');
  assert.equal(openaiView.gemini.caps.upscale, false, 'OpenAI 通用不支持直通超分');
  assert.equal(openaiView.gemini.caps.transparent, false, 'OpenAI 通用不支持透明底抠图/拆层');
  assert.equal(openaiCh.modelCaps['gemini-nano-banana-3'].thinking, false);
  assert.equal(openaiCh.modelCaps['gpt-image-2.6-sunburst'].thinking, false);

  await store.save({
    channel: {
      id: 'comfly-native',
      name: 'Comfly 原生',
      baseUrl: 'https://ai.comfly.org',
      protocol: 'native',
      models: ['gemini-nano-banana-3', 'gemini-3.1-flash-image'],
      apiKey: 'sk-test'
    },
    activeChannelId: 'comfly-native',
    activeModel: 'gemini-nano-banana-3'
  });
  const nativeView = await store.describe();
  const nativeCh = nativeView.channels.find((c) => c.id === 'comfly-native');
  assert.equal(nativeView.gemini.caps.thinking, true, '原生 v1beta + NB3 支持质量档');
  assert.equal(nativeView.gemini.caps.upscale, true);
  assert.equal(nativeView.gemini.caps.transparent, true);
  assert.equal(nativeCh.modelCaps['gemini-3.1-flash-image'].thinking, false, '原生 v1beta + 香蕉 2 不支持质量档');
});

// ── 防卡顿回归：切模型不反复读 Windows 凭据管理器 ──────────────────────────
// Windows 上每次读凭据管理器都要拉起一次 powershell.exe（~500ms）。
// 切模型、切渠道、打开设置页根本没改 Key，如果 describe() 每次都重读凭据，
// 用户在主面板点一下模型就会卡 1 秒以上。
test('切换模型与重复 describe 命中凭据缓存，不反复读取；修改 Key 后立刻更新', async () => {
  function countingStore(initial) {
    let value = initial ? { ...initial } : null;
    return {
      readCount: 0,
      async read() { this.readCount += 1; return value; },
      async save(next) { value = { ...next }; },
      async clear() { value = null; }
    };
  }
  const gemini = countingStore({ apiKey: 'sk-initial' });
  const bfl = countingStore({ apiKey: 'bfl-initial' });
  const store = createChannelStore({ dir: tempDir(), gemini, bfl });

  await store.save({
    channel: {
      id: 'default',
      name: 'Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      protocol: 'native',
      models: ['gemini-nano-banana-3', 'gemini-3.1-flash-image', 'gemini-3-pro-image'],
      activate: true
    }
  });

  const models = ['gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-nano-banana-3', 'gemini-3.1-flash-image', 'gemini-3-pro-image'];
  for (const m of models) {
    await store.save({ activeChannelId: 'default', activeModel: m });
    await store.describe();
  }
  assert.ok(gemini.readCount <= 1, `切 5 次模型不应反复读 Gemini 凭据（实际读了 ${gemini.readCount} 次）`);
  assert.ok(bfl.readCount <= 1, `切 5 次模型不应反复读 BFL 凭据（实际读了 ${bfl.readCount} 次）`);

  // 修改 Key 后缓存必须同步更新，不能读到旧值
  await store.save({
    channel: {
      id: 'default',
      name: 'Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      protocol: 'native',
      apiKey: 'sk-updated',
      models: ['gemini-nano-banana-3'],
      activate: true
    }
  });
  const resolved = await store.resolve('editMasked');
  assert.equal(resolved.apiKey, 'sk-updated');
});
