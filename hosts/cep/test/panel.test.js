const test = require('node:test');
const assert = require('node:assert/strict');
const { createController, planGroupRenames, planWrapLayerGroups, planSmartObjects, planArtboards, planLayerCopies, stripCopySuffix, stripGroupPrefix } = require('../js/panel');

function fake() {
  const calls = [];
  const host = { capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, context: { documentId: 1, operation } }; }, apply: async () => ({ layerId: 2 }), openSeparate: async () => ({ documentId: 3 }) };
  const service = { inspect: async () => ({ selectionKind: 'inside' }), start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; }, get: async () => ({ status: 'succeeded', resultCount: 1 }), result: async () => 'data:image/png;base64,AA==', cancel: async () => ({ status: 'cancelled' }) };
  return { calls, host, service };
}

test('masked fill defaults to one candidate and allows an empty prompt', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('edit');
  await controller.run({ prompt: '' });
  assert.equal(calls[1][1].operation, 'editMasked');
  assert.equal(calls[1][1].n, 1);
  assert.equal(controller.state().status, 'preview');
  assert.equal(calls.filter((x) => x[0] === 'start').length, 1);
});

test('manual transparent-border selection routes into expansion', async () => {
  const { calls, host, service } = fake();
  service.inspect = async () => ({ selectionKind: 'transparentBorder' });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });
  assert.equal(calls[1][1].operation, 'expand');
  assert.ok(calls[1][1].mask);
});

test('missing or ambiguous selection refuses a billable request', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  service.inspect = async () => ({ selectionKind: 'ambiguous' });
  await assert.rejects(controller.run({ mode: 'edit' }), { code: 'AMBIGUOUS_SELECTION' });
  assert.equal(calls.filter((x) => x[0] === 'start').length, 0);
});

// 溶图（2026-11-19 回退）与选区编辑走**同一条**链路：抓「选区 + 一圈上下文」、
// 提交 editMasked、按选区贴回。区别只有提示词，所以这里必须抓到 editMasked——
// 抓到别的就说明又悄悄长出了第二套几何。
test('blend reuses the masked-edit path and sends editMasked, not a private operation', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('blend');
  await controller.run({ prompt: '补接触阴影' });
  assert.deepEqual(calls[0], ['capture', 'editMasked']);
  const job = calls[1][1];
  assert.equal(job.operation, 'editMasked');
  assert.equal(job.prompt, '补接触阴影', '模板文本原样送出去');
  assert.ok(job.mask, '溶图也要 mask：服务端靠它知道改哪块');
  assert.equal(job.margin, undefined, '回退后没有影响范围这个参数了');
  assert.equal(job.strength, undefined, 'strength 属于整图重绘');
  assert.equal(job.scales, undefined, 'scales 属于扩图');
  assert.equal(controller.state().status, 'preview');
});

test('blend without a product selection refuses before spending a request', async () => {
  const { calls, host, service } = fake();
  service.inspect = async () => ({ selectionKind: 'none' });
  const controller = createController({ host, service, wait: async () => {} });
  // 提示词必须给：现在是必填（留空会被 PROMPT_REQUIRED 挡在更前面），
  // 这条用例要验的是「没选区也拦住」，两件事不能混成一条。
  await assert.rejects(controller.run({ mode: 'blend', prompt: '补接触阴影' }), { code: 'NO_SELECTION' });
  assert.equal(calls.filter((x) => x[0] === 'start').length, 0);
});

// 溶图已内置服务端保真底线（softMask=true），留空时自动匹配周围环境光与接触阴影；
// 整图重绘（whole=true）仍必须填写描述，防止误重画整张图。
test('blend allows an empty description for auto lighting blend, with softMask enabled', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('blend');
  await controller.run({ prompt: '   ' });
  const startCall = calls.find((x) => x[0] === 'start');
  assert.ok(startCall, '溶图留空应正常发起任务');
  assert.equal(startCall[1].operation, 'editMasked');
  assert.equal(startCall[1].softMask, true);
  assert.equal(startCall[1].prompt, '');
  // 选区编辑留空仍合法：它走的是「自然补全」，且不带 softMask。
  const edit = fake();
  const editController = createController({ host: edit.host, service: edit.service, wait: async () => {} });
  await editController.run({ mode: 'edit', prompt: '' });
  assert.equal(edit.calls.filter((x) => x[0] === 'start').length, 1);
  assert.equal(edit.calls.find((x) => x[0] === 'start')[1].softMask, undefined);
});

test('whole repaint requires a user description, and the retired generate mode is refused outright', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(controller.run({ mode: 'edit', whole: true, prompt: '' }), { code: 'PROMPT_REQUIRED' });
  // 文生图已下线（v1.23）：旧副本再传 generate 必须当场拒绝，不能悄悄按选区编辑跑一遍——
  // 那会拿用户的钱画一张他没要求的图。注意要走不到 capture，也就不会产生付费请求。
  await assert.rejects(controller.run({ mode: 'generate', prompt: '花瓶' }), { code: 'INVALID_MODE' });
  assert.equal(calls.length, 0);
});

test('质量档跟着 editMasked / editWhole 走，放大与扩图不带这个字段', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '', quality: 'high' });
  assert.equal(calls[1][1].quality, 'high', '精细档要原样带给服务端');

  // 模型不支持质量档时面板显式传 quality: null，控制器必须省略字段不发无效参数。
  const noQ = fake();
  const noQController = createController({ host: noQ.host, service: noQ.service, wait: async () => {} });
  await noQController.run({ mode: 'edit', prompt: '', quality: null });
  const noQJob = noQ.calls.find((call) => call[0] === 'start')[1];
  assert.equal(noQJob.quality, undefined, 'quality=null 时不向服务端发送 quality 字段');

  // 放大走 task=UPSCALE，服务端忽略思考等级；带上去只会让「面板有旋钮」变成谎话。
  const up = fake();
  const upController = createController({ host: up.host, service: up.service, wait: async () => {} });
  await upController.run({ mode: 'upscale', prompt: '', tier: '2K', quality: 'high' });
  const upJob = up.calls.find((call) => call[0] === 'start')[1];
  assert.equal(upJob.quality, undefined);

  // 扩图走 FLUX，同样没有这个概念。
  const ex = expandFake({ selectionKind: 'none' });
  const exController = createController({ host: ex.host, service: ex.service, wait: async () => {} });
  await exController.run({ mode: 'expand', prompt: '', quality: 'high', scales: { top: 1, right: 1.4, bottom: 1, left: 1 } });
  const exJob = ex.calls.find((call) => call[0] === 'start')[1];
  assert.equal(exJob.quality, undefined);
});

test('a failed job shows the reason the service sent, not a generic line', async () => {
  // 服务端现在会带 errorMessage（里面有超时秒数、接口原文）。以前面板把它丢掉，
  // 一律显示「生成任务未完成」，用户既不知道是自己填错了还是网络慢。
  const { host, service } = fake();
  service.get = async () => ({ status: 'failed', errorCode: 'PROVIDER_TIMEOUT', errorMessage: '生成超时：接口 300 秒内没有返回结果。' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(
    controller.run({ mode: 'edit', prompt: '' }),
    (error) => {
      assert.equal(error.code, 'PROVIDER_TIMEOUT');
      assert.match(error.message, /300 秒/);
      return true;
    }
  );
});

test('a failed job without a message falls back to a readable hint for its code', async () => {
  const { host, service } = fake();
  service.get = async () => ({ status: 'failed', errorCode: 'NO_EXPAND_AREA' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(controller.run({ mode: 'edit', prompt: '' }), /画布/);
});

test('a blank expansion points at the prompt box instead of pretending it worked', async () => {
  // 扩展区一片空白时，服务端会带 EXPAND_FLAT 回来。用户看到「已加入新图层」才是最糟的，
  // 所以这条提示必须告诉他下一步能改什么（画面描述 / 扩图比例）。
  const { host, service } = fake();
  service.get = async () => ({ status: 'failed', errorCode: 'EXPAND_FLAT' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(
    controller.run({ mode: 'edit', prompt: '' }),
    (error) => {
      assert.equal(error.code, 'EXPAND_FLAT');
      assert.match(error.message, /画面描述/);
      assert.match(error.message, /扩图比例/);
      return true;
    }
  );
});

test('a repainted frame is delivered with an explanation, not swallowed as a failure', async () => {
  // 「内容还是接不上」曾经是三连败：每次模型都画了东西（只是整张重画），
  // 服务端每次都在最后一次尝试后报错退出，PS 里右边始终是空棋盘格。
  // 现在「画了但不理想」照常出图，原因由 notice 带回来，面板必须把它显示出来。
  const { host, service } = fake();
  service.get = async () => ({
    status: 'succeeded',
    resultCount: 1,
    notice: '这次的延伸区是模型按「整体重新构图」画的，不是贴着原照片补的：颜色和光线已经对齐过，但结构可能还是接不太上。'
  });
  const controller = createController({ host, service, wait: async () => {} });
  const previews = await controller.run({ mode: 'edit', prompt: '' });
  assert.equal(previews.length, 1, '有内容就必须给出预览，不能空手而归');
  assert.equal(controller.state().status, 'preview');
  assert.match(controller.state().message, /重新构图/, '要说清为什么接不上');
  assert.match(controller.state().message, /注意/, '这是警告，不是普通提示');
});

test('an upstream outage falls back to a hint that tells the user to retry', async () => {
  // 中转站的原文是 "10k pool upstream unavailable"，对用户零信息量。
  // 老版本服务不带 errorMessage 时，至少要让面板自己说清楚「等一会儿重试」。
  const { host, service } = fake();
  service.get = async () => ({ status: 'failed', errorCode: 'PROVIDER_UPSTREAM' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(
    controller.run({ mode: 'edit', prompt: '' }),
    (error) => {
      assert.equal(error.code, 'PROVIDER_UPSTREAM');
      assert.match(error.message, /上游/);
      // 兜底话术不能让用户以为插件「试都没试」：服务端已经自动轮过几次池子。
      assert.match(error.message, /自动重试/);
      assert.match(error.message, /再点一次/);
      return true;
    }
  );
});

test('re-running after a preview asks for confirmation, and a failed network call leaves controls ready', async () => {
  const { calls, host, service } = fake();
  const controller = createController({ host, service, wait: async () => {}, confirmCost: () => false });
  await controller.run({ mode: 'edit', prompt: '' });
  assert.equal(controller.state().status, 'preview');
  // 「候选数量」随文生图下线后，唯一还会再花一次钱的入口就是「拿着已有结果再跑一遍」。
  await assert.rejects(controller.run({ mode: 'edit', prompt: '' }), { code: 'COST_DECLINED' });
  service.start = async () => { throw new Error('offline'); };
  const fresh = createController({ host, service, wait: async () => {} });
  await assert.rejects(fresh.run({ mode: 'edit', prompt: '' }), /offline/);
  assert.equal(fresh.state().status, 'error');
});

test('accepting a changed document opens the chosen result separately', async () => {
  const { host, service } = fake();
  host.apply = async () => { const e = new Error('changed'); e.code = 'STALE_DOCUMENT'; throw e; };
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });
  const result = await controller.accept(0);
  // 回退到「单独打开」时必须把原因带回来，界面才有办法告诉用户为什么没贴回原文档
  assert.deepEqual(result, { documentId: 3, fallbackReason: 'changed' });
});

test('a normal expand lands on its own layer and the panel says the original is untouched', async () => {
  // 扩图不再合并回原图层：结果单独成层，原图一个像素都不动。
  // 界面必须把这件事说清楚，否则用户会以为「没合并 = 出错了」。
  const { host, service } = fake();
  host.apply = async () => ({ layerId: 2, layerName: 'AI 图像工坊 扩图', separate: true, merged: false, trimmed: true, operation: 'expand', trimReason: '' });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });
  await controller.accept(0);
  const message = controller.state().message;
  assert.match(message, /AI 图像工坊 扩图/);
  assert.match(message, /原图层保持不动/);
});

test('when the strip cannot be aligned, the panel explains it in plain words instead of dumping coordinates', async () => {
  // bridge 带回来的原因是 `align want=2047,0 got=300,120 size=571x2560` 这种排查用语。
  // 用户看到的必须是「结果没能摆到正确的位置」，而不是一串坐标。
  const { host, service } = fake();
  host.apply = async () => ({ layerId: 2, layerName: 'AI 图像工坊 扩图（未对齐）', separate: true, merged: false, trimmed: true, operation: 'expand', trimReason: 'align want=2047,0 got=300,120 size=571x2560' });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });
  await controller.accept(0);
  const message = controller.state().message;
  assert.match(message, /没能摆到正确的位置/);
  assert.doesNotMatch(message, /want=/, '内部坐标不能出现在界面文案里');
});

test('when nothing could be placed at all, the panel names the reason instead of claiming a new document', async () => {
  // 旧文案在这种情况会说「结果已在新文档中打开」，但实际什么都没打开。
  const { host, service } = fake();
  host.apply = async () => ({ layerId: null, merged: false, trimmed: false, operation: 'expand', trimReason: 'full-canvas inner=0,0,2618,2560' });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });
  await controller.accept(0);
  const message = controller.state().message;
  assert.match(message, /没有贴回画布/);
  assert.doesNotMatch(message, /新文档/);
});

test('stopping a running job keeps late poll results out of the preview', async () => {
  const { host, service } = fake();
  let finishPoll;
  service.get = () => new Promise((resolve) => { finishPoll = resolve; });
  const controller = createController({ host, service, wait: async () => {} });
  const running = controller.run({ mode: 'edit', prompt: '' });
  while (!finishPoll) await new Promise((resolve) => setImmediate(resolve));
  await controller.cancel();
  finishPoll({ status: 'succeeded', resultCount: 1 });
  await running;
  assert.equal(controller.state().status, 'cancelled');
  assert.deepEqual(controller.state().previews, []);
});

function expandFake(inspection) {
  const calls = [];
  const host = {
    capture: async (operation) => {
      calls.push(['capture', operation]);
      return {
        image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
        mask: null,
        // Photoshop 给的原图层范围，扩图必须原样带给服务端
        context: { documentId: 1, operation, layerBounds: { left: 0, top: 0, right: 2000, bottom: 2560 } }
      };
    },
    apply: async () => ({ layerId: 2 }), openSeparate: async () => ({ documentId: 3 }), dispose: () => {}
  };
  const service = {
    inspect: async () => inspection,
    start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA==',
    cancel: async () => ({ status: 'cancelled' })
  };
  return { calls, host, service };
}

test('the photo bounds from Photoshop are forwarded with the job', async () => {
  // 服务端靠这个范围算「哪块是新增区」。不传的话它只能分析 alpha 反推，
  // 照片边缘有半透明就会算偏，扩图区最后贴出来是一片透明。
  const { calls, host, service } = expandFake({ selectionKind: 'none' });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1.4, bottom: 1, left: 1 } });
  const job = calls.find((x) => x[0] === 'start')[1];
  assert.deepEqual(job.canvasBounds, { left: 0, top: 0, right: 2000, bottom: 2560 });
});

test('a pixel count typed into an expansion field is rejected with a readable reason', async () => {
  // 有人会把「画布向右扩了 1398 像素」直接填进倍率框，界面看着像是填对了。
  // 这种值必须当场说清楚，而不是发出去再报一句看不懂的比例错误。
  const { calls, host, service } = expandFake({ selectionKind: 'none' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(
    controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1398, bottom: 1, left: 1 } }),
    (error) => error.code === 'INVALID_SCALE' && /倍率/.test(error.message)
  );
  assert.equal(calls.filter((x) => x[0] === 'start').length, 0);
});

test('a derived scale overrides a bogus manual number instead of failing', async () => {
  // 画布透明边能推出比例时，用户填的数字本来就不会被使用，这时不该报错。
  const { calls, host, service } = expandFake({ selectionKind: 'none', expandScales: { top: 1, right: 1.432, bottom: 1, left: 1 } });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1398, bottom: 1, left: 1 } });
  const job = calls.find((x) => x[0] === 'start')[1];
  assert.equal(job.canvasBounds.right, 2000);
  assert.equal(controller.state().status, 'preview');
});

test('derived expansion submits the inspected photo bounds, not the active transparent strip', async () => {
  // 真实事故：界面倍率已经显示「下 1.111」，但 job.canvasBounds 仍来自活动图层
  // {0,2559,2048,2844}。模型因此生成上方 2560px，最后却把另一块贴到底部，出现竖条。
  const { calls, host, service } = expandFake({
    selectionKind: 'none',
    expandScales: { top: 1, right: 1, bottom: 1.111, left: 1 },
    expandBounds: { left: 0, top: 0, right: 2048, bottom: 2560 }
  });
  host.capture = async (operation) => ({
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null,
    context: { documentId: 1, operation, layerBounds: { left: 0, top: 2559, right: 2048, bottom: 2844 } }
  });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1, bottom: 1.111, left: 1 } });
  const job = calls.find((x) => x[0] === 'start')[1];
  assert.deepEqual(job.canvasBounds, { left: 0, top: 0, right: 2048, bottom: 2560 });
});

// ── 「图出来了但下载失败」不该再花一次钱 ────────────────────────────────
// 11 月 12 日那次：生成成功、上传成功、模型也返回了，结果图在图床上，下载时连续
// 5 次 ECONNRESET，任务标成 RESULT_DOWNLOAD 失败。面板的「重试」走的是完整重跑——
// 重新上传、重新等模型、重新计费，就为了拿一张已经存在的图。这笔钱不该用户出。
test('下载失败后点「重试」只重新下载，不重新生成', async () => {
  const { calls, host, service } = fake();
  let recovered = 0;
  let phase = 'fail';
  service.get = async () => (phase === 'fail'
    ? { status: 'failed', errorCode: 'RESULT_DOWNLOAD', errorMessage: '无法下载结果图像（ECONNRESET），已重试 8 次。' }
    : { status: 'succeeded', resultCount: 1 });
  service.recover = async () => { recovered += 1; phase = 'ok'; return { status: 'succeeded' }; };
  const controller = createController({ host, service, wait: async () => {} });

  await assert.rejects(controller.run({ mode: 'edit', prompt: '' }), (error) => error.code === 'RESULT_DOWNLOAD');
  await controller.run({ mode: 'edit', prompt: '' });

  assert.equal(recovered, 1, '重试要走「只重下」那条路');
  assert.equal(calls.filter((x) => x[0] === 'start').length, 1, '不能重新提交生成请求');
  assert.equal(controller.state().status, 'preview');
});

test('结果链接过期时退回完整重跑，而不是把用户卡在错误上', async () => {
  const { calls, host, service } = fake();
  let phase = 'fail';
  service.get = async () => (phase === 'fail'
    ? { status: 'failed', errorCode: 'RESULT_DOWNLOAD', errorMessage: '无法下载结果图像（ECONNRESET）。' }
    : { status: 'succeeded', resultCount: 1 });
  // 服务端重启过、或者超过十分钟链接失效了：这条路走不通，只能重跑。
  service.recover = async () => { const error = new Error('这次没有可以复用的结果，需要重新生成。'); error.code = 'NOT_RECOVERABLE'; throw error; };
  const controller = createController({ host, service, wait: async () => {} });

  await assert.rejects(controller.run({ mode: 'edit', prompt: '' }), (error) => error.code === 'RESULT_DOWNLOAD');
  phase = 'ok';
  await controller.run({ mode: 'edit', prompt: '' });

  assert.equal(calls.filter((x) => x[0] === 'start').length, 2, '链接失效时要重新生成');
  assert.equal(controller.state().status, 'preview', '别把「路走不通」当成「又失败了」');
});

// ── 原图对照 ──────────────────────────────────────────────────────────
// 面板点开结果后要能做「原图 ↔ 生成后」滑块的对比，所以原图必须和结果一起进 state。
// 但取原图失败不能把整次生成判成失败——纯生成本来就没有底稿。
test('结果回来时把原图一起拿上，供滑块对比', async () => {
  const { host, service } = fake();
  service.get = async () => ({ status: 'succeeded', resultCount: 2, hasOrigin: true });
  let asked = 0;
  service.origin = async (id) => { asked++; assert.equal(id, 'job-1'); return 'data:image/png;base64,ORIGIN'; };
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });

  const state = controller.state();
  assert.equal(state.status, 'preview');
  assert.equal(state.previews.length, 2, '原图不能混进候选列表');
  assert.equal(state.origin, 'data:image/png;base64,ORIGIN');
  assert.equal(asked, 1, '原图只取一次');
});

test('没有原图的任务（纯生成）不去要图，也不会因此失败', async () => {
  const { host, service } = fake();
  service.get = async () => ({ status: 'succeeded', resultCount: 1, hasOrigin: false });
  let asked = 0;
  service.origin = async () => { asked++; return 'data:image/png;base64,ORIGIN'; };
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });

  assert.equal(asked, 0);
  assert.equal(controller.state().origin, null);
  assert.equal(controller.state().status, 'preview');
});

test('原图取失败只是没有对比图，结果照常可用', async () => {
  const { host, service } = fake();
  service.get = async () => ({ status: 'succeeded', resultCount: 1, hasOrigin: true });
  service.origin = async () => { throw new Error('连接中断'); };
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit', prompt: '' });

  const state = controller.state();
  assert.equal(state.status, 'preview', '一张对比图不该把整次生成判成失败');
  assert.equal(state.previews.length, 1);
  assert.equal(state.origin, null);
});

test('多批生成结果存入会话历史，navHistory 可以在批次间回溯', async () => {
  const { host, service } = fake();
  let count = 0;
  service.result = async (jobId, idx) => `data:image/png;base64,P${++count}`;
  const controller = createController({ host, service, wait: async () => {} });

  await controller.run({ mode: 'edit', prompt: '第一批' });
  assert.equal(controller.state().historyCount, 1);
  assert.equal(controller.state().historyIndex, 0);
  assert.equal(controller.state().previews[0], 'data:image/png;base64,P1');

  await controller.run({ mode: 'edit', prompt: '第二批' });
  assert.equal(controller.state().historyCount, 2);
  assert.equal(controller.state().historyIndex, 1);
  assert.equal(controller.state().previews[0], 'data:image/png;base64,P2');

  // 回溯到上一批
  controller.navHistory(-1);
  assert.equal(controller.state().historyIndex, 0);
  assert.equal(controller.state().previews[0], 'data:image/png;base64,P1');

  // 切回最新一批
  controller.navHistory(1);
  assert.equal(controller.state().historyIndex, 1);
  assert.equal(controller.state().previews[0], 'data:image/png;base64,P2');
});

test('应用结果后会话历史清空，避免再应用到已释放的旧批次', async () => {
  // 结果已经落进 PS，historyList 里那些 capture 指向的是已被 dispose 的对象；
  // 继续留在历史里，navHistory 切回去点「应用」就会拿一个失效 capture 去贴回。
  const { host, service } = fake();
  let count = 0;
  service.result = async () => `data:image/png;base64,P${++count}`;
  const controller = createController({ host, service, wait: async () => {} });

  await controller.run({ mode: 'edit', prompt: '第一批' });
  await controller.run({ mode: 'edit', prompt: '第二批' });
  assert.equal(controller.state().historyCount, 2, '应用前有两批');

  await controller.accept(0);
  assert.equal(controller.state().status, 'applied');
  assert.equal(controller.state().historyCount, 0, '应用后历史必须清空');
  assert.equal(controller.state().historyIndex, -1);
  // 历史清空后 navHistory 应是无操作，不能把旧 previews 又翻回来。
  controller.navHistory(-1);
  assert.equal(controller.state().historyIndex, -1);
  assert.equal(controller.state().status, 'applied');
});

// 放大是唯一一个「结果不贴回」的模式：抓整画布、不 inspect、提交后立刻释放 capture，
// 于是 accept() 走现成的 !capture → openSeparate。这里把这条链一次钉住，
// 任何一步退回「贴回原文档」都会红。
test('upscale captures the whole canvas, skips inspect and opens a new document', async () => {
  const calls = [];
  const host = {
    capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1, operation } }; },
    apply: async () => { calls.push(['apply']); return { layerId: 2 }; },
    openSeparate: async () => { calls.push(['openSeparate']); return { documentId: 3 }; },
    dispose: () => calls.push(['dispose'])
  };
  const service = {
    inspect: async () => { calls.push(['inspect']); return {}; },
    start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA=='
  };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('upscale');
  await controller.run({ mode: 'upscale', prompt: '', tier: '4K' });

  assert.deepEqual(calls[0], ['capture', 'upscale']);
  assert.equal(calls.filter((c) => c[0] === 'inspect').length, 0, '放大不需要 inspect');
  const job = calls.find((c) => c[0] === 'start')[1];
  assert.equal(job.operation, 'upscale');
  assert.equal(job.tier, '4K');
  assert.equal(job.mask, undefined, '放大不能带遮罩');
  assert.equal(job.scales, undefined, '放大不能带倍率');
  assert.equal(controller.state().capture, null, '提交后必须清 capture，accept 才会走新建画布');
  assert.ok(calls.some((c) => c[0] === 'dispose'));

  await controller.accept(0);
  assert.ok(calls.some((c) => c[0] === 'openSeparate'), '必须新建文档');
  assert.equal(calls.filter((c) => c[0] === 'apply').length, 0, '绝不能走贴回');
});

// ── 抠图 / 分层（v1.24，Wave 2）──────────────────────────────
// 这两个都是「整张画面」的操作：不需要选区，抓到空 mask 时必须留在自己的分支里。
// 落到下面那句 `if (!capture.mask)` 就会按扩图提交，而扩图是 FLUX（按四边像素算钱），
// 用户点的是抠图、付的是扩图。放大当初踩过同一个坑，这里逐条钉住。
test('抠图抓整画布、不做 inspect，没有遮罩也不许落成扩图', async () => {
  const calls = [];
  const host = {
    capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } }; },
    apply: async () => ({ layerId: 5 }),
    dispose: () => calls.push(['dispose'])
  };
  const service = {
    inspect: async () => { calls.push(['inspect']); return {}; },
    start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA=='
  };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('cutout');
  await controller.run({ mode: 'cutout', prompt: '', quality: 'high' });

  assert.deepEqual(calls[0], ['capture', 'cutout']);
  assert.equal(calls.filter((c) => c[0] === 'inspect').length, 0, '抠图不 inspect：它不看选区也不看透明边');
  const job = calls.find((c) => c[0] === 'start')[1];
  assert.equal(job.operation, 'cutout');
  assert.equal(job.mask, undefined, '抠图不接受遮罩');
  assert.equal(job.scales, undefined, '抠图不接受倍率');
  assert.equal(job.tier, undefined, '抠图没有输出档位');
  assert.equal(job.quality, 'high', '抠图支持质量档透传给 NB3 thinkingLevel');
  assert.ok(controller.state().capture, '抠图结果要贴回原文档，capture 必须留着');
});

test('分层的层数落在 3~6，越界或没给都按 4 提交', async () => {
  const calls = [];
  const host = { capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } }; }, apply: async () => ({}) };
  const service = { inspect: async () => ({}), start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; }, get: async () => ({ status: 'succeeded', resultCount: 1 }), result: async () => 'data:image/png;base64,AA==' };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('decompose');

  await controller.run({ mode: 'decompose', prompt: '', layers: '5' });
  assert.deepEqual(calls[0], ['capture', 'decompose']);
  assert.equal(calls.find((c) => c[0] === 'start')[1].layers, 5, '面板给的是字符串，服务端只认整数');

  calls.length = 0;
  await controller.run({ mode: 'decompose', prompt: '', layers: 9 });
  assert.equal(calls.find((c) => c[0] === 'start')[1].layers, 4, '超出上限不能原样送出去');

  calls.length = 0;
  await controller.run({ mode: 'decompose', prompt: '' });
  assert.equal(calls.find((c) => c[0] === 'start')[1].layers, 4, '没给层数就是默认 4 层');
});

// 拆层是「一组」结果：应用必须一次铺完、只留一条历史记录，
// 否则用户要按 N 次撤销，中途失败还会留半个图层栈。
test('分层应用时一次铺成 N 层，不走单层贴回', async () => {
  const calls = [];
  const previews = ['data:image/png;base64,BG', 'data:image/png;base64,MID', 'data:image/png;base64,FG'];
  const host = {
    capture: async () => ({ image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } }),
    apply: async () => { calls.push(['apply']); return {}; },
    openSeparate: async () => { calls.push(['openSeparate']); return {}; },
    applyLayers: async (list, capture) => { calls.push(['applyLayers', list.length, !!capture]); return { layers: [{}, {}, {}] }; },
    dispose: () => calls.push(['dispose'])
  };
  let n = 0;
  const service = { inspect: async () => ({}), start: async () => ({ jobId: 'job-1' }), get: async () => ({ status: 'succeeded', resultCount: 3 }), result: async () => previews[n++ % 3] };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('decompose');
  await controller.run({ mode: 'decompose', prompt: '', layers: 3 });
  assert.equal(controller.state().previews.length, 3, 'N 张结果都要取回来');

  await controller.accept(0);
  assert.deepEqual(calls.find((c) => c[0] === 'applyLayers'), ['applyLayers', 3, true], '一次把 3 层一起交给宿主');
  assert.equal(calls.filter((c) => c[0] === 'apply').length, 0, '绝不能只贴第一层');
  assert.equal(calls.filter((c) => c[0] === 'openSeparate').length, 0);
  assert.equal(controller.state().status, 'applied');
  assert.match(controller.state().message, /3 个图层/);
  assert.match(controller.state().message, /一次撤销/);
  assert.equal(controller.state().historyCount, 0, '应用后历史清空（capture 已被 dispose）');
});

// 安装目录是源码副本，面板更新了而 host 侧没更新时（没有 applyLayers）必须明确拒绝：
// 悄悄贴第一层比报错更糟——用户已经按 N 张付过钱。
test('宿主不会铺多层时明确拒绝，不悄悄只贴第一层', async () => {
  const calls = [];
  const host = {
    capture: async () => ({ image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } }),
    apply: async () => { calls.push(['apply']); return {}; }
  };
  const service = { inspect: async () => ({}), start: async () => ({ jobId: 'job-1' }), get: async () => ({ status: 'succeeded', resultCount: 4 }), result: async () => 'data:image/png;base64,AA==' };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('decompose');
  await controller.run({ mode: 'decompose', prompt: '', layers: 4 });
  await assert.rejects(controller.accept(0), { code: 'HOST_TOO_OLD' });
  assert.equal(calls.filter((c) => c[0] === 'apply').length, 0);
});

// 连点两次生成：按钮在 ensureService() 的等待窗口里还没置灰，第二次点击会再走一遍
// 抓图 + 提交——那是一次没有提示、也没有二次确认的重复计费。
// 状态守卫必须挡在 capture 之前，所以这里断言 capture 只发生一次。
test('连点两次生成只抓一次图、只提交一次，第二次直接 BUSY', async () => {
  const { calls, host, service } = fake();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const realCapture = host.capture;
  host.capture = async (operation) => { await gate; return realCapture(operation); };
  const controller = createController({ host, service, wait: async () => {} });

  const first = controller.run({ mode: 'edit', prompt: '补接触阴影' });
  await assert.rejects(controller.run({ mode: 'edit', prompt: '补接触阴影' }), { code: 'BUSY' });
  release();
  await first;

  assert.equal(calls.filter((x) => x[0] === 'capture').length, 1, '第二次点击不能重新抓图');
  assert.equal(calls.filter((x) => x[0] === 'start').length, 1, '更不能提交第二次请求（= 第二次计费）');
});

// 放大两条路（v1.24.3）：面板要把「方式」发出去；超分那条必须把描述清掉。
// 留着描述发出去，服务端要么 400（UPSCALE 不吃文本），要么替我们丢掉——
// 两种都不该发生：一个是花钱买报错，一个是「收了不生效」。
test('放大超分不发描述，重绘才带强度与追加句', async () => {
  const runOnce = async (input) => {
    const jobs = [];
    const host = {
      capture: async () => ({ image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } }),
      dispose: () => {}
    };
    const service = {
      start: async (job) => { jobs.push(job); return { jobId: 'job-1' }; },
      get: async () => ({ status: 'succeeded', resultCount: 1 }),
      result: async () => 'data:image/png;base64,AA=='
    };
    const controller = createController({ host, service, wait: async () => {} });
    controller.setMode('upscale');
    await controller.run(input);
    return jobs[0];
  };

  const direct = await runOnce({ mode: 'upscale', prompt: '表单里残留的一句', tier: '4K', upscaleMode: 'direct' });
  assert.equal(direct.upscaleMode, 'direct');
  assert.equal(direct.prompt, '', '超分不吃文本，别把残留描述发出去');
  assert.equal(direct.upscaleStrength, undefined);

  const redraw = await runOnce({ mode: 'upscale', prompt: '清掉压缩块', tier: '4K', upscaleMode: 'redraw', upscaleStrength: 'light' });
  assert.equal(redraw.upscaleMode, 'redraw');
  assert.equal(redraw.upscaleStrength, 'light');
  assert.equal(redraw.prompt, '清掉压缩块', '重绘的描述是追加句，必须带上');
});

test('产品精修支持无选区自动整图精修，勾选保护选区时透传 protectMask 并跳过选区裁切贴回', async () => {
  const jobs = [];
  let lastCapture = null;
  const hostNoSel = {
    capture: async () => {
      lastCapture = { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } };
      return lastCapture;
    },
    apply: async () => ({ separate: true, operation: 'editWhole', layerName: '产品精修' }),
    dispose: () => {}
  };
  const service = {
    inspect: async () => ({ selectionKind: 'inside' }),
    start: async (job) => { jobs.push(job); return { jobId: 'job-r1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA=='
  };
  const c1 = createController({ host: hostNoSel, service, wait: async () => {} });
  await c1.run({ mode: 'edit', retouch: true, retouchStrength: 'studio', whiteBg: true, prompt: '' });
  assert.equal(jobs[0].operation, 'editWhole');
  assert.equal(jobs[0].retouchStrength, 'studio');
  assert.equal(jobs[0].whiteBg, true);
  assert.equal(jobs[0].protectMask, undefined);
  await c1.accept(0);
  assert.match(c1.state().message, /产品精修/);

  const maskObj = { kind: 'encoded', dataUrl: 'data:image/png;base64,BB==' };
  const hostWithSel = {
    capture: async () => {
      lastCapture = { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: maskObj, context: { documentId: 1 } };
      return lastCapture;
    },
    dispose: () => {}
  };
  const c2 = createController({ host: hostWithSel, service, wait: async () => {} });
  await c2.run({ mode: 'edit', retouch: true, retouchStrength: 'clean', protectSelection: true, prompt: '' });
  assert.equal(jobs[1].operation, 'editWhole');
  assert.equal(jobs[1].retouchStrength, 'clean');
  assert.deepEqual(jobs[1].protectMask, maskObj);
  assert.equal(lastCapture.skipMaskApply, true, '保护选区整图精修应整层贴入，不按选区裁切');

  // 真实 CEP/UXP 宿主在 editMasked 无选区时会直接抛 NO_SELECTION：精修必须自动改走 editWhole 抓图
  const captureOps = [];
  const hostStrict = {
    capture: async (op) => {
      captureOps.push(op);
      if (op === 'editMasked') {
        const err = new Error('请先框选需要编辑的区域。');
        err.code = 'NO_SELECTION';
        throw err;
      }
      return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } };
    },
    dispose: () => {}
  };
  const c3 = createController({ host: hostStrict, service, wait: async () => {} });
  await c3.run({ mode: 'edit', retouch: true, retouchStrength: 'texture', prompt: '' });
  assert.deepEqual(captureOps, ['editMasked', 'editWhole']);
  assert.equal(jobs[2].operation, 'editWhole');

  // 人像精修：无选区自动整图精修，勾选保护选区时透传 portraitStrength 与 protectMask
  const c4 = createController({ host: hostWithSel, service, wait: async () => {} });
  await c4.run({ mode: 'edit', portrait: true, portraitStrength: 'studio', protectSelection: true, prompt: '' });
  assert.equal(jobs[3].operation, 'editWhole');
  assert.equal(jobs[3].portraitStrength, 'studio');
  assert.equal(jobs[3].retouchStrength, undefined);
  assert.deepEqual(jobs[3].protectMask, maskObj);
});

test('presetTool 7 个新入口：必填校验、protectMask 透传与参数转发', async () => {
  const jobs = [];
  const maskObj = { kind: 'encoded', dataUrl: 'data:image/png;base64,CC==' };
  const host = {
    capture: async (op) => ({
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      mask: op === 'editMasked' ? maskObj : null,
      context: { documentId: 1 }
    }),
    dispose: () => {}
  };
  const service = {
    inspect: async () => ({ selectionKind: 'inside' }),
    start: async (job) => { jobs.push(job); return { jobId: `job-pt-${jobs.length}` }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA=='
  };
  const c = createController({ host, service, wait: async () => {} });

  // remove 默认自动走 editWhole/editMasked，允许留空 prompt
  await c.run({ mode: 'edit', presetTool: 'remove', removeScope: 'text', prompt: '' });
  assert.equal(jobs[0].presetTool, 'remove');
  assert.equal(jobs[0].removeScope, 'text');
  assert.equal(jobs[0].operation, 'editMasked');

  // scene 必须填写 prompt
  await assert.rejects(
    c.run({ mode: 'edit', presetTool: 'scene', sceneBlend: 'natural', prompt: '   ' }),
    { code: 'PROMPT_REQUIRED' }
  );
  await c.run({ mode: 'edit', presetTool: 'scene', sceneBlend: 'studio', protectSelection: true, prompt: '法式复古大理石桌面' });
  assert.equal(jobs[1].presetTool, 'scene');
  assert.equal(jobs[1].operation, 'editWhole');
  assert.equal(jobs[1].sceneBlend, 'studio');
  assert.deepEqual(jobs[1].protectMask, maskObj);

  // grade 预设风格非 custom 时允许留空 prompt
  await c.run({ mode: 'edit', presetTool: 'grade', gradeStyle: 'film', prompt: '' });
  assert.equal(jobs[2].presetTool, 'grade');
  assert.equal(jobs[2].gradeStyle, 'film');

  // grade 选 custom 时必须填 prompt
  await assert.rejects(
    c.run({ mode: 'edit', presetTool: 'grade', gradeStyle: 'custom', prompt: '' }),
    { code: 'PROMPT_REQUIRED' }
  );

  // translate 默认译为英文时允许留空 prompt
  await c.run({ mode: 'edit', presetTool: 'translate', translateLang: 'en', translateLayout: 'preserve', prompt: '' });
  assert.equal(jobs[3].presetTool, 'translate');
  assert.equal(jobs[3].translateLang, 'en');
  assert.equal(jobs[3].translateLayout, 'preserve');

  // variation 同类生成允许留空 prompt，透传变动幅度、固定维度、留字设置与可选 protectMask
  await c.run({ mode: 'edit', presetTool: 'variation', variationStrength: 'subtle', variationKeep: ['layout', 'subject', 'style'], variationText: 'strip', protectSelection: true, prompt: '' });
  assert.equal(jobs[4].presetTool, 'variation');
  assert.equal(jobs[4].operation, 'editWhole');
  assert.equal(jobs[4].variationStrength, 'subtle');
  assert.deepEqual(jobs[4].variationKeep, ['layout', 'subject', 'style']);
  assert.equal(jobs[4].variationText, 'strip');
  assert.deepEqual(jobs[4].protectMask, maskObj);
  await c.run({ mode: 'edit', presetTool: 'variation', variationStrength: 'creative', variationKeep: [], variationText: 'keep', prompt: '' });
  assert.deepEqual(jobs[5].variationKeep, [], '全不选时 variationKeep 空数组不得被默认值覆盖');
});

test('统一输入条：captureSource 透传至 host.capture，referenceImage 与 referenceRole 透传至 job', async () => {
  const captureCalls = [];
  const jobs = [];
  const refImg = { kind: 'encoded', dataUrl: 'data:image/png;base64,REF==' };
  const host = {
    capture: async (op, opts) => {
      captureCalls.push({ op, opts });
      return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1 } };
    },
    dispose: () => {}
  };
  const service = {
    inspect: async () => ({}),
    start: async (job) => { jobs.push(job); return { jobId: 'job-ref-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => 'data:image/png;base64,AA=='
  };
  const c = createController({ host, service, wait: async () => {} });
  await c.run({
    mode: 'edit',
    presetTool: 'scene',
    captureSource: 'active',
    referenceImage: refImg,
    referenceRole: 'scene',
    prompt: ''
  });
  assert.equal(captureCalls[0].opts.captureSource, 'active');
  assert.deepEqual(jobs[0].referenceImage, refImg);
  assert.equal(jobs[0].referenceRole, 'scene');
});

test('extractText 提字分层透传可选选区与 layerDepth，并将 textLayers 交给 host.applyTextLayers 建组', async () => {
  const jobs = [];
  const applied = [];
  const textLayers = [
    { text: '主标题', left: 10, top: 20, right: 200, bottom: 70, fontSize: 42, color: '#FFFFFF', fontStyle: 'sans', fontWeight: 'bold', align: 'center', angle: 0 }
  ];
  const host = {
    capture: async (op) => ({
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      mask: null,
      context: { documentId: 1, operation: op }
    }),
    applyTextLayers: async (previews, layers, capture) => {
      applied.push({ previews, layers, capture });
      return { documentId: 1, imageCount: previews.length, textCount: layers.length, operation: 'extractText' };
    },
    dispose: () => {}
  };
  const service = {
    inspect: async () => ({}),
    start: async (job) => { jobs.push(job); return { jobId: 'job-txt-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 2, hasOrigin: true, textLayers }),
    result: async (_id, i) => 'data:image/png;base64,IMG' + i,
    origin: async () => 'data:image/png;base64,ORIG'
  };
  const c = createController({ host, service, wait: async () => {} });
  await c.run({ mode: 'extractText', layerDepth: 'bg_subject_text', quality: 'high', prompt: '' });
  assert.equal(jobs[0].operation, 'extractText');
  assert.equal(jobs[0].layerDepth, 'bg_subject_text');
  assert.equal(jobs[0].quality, 'high');
  assert.equal(c.state().status, 'preview');
  assert.equal(c.state().textLayers.length, 1);

  await c.accept(0);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].previews.length, 2);
  assert.deepEqual(applied[0].layers, textLayers);
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /1 个可编辑文字图层/);

  const oldHost = { capture: host.capture, dispose: () => {} };
  const cOld = createController({ host: oldHost, service, wait: async () => {} });
  await cOld.run({ mode: 'extractText', layerDepth: 'bg_text', prompt: '' });
  await assert.rejects(cOld.accept(0), { code: 'HOST_TOO_OLD' });
});

test('planGroupRenames 支持排序方向、格式、动态补零、嵌套独立编号、幂等去重与锁定组跳过', () => {
  const tree = [
    { id: 1, name: '首屏海报', locked: false, children: [{ id: 11, name: '标题', locked: false, children: [] }, { id: 12, name: '背景', locked: false, children: [] }] },
    { id: 2, name: '01_卖点对比', locked: false, children: [] },
    { id: 3, name: '2026新品', locked: false, children: [] },
    { id: 4, name: '水印层', locked: true, children: [] },
    { id: 5, name: '[09] 售后保障', locked: false, children: [] }
  ];
  const topPlan = planGroupRenames(tree, { scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true });
  assert.equal(topPlan.total, 5);
  assert.equal(topPlan.renamed, 4);
  assert.equal(topPlan.skippedLocked, 1);
  assert.deepEqual(topPlan.items.map((x) => x.newName), ['01_首屏海报', '02_卖点对比', '03_2026新品', '水印层', '04_售后保障']);

  const nestedPlan = planGroupRenames(tree, { scope: 'nested', direction: 'bottom_up', format: 'bracket', digits: '2', startIndex: 1, stripExisting: true });
  assert.equal(nestedPlan.total, 7);
  const childItems = nestedPlan.items.filter((x) => x.depth === 1);
  assert.deepEqual(childItems.map((x) => x.newName), ['[01] 背景', '[02] 标题']);
});

test('groupRename 模式纯本地调用 host.renameLayerGroups，不触发 service 与 capture', async () => {
  const calls = [];
  const host = {
    capture: async () => { calls.push('capture'); return {}; },
    renameLayerGroups: async (opts) => {
      calls.push(['rename', opts]);
      return {
        total: 2,
        renamed: 2,
        skippedLocked: 0,
        unchanged: 0,
        dryRun: opts.dryRun,
        items: [
          { id: 1, oldName: '首屏', newName: '01_首屏', depth: 0, changed: true, skipped: false },
          { id: 2, oldName: '卖点', newName: '02_卖点', depth: 0, changed: true, skipped: false }
        ]
      };
    }
  };
  const service = {
    start: async () => { calls.push('service.start'); return {}; },
    inspect: async () => { calls.push('service.inspect'); return {}; }
  };
  const c = createController({ host, service, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({ mode: 'groupRename', groupScope: 'top', groupDir: 'top_down', groupFormat: 'underscore', groupDigits: 'auto', groupStart: 1, groupStrip: true, dryRun: true });
  assert.equal(c.state().status, 'idle');
  assert.equal(c.state().groupRenameDryRun, true);
  assert.equal(c.state().groupRenameItems.length, 2);

  await c.run({ mode: 'groupRename', groupScope: 'top', groupDir: 'top_down', groupFormat: 'underscore', groupDigits: 'auto', groupStart: 1, groupStrip: true });
  assert.equal(c.state().status, 'applied');
  assert.equal(c.state().groupRenameDryRun, false);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
  assert.equal(calls.filter((x) => x === 'capture' || String(x).startsWith('service.')).length, 0);
});

test('planWrapLayerGroups 与 groupAction=wrap 支持按图层名称分别打组、去拷贝、跳组/背景/锁定及撤销提示', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 2, name: '已有组', isGroup: true, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 3, name: '组内角标', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '锁定图层', isGroup: false, isArtboard: false, isBackground: false, locked: true, depth: 0 },
    { id: 5, name: '画板 1', isGroup: true, isArtboard: true, isBackground: false, locked: false, depth: 0 },
    { id: 6, name: '背景', isGroup: false, isArtboard: false, isBackground: true, locked: true, depth: 0 }
  ];

  // 默认跳过已有组、保留原图层名称（含「拷贝」）
  const skipPlan = planWrapLayerGroups(nodes, { wrapGroup: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 6);
  assert.equal(skipPlan.wrapped, 1);
  assert.equal(skipPlan.skippedGroup, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 3);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[1].reason, 'group');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'locked');
  assert.equal(skipPlan.items[4].reason, 'artboard');
  assert.equal(skipPlan.items[5].reason, 'background');

  // 开启「仍套一组」与「去尾部拷贝」
  const wrapAll = planWrapLayerGroups(nodes, { wrapGroup: 'wrap', stripCopy: true });
  assert.equal(wrapAll.wrapped, 2);
  assert.equal(wrapAll.items[0].newName, '主图产品');
  assert.equal(wrapAll.items[1].newName, '已有组');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'wrap' }],
        total: 1,
        wrapped: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedGroup: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'wrap');
  assert.equal(received[0].stripCopy, true);
  assert.equal(received[0].collapse, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计分别建组 1 个/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已为 1 个图层分别打组并按图层名命名/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});

test('planSmartObjects 与 groupAction=smart 支持批量转智能对象、跳过已有/空组/背景/画板/锁定及去拷贝后缀', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 2, name: '包装组', isGroup: true, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 3, name: '组内层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '空分组', isGroup: true, isEmptyGroup: true, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 5, name: '已是智能', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: true, locked: false, depth: 0 },
    { id: 6, name: '画板 1', isGroup: true, isEmptyGroup: false, isArtboard: true, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 7, name: '锁定层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: true, depth: 0 },
    { id: 8, name: '背景', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: true, isSmartObject: false, locked: true, depth: 0 }
  ];

  const skipPlan = planSmartObjects(nodes, { existingSmart: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 8);
  assert.equal(skipPlan.converted, 2);
  assert.equal(skipPlan.skippedSmart, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 4);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'empty');
  assert.equal(skipPlan.items[4].reason, 'smart');
  assert.equal(skipPlan.items[5].reason, 'artboard');

  const wrapExisting = planSmartObjects(nodes, { existingSmart: 'wrap', stripCopy: true });
  assert.equal(wrapExisting.converted, 3);
  assert.equal(wrapExisting.items[0].newName, '主图产品');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'smart' }],
        total: 1,
        converted: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedSmart: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'top_groups',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'smart');
  assert.equal(received[0].scope, 'top_groups');
  assert.equal(received[0].stripCopy, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计转为智能对象 1 项/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'selected',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已将 1 项转为智能对象/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});

test('stripCopySuffix 与 format=none 支持一键清除尾部「拷贝 / copy」后缀且不误伤正文数字', () => {
  assert.equal(stripCopySuffix('提字分层 拷贝 24'), '提字分层');
  assert.equal(stripCopySuffix('提字分层 拷贝 2 拷贝 3'), '提字分层');
  assert.equal(stripCopySuffix('图层 2 拷贝 3'), '图层 2');
  assert.equal(stripCopySuffix('Layer 1 copy 12'), 'Layer 1');
  assert.equal(stripCopySuffix('Layer copy'), 'Layer');
  assert.equal(stripCopySuffix('拷贝'), '拷贝', '纯「拷贝」二字无前导空格时不清空');
  assert.equal(stripGroupPrefix('36_001_AI 图像工坊 提字分层'), 'AI 图像工坊 提字分层', '应连续移除叠加大/旧数字前缀');
  assert.equal(stripGroupPrefix('[01] [02] 主视觉'), '主视觉');
  assert.equal(stripGroupPrefix('2026新品'), '2026新品', '无分隔符的正文数字不误删');

  const tree = [
    { id: 1, name: '提字分层 拷贝 24', locked: false, children: [{ id: 11, name: '图层 2 拷贝 3', locked: false, children: [] }] },
    { id: 2, name: '01_主视觉 拷贝', locked: false, children: [] }
  ];
  const cleanOnly = planGroupRenames(tree, { scope: 'all_layers', format: 'none', stripExisting: false, stripCopy: true });
  assert.deepEqual(cleanOnly.items.map((x) => x.newName), ['提字分层', '图层 2', '01_主视觉']);

  const cleanBoth = planGroupRenames(tree, { scope: 'all_layers', format: 'none', stripExisting: true, stripCopy: true });
  assert.deepEqual(cleanBoth.items.map((x) => x.newName), ['提字分层', '图层 2', '主视觉']);

  const addPrefixAfterClean = planGroupRenames(tree, { scope: 'top', format: 'underscore', digits: '2', startIndex: 1, stripExisting: true, stripCopy: true });
  assert.deepEqual(addPrefixAfterClean.items.map((x) => x.newName), ['01_提字分层', '02_主视觉']);
});

test('groupRename 批量重命名支持「统一改名（后置/前置/无序号）」与「查找替换/删除」并拦截空输入', async () => {
  const tree = [
    { id: 1, name: 'AI 图像工坊 提字分层 拷贝 2', locked: false, children: [] },
    { id: 2, name: 'AI 图像工坊 提字分层', locked: false, children: [] }
  ];

  const customAfter = planGroupRenames(tree, {
    action: 'rename', renameKind: 'custom', customName: '主图', seqPosition: 'after',
    format: 'underscore', digits: '2', startIndex: 1, direction: 'top_down'
  });
  assert.deepEqual(customAfter.items.map((x) => x.newName), ['主图_01', '主图_02']);

  const customBefore = planGroupRenames(tree, {
    action: 'rename', renameKind: 'custom', customName: '主图', seqPosition: 'before',
    format: 'bracket', digits: '2', startIndex: 5, direction: 'bottom_up'
  });
  assert.deepEqual(customBefore.items.map((x) => x.newName), ['[05] 主图', '[06] 主图']);

  const customNoSeq = planGroupRenames(tree, {
    action: 'rename', renameKind: 'custom', customName: '统一标题', seqPosition: 'none'
  });
  assert.deepEqual(customNoSeq.items.map((x) => x.newName), ['统一标题', '统一标题']);

  const replaced = planGroupRenames(tree, {
    action: 'rename', renameKind: 'replace', findText: '提字分层', replaceText: '详情页'
  });
  assert.deepEqual(replaced.items.map((x) => x.newName), ['AI 图像工坊 详情页 拷贝 2', 'AI 图像工坊 详情页']);

  const deleted = planGroupRenames(tree, {
    action: 'rename', renameKind: 'replace', findText: ' 提字分层', replaceText: ''
  });
  assert.deepEqual(deleted.items.map((x) => x.newName), ['AI 图像工坊 拷贝 2', 'AI 图像工坊']);

  const keepNonEmpty = planGroupRenames([{ id: 3, name: '详情页', locked: false, children: [] }], {
    action: 'rename', renameKind: 'replace', findText: '详情页', replaceText: ''
  });
  assert.equal(keepNonEmpty.items[0].newName, '详情页', '替换后为空串时应保留原名');

  const received = [];
  const host = { renameLayerGroups: async (opts) => { received.push(opts); return { items: [], total: 2, renamed: 2, skippedLocked: 0, unchanged: 0 }; } };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await assert.rejects(() => c.run({ mode: 'groupRename', groupAction: 'rename', groupRenameKind: 'custom', groupNewName: '   ' }), /EMPTY_NEW_NAME|名称/);
  await assert.rejects(() => c.run({ mode: 'groupRename', groupAction: 'rename', groupRenameKind: 'replace', groupFind: '' }), /EMPTY_FIND_TEXT|查找/);
  await c.run({ mode: 'groupRename', groupAction: 'rename', groupRenameKind: 'custom', groupNewName: '主图', groupSeqPos: 'after', groupFormat: 'dash', groupDigits: '2', groupStart: 1 });
  assert.equal(received.length, 1);
  assert.equal(received[0].action, 'rename');
  assert.equal(received[0].customName, '主图');
  assert.match(c.state().message, /已重命名 2 项/);
});

test('planArtboards 支持按底图尺寸、继承文档/首画板（含居中裁切/等比缩入/左上裁切）、网格/单行/单列/自定义排列与常规整理', () => {
  const docInfo = {
    width: 800,
    height: 800,
    firstArtboard: null,
    items: [
      { id: 1, name: '主图_01', kind: 'group', selected: true, locked: false, bounds: { left: 80, top: 90, right: 880, bottom: 890 }, baseBounds: { left: 80, top: 90, right: 880, bottom: 890 } },
      { id: 2, name: '主图_02_含溢出', kind: 'group', selected: true, locked: false, bounds: { left: 960, top: 110, right: 1960, bottom: 1010 }, baseBounds: { left: 960, top: 110, right: 1760, bottom: 910 } },
      { id: 3, name: '细节_03', kind: 'group', selected: true, locked: false, bounds: { left: 120, top: 1020, right: 720, bottom: 1520 }, baseBounds: { left: 120, top: 1020, right: 720, bottom: 1520 } },
      { id: 4, name: '锁定组', kind: 'group', selected: true, locked: true, bounds: { left: 900, top: 1020, right: 1400, bottom: 1520 }, baseBounds: { left: 900, top: 1020, right: 1400, bottom: 1520 } }
    ]
  };

  // 1. 按组内底图 + 自动网格 2 列（默认 100px 间距），忽略组 2 外溢尺寸，跳过锁定组
  const baseGrid = planArtboards(docInfo, { action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'grid', cols: 2 });
  assert.equal(baseGrid.total, 4);
  assert.equal(baseGrid.applied, 3);
  assert.equal(baseGrid.skippedLocked, 1);
  assert.equal(baseGrid.items[1].width, 800, '应读取组 2 的底图宽 800 而非溢出宽 1000');
  assert.equal(baseGrid.items[1].height, 800);
  assert.deepEqual(baseGrid.items[0].targetRect, { left: 80, top: 90, right: 880, bottom: 890 });
  assert.deepEqual(baseGrid.items[1].targetRect, { left: 980, top: 90, right: 1780, bottom: 890 }, '默认水平间距 100px');
  assert.deepEqual(baseGrid.items[2].targetRect, { left: 80, top: 990, right: 680, bottom: 1490 }, '第二行默认垂直间距 100px');

  // 2. 继承文档/首画板 + 超框等比缩入 + 前缀命名
  const docWithAb = {
    width: 1000,
    height: 1000,
    firstArtboard: { id: 99, name: 'Banner', bounds: { left: 0, top: 0, right: 800, bottom: 500 } },
    items: [docInfo.items[1]]
  };
  const inheritShrink = planArtboards(docWithAb, {
    action: 'convert', scope: 'selected', naming: 'prefix', sizeMode: 'inherit', overflowMode: 'fit_shrink', layout: 'keep'
  });
  assert.equal(inheritShrink.items[0].newName, '01_主图_02_含溢出');
  assert.equal(inheritShrink.items[0].width, 800, '继承首画板宽 800');
  assert.equal(inheritShrink.items[0].height, 500, '继承首画板高 500');
  assert.ok(Math.abs(inheritShrink.items[0].scale - (500 / 900)) < 0.001, '1000×900 内容缩入 800×500 画板');

  // 3. 画板排列（纵向单列 + 右对齐）
  const abDoc = {
    width: 2000,
    height: 2000,
    items: [
      { id: 10, name: 'B画板', kind: 'artboard', selected: true, locked: false, bounds: { left: 100, top: 100, right: 700, bottom: 500 }, baseBounds: { left: 100, top: 100, right: 700, bottom: 500 } },
      { id: 11, name: 'A画板', kind: 'artboard', selected: true, locked: false, bounds: { left: 900, top: 200, right: 1700, bottom: 600 }, baseBounds: { left: 900, top: 200, right: 1700, bottom: 600 } }
    ]
  };
  const colRight = planArtboards(abDoc, { action: 'arrange', scope: 'selected', sortBy: 'by_name', layout: 'col', gapY: 100, align: 'bottom' });
  assert.equal(colRight.items[0].oldName, 'A画板');
  assert.deepEqual(colRight.items[0].targetRect, { left: 100, top: 100, right: 900, bottom: 500 });
  assert.deepEqual(colRight.items[1].targetRect, { left: 300, top: 600, right: 900, bottom: 1000 }, '窄画板右对齐 x=300');

  // 4. 常规整理（贴合底图 & 转回分组）
  const fitClean = planArtboards({
    width: 2000,
    height: 2000,
    items: [
      { id: 20, name: '画板1', kind: 'artboard', selected: true, locked: false, bounds: { left: 0, top: 0, right: 1000, bottom: 1000 }, baseBounds: { left: 100, top: 100, right: 900, bottom: 900 } }
    ]
  }, { action: 'cleanup', cleanOp: 'fit', scope: 'selected' });
  assert.deepEqual(fitClean.items[0].targetRect, { left: 100, top: 100, right: 900, bottom: 900 });
  assert.deepEqual(fitClean.items[0].contentOffset, { dx: 0, dy: 0 });
});

test('artboard 模式纯本地调用 host.batchArtboards，不触发 service 与 capture', async () => {
  const calls = [];
  const host = {
    capture: async () => { calls.push('capture'); return {}; },
    batchArtboards: async (opts) => {
      calls.push(['artboard', opts]);
      return {
        total: 2,
        applied: 2,
        skippedLocked: 0,
        skippedEmpty: 0,
        dryRun: opts.dryRun,
        items: [
          { id: 1, oldName: '主图_01', newName: '主图_01', width: 800, height: 800, scale: 1, targetRect: { left: 0, top: 0, right: 800, bottom: 800 }, changed: true, skipped: false, op: 'convert' },
          { id: 2, oldName: '主图_02', newName: '主图_02', width: 800, height: 800, scale: 1, targetRect: { left: 900, top: 0, right: 1700, bottom: 800 }, changed: true, skipped: false, op: 'convert' }
        ]
      };
    }
  };
  const service = {
    start: async () => { calls.push('service.start'); return {}; },
    inspect: async () => { calls.push('service.inspect'); return {}; }
  };
  const c = createController({ host, service, wait: async () => {} });
  c.setMode('artboard');
  await c.run({ mode: 'artboard', artboardAction: 'convert', artboardScope: 'selected', artboardGapX: 100, artboardGapY: 100, dryRun: true });
  assert.equal(c.state().status, 'idle');
  assert.equal(c.state().artboardDryRun, true);
  assert.equal(c.state().artboardItems.length, 2);

  await c.run({ mode: 'artboard', artboardAction: 'convert', artboardScope: 'selected' });
  assert.equal(c.state().status, 'applied');
  assert.equal(c.state().artboardDryRun, false);
  assert.match(c.state().message, /已将 2 个分组转为画板/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
  assert.equal(calls.filter((x) => x === 'capture' || String(x).startsWith('service.')).length, 0);
});

test('planWrapLayerGroups 与 groupAction=wrap 支持按图层名称分别打组、去拷贝、跳组/背景/锁定及撤销提示', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 2, name: '已有组', isGroup: true, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 3, name: '组内角标', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '锁定图层', isGroup: false, isArtboard: false, isBackground: false, locked: true, depth: 0 },
    { id: 5, name: '画板 1', isGroup: true, isArtboard: true, isBackground: false, locked: false, depth: 0 },
    { id: 6, name: '背景', isGroup: false, isArtboard: false, isBackground: true, locked: true, depth: 0 }
  ];

  // 默认跳过已有组、保留原图层名称（含「拷贝」）
  const skipPlan = planWrapLayerGroups(nodes, { wrapGroup: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 6);
  assert.equal(skipPlan.wrapped, 1);
  assert.equal(skipPlan.skippedGroup, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 3);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[1].reason, 'group');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'locked');
  assert.equal(skipPlan.items[4].reason, 'artboard');
  assert.equal(skipPlan.items[5].reason, 'background');

  // 开启「仍套一组」与「去尾部拷贝」
  const wrapAll = planWrapLayerGroups(nodes, { wrapGroup: 'wrap', stripCopy: true });
  assert.equal(wrapAll.wrapped, 2);
  assert.equal(wrapAll.items[0].newName, '主图产品');
  assert.equal(wrapAll.items[1].newName, '已有组');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'wrap' }],
        total: 1,
        wrapped: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedGroup: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'wrap');
  assert.equal(received[0].stripCopy, true);
  assert.equal(received[0].collapse, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计分别建组 1 个/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已为 1 个图层分别打组并按图层名命名/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});

test('planSmartObjects 与 groupAction=smart 支持批量转智能对象、跳过已有/空组/背景/画板/锁定及去拷贝后缀', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 2, name: '包装组', isGroup: true, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 3, name: '组内层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '空分组', isGroup: true, isEmptyGroup: true, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 5, name: '已是智能', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: true, locked: false, depth: 0 },
    { id: 6, name: '画板 1', isGroup: true, isEmptyGroup: false, isArtboard: true, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 7, name: '锁定层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: true, depth: 0 },
    { id: 8, name: '背景', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: true, isSmartObject: false, locked: true, depth: 0 }
  ];

  const skipPlan = planSmartObjects(nodes, { existingSmart: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 8);
  assert.equal(skipPlan.converted, 2);
  assert.equal(skipPlan.skippedSmart, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 4);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'empty');
  assert.equal(skipPlan.items[4].reason, 'smart');
  assert.equal(skipPlan.items[5].reason, 'artboard');

  const wrapExisting = planSmartObjects(nodes, { existingSmart: 'wrap', stripCopy: true });
  assert.equal(wrapExisting.converted, 3);
  assert.equal(wrapExisting.items[0].newName, '主图产品');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'smart' }],
        total: 1,
        converted: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedSmart: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'top_groups',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'smart');
  assert.equal(received[0].scope, 'top_groups');
  assert.equal(received[0].stripCopy, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计转为智能对象 1 项/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'selected',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已将 1 项转为智能对象/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});

test('planLayerCopies 支持画板相对坐标、不选目标默认全部画板/分组、同名优先匹配、智能对象开关与背景保护', () => {
  const docInfo = {
    sources: [
      {
        id: 101, name: '角标组', kind: 'group',
        parentContainerId: 10, parentArtboardId: 10,
        parentArtboardBounds: { left: 0, top: 0, right: 800, bottom: 800 },
        parentContainerBounds: { left: 0, top: 0, right: 800, bottom: 800 },
        bounds: { left: 20, top: 20, right: 120, bottom: 120 },
        descendantIds: [102]
      },
      {
        id: 103, name: '活动Logo', kind: 'smartObject',
        parentContainerId: 10, parentArtboardId: 10,
        parentArtboardBounds: { left: 0, top: 0, right: 800, bottom: 800 },
        parentContainerBounds: { left: 0, top: 0, right: 800, bottom: 800 },
        bounds: { left: 30, top: 30, right: 130, bottom: 130 },
        descendantIds: []
      }
    ],
    targets: [
      {
        id: 10, name: '画板 1', kind: 'artboard', topLevel: true, selected: false, locked: false,
        artboardRect: { left: 0, top: 0, right: 800, bottom: 800 },
        children: [
          { id: 11, name: '标题', kind: 'text', depth: 0, indexPath: [0], flatIndex: 0, isBackground: false },
          { id: 12, name: '底图', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, isBackground: false }
        ]
      },
      {
        id: 20, name: '画板 2', kind: 'artboard', topLevel: true, selected: false, locked: false,
        artboardRect: { left: 900, top: 100, right: 1700, bottom: 900 },
        children: [
          { id: 21, name: '标题', kind: 'text', depth: 0, indexPath: [0], flatIndex: 0, isBackground: false },
          { id: 22, name: '底图', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, isBackground: false }
        ]
      },
      {
        id: 30, name: '画板 3（已锁）', kind: 'artboard', topLevel: true, selected: false, locked: true,
        artboardRect: { left: 1800, top: 100, right: 2600, bottom: 900 },
        children: [
          { id: 31, name: '底图', kind: 'smartObject', depth: 0, indexPath: [0], flatIndex: 0, isBackground: false }
        ]
      }
    ]
  };

  // 1. 不选目标时默认全部画板，自动跳过源所在容器（画板 1）和锁定画板（画板 3），并按画板相对坐标偏移 (+900, +100)
  const autoPlan = planLayerCopies(docInfo, {
    scope: 'auto',
    place: 'above',
    refLayer: { id: 12, name: '底图', depth: 0, indexPath: [1], flatIndex: 1, containerId: 10 },
    matchMode: 'name_then_index',
    coordMode: 'artboard_rel',
    independentSO: false,
    stripCopy: true,
    skipSourceHome: true
  });
  assert.equal(autoPlan.totalTargets, 3);
  assert.equal(autoPlan.appliedTargets, 1);
  assert.equal(autoPlan.copiedCount, 2);
  assert.equal(autoPlan.skippedCount, 2);
  assert.equal(autoPlan.items[0].reason, 'source_home');
  assert.equal(autoPlan.items[2].reason, 'locked');
  assert.equal(autoPlan.items[1].placement, 'before');
  assert.equal(autoPlan.items[1].anchorId, 22);
  assert.equal(autoPlan.items[1].copies[0].dx, 900);
  assert.equal(autoPlan.items[1].copies[0].dy, 100);
  assert.equal(autoPlan.items[1].copies[0].independentNestedSO, false);
  assert.equal(autoPlan.items[1].copies[1].independentSO, false, '默认共享智能对象（改一处全变）');
  assert.equal(autoPlan.items[1].copies[1].targetName, '活动Logo');

  // 2. 开启独立智能对象 + 显式选中画板 1 & 2
  const explicitDoc = {
    sources: docInfo.sources,
    targets: [
      Object.assign({}, docInfo.targets[0], { selected: true }),
      Object.assign({}, docInfo.targets[1], { selected: true })
    ]
  };
  const indepPlan = planLayerCopies(explicitDoc, {
    scope: 'auto',
    place: 'below',
    refLayer: { id: 11, name: '标题', depth: 0, indexPath: [0], flatIndex: 0, containerId: 10 },
    independentSO: true,
    stripCopy: false
  });
  assert.equal(indepPlan.appliedTargets, 2, '显式选中画板 1 时不跳过源所在容器');
  assert.equal(indepPlan.items[1].placement, 'after');
  assert.equal(indepPlan.items[1].copies[0].independentNestedSO, true);
  assert.equal(indepPlan.items[1].copies[1].independentSO, true);
  assert.equal(indepPlan.items[1].copies[1].targetName, '', '关闭去拷贝时保留 PS 默认拷贝名');

  // 3. 无画板时自动兜底全部顶层分组 + 禁止放到背景层下方
  const groupDoc = {
    sources: [{ id: 201, name: '贴纸', kind: 'smartObject', parentContainerId: null, parentArtboardId: null, parentArtboardBounds: null, bounds: { left: 0, top: 0, right: 50, bottom: 50 }, descendantIds: [] }],
    targets: [
      { id: 301, name: '分组 A', kind: 'group', topLevel: true, selected: false, locked: false, children: [{ id: 311, name: '背景', kind: 'layer', depth: 0, indexPath: [0], flatIndex: 0, isBackground: true }] },
      { id: 302, name: '分组 B', kind: 'group', topLevel: true, selected: false, locked: false, children: [] }
    ]
  };
  const bgBlocked = planLayerCopies(groupDoc, {
    scope: 'auto', place: 'below', refLayer: { name: '背景', depth: 0, flatIndex: 0 }, matchMode: 'name'
  });
  assert.equal(bgBlocked.items[0].skipped, true);
  assert.equal(bgBlocked.items[0].reason, 'below_background');
  assert.equal(bgBlocked.items[1].skipped, true);
  assert.equal(bgBlocked.items[1].reason, 'no_ref');

  const topIntoEmpty = planLayerCopies(groupDoc, { scope: 'auto', place: 'top' });
  assert.equal(topIntoEmpty.appliedTargets, 2);
  assert.equal(topIntoEmpty.items[0].placement, 'before');
  assert.equal(topIntoEmpty.items[1].placement, 'inside');

  // 4. 实机回归（坑 #39）：首画板参考层带「拷贝 20」后缀且只有 2 层，其余画板有 3 层且参考层为「拷贝 23 / 拷贝 19」
  const realPsdLike = {
    sources: [{ id: 901, name: '图层 1', kind: 'smartObject', parentContainerId: 50, parentArtboardId: 50, parentArtboardBounds: { left: 0, top: 0, right: 800, bottom: 800 }, descendantIds: [] }],
    targets: [
      {
        id: 50, name: 'F3橙支架', kind: 'artboard', topLevel: true, selected: false, locked: false,
        artboardRect: { left: 0, top: 0, right: 800, bottom: 800 },
        children: [
          { id: 51, name: 'FG_橙支架', kind: 'smartObject', depth: 0, indexPath: [0], flatIndex: 0, reverseIndex: 1, isBackground: false },
          { id: 52, name: '组 21 拷贝 20', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, reverseIndex: 0, isBackground: false }
        ]
      },
      {
        id: 51, name: 'F3明黄', kind: 'artboard', topLevel: true, selected: false, locked: false,
        artboardRect: { left: 900, top: 0, right: 1700, bottom: 800 },
        children: [
          { id: 511, name: 'FG_黄 拷贝 2', kind: 'smartObject', depth: 0, indexPath: [0], flatIndex: 0, reverseIndex: 2, isBackground: false },
          { id: 512, name: 'F3明黄', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, reverseIndex: 1, isBackground: false },
          { id: 513, name: '组 21 拷贝 23', kind: 'smartObject', depth: 0, indexPath: [2], flatIndex: 2, reverseIndex: 0, isBackground: false }
        ]
      },
      {
        id: 52, name: 'F3紫', kind: 'artboard', topLevel: true, selected: false, locked: false,
        artboardRect: { left: 1800, top: 0, right: 2600, bottom: 800 },
        children: [
          { id: 521, name: 'FG_紫 拷贝 2', kind: 'smartObject', depth: 0, indexPath: [0], flatIndex: 0, reverseIndex: 2, isBackground: false },
          { id: 522, name: 'F3紫', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, reverseIndex: 1, isBackground: false },
          { id: 523, name: '组 21 拷贝 19', kind: 'smartObject', depth: 0, indexPath: [2], flatIndex: 2, reverseIndex: 0, isBackground: false }
        ]
      }
    ]
  };
  const copySuffixMatched = planLayerCopies(realPsdLike, {
    scope: 'artboards',
    place: 'above',
    refLayer: { id: 52, name: '组 21 拷贝 20', depth: 0, indexPath: [1], flatIndex: 1, reverseIndex: 0, containerId: 50 },
    matchMode: 'name_then_index'
  });
  assert.equal(copySuffixMatched.items[1].anchorId, 513, 'F3明黄 应去拷贝后缀匹配「组 21 拷贝 23」而非退回 flatIndex=1 误插在 F3明黄 上方（坑 #39）');
  assert.equal(copySuffixMatched.items[2].anchorId, 523, 'F3紫 应去拷贝后缀匹配「组 21 拷贝 19」');

  const reverseMatched = planLayerCopies(realPsdLike, {
    scope: 'artboards',
    place: 'above',
    refLayer: { id: 52, name: '完全不同名字', depth: 0, indexPath: [1], flatIndex: 1, reverseIndex: 0, containerId: 50 },
    matchMode: 'reverse_index'
  });
  assert.equal(reverseMatched.items[1].anchorId, 513, 'reverse_index 应按倒数第 1 层稳定落到各画板最底层');
  assert.equal(reverseMatched.items[2].anchorId, 523);

  // 5. v1.27.4 严谨匹配：缺层默认跳过、显式兜底策略、严格同名、关键词+类型、从上/下数第 N 层
  const heterogenousDoc = {
    sources: [{ id: 901, name: '图层 1', kind: 'smartObject', parentContainerId: 50, parentArtboardId: 50, parentArtboardBounds: { left: 0, top: 0, right: 800, bottom: 800 }, descendantIds: [] }],
    targets: [
      {
        id: 50, name: '画板 A', kind: 'artboard', topLevel: true, selected: true, locked: false,
        artboardRect: { left: 0, top: 0, right: 800, bottom: 800 },
        children: [
          { id: 51, name: 'FG_橙', kind: 'smartObject', depth: 0, indexPath: [0], flatIndex: 0, reverseFlatIndex: 1, isBackground: false },
          { id: 52, name: '组 21 拷贝 20', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, reverseFlatIndex: 0, isBackground: false }
        ]
      },
      {
        id: 51, name: '画板 B（缺少组 21）', kind: 'artboard', topLevel: true, selected: true, locked: false,
        artboardRect: { left: 900, top: 0, right: 1700, bottom: 800 },
        children: [
          { id: 511, name: 'FG_紫', kind: 'group', depth: 0, indexPath: [0], flatIndex: 0, reverseFlatIndex: 1, isBackground: false },
          { id: 512, name: 'F3紫', kind: 'smartObject', depth: 0, indexPath: [1], flatIndex: 1, reverseFlatIndex: 0, isBackground: false }
        ]
      }
    ]
  };
  const strictSkip = planLayerCopies(heterogenousDoc, {
    scope: 'auto',
    place: 'above',
    matchMode: 'name',
    nameRule: 'base',
    missingPolicy: 'skip',
    refLayer: { id: 52, name: '组 21 拷贝 20', baseName: '组 21', depth: 0, flatIndex: 1, containerId: 50 }
  });
  assert.equal(strictSkip.items[0].skipped, false);
  assert.equal(strictSkip.items[1].skipped, true, '默认按名称匹配且缺层时不瞎插，必须跳过并提示');
  assert.equal(strictSkip.items[1].reason, 'no_ref');

  const fbTop = planLayerCopies(heterogenousDoc, {
    scope: 'auto', place: 'above', matchMode: 'name', missingPolicy: 'top',
    refLayer: { id: 52, name: '组 21 拷贝 20', baseName: '组 21', depth: 0, flatIndex: 1, containerId: 50 }
  });
  assert.equal(fbTop.items[1].skipped, false);
  assert.equal(fbTop.items[1].anchorId, 511);
  assert.equal(fbTop.items[1].placement, 'before');

  const fbBot = planLayerCopies(heterogenousDoc, {
    scope: 'auto', place: 'above', matchMode: 'name', missingPolicy: 'bottom',
    refLayer: { id: 52, name: '组 21 拷贝 20', baseName: '组 21', depth: 0, flatIndex: 1, containerId: 50 }
  });
  assert.equal(fbBot.items[1].skipped, false);
  assert.equal(fbBot.items[1].anchorId, 512);
  assert.equal(fbBot.items[1].placement, 'after');

  const exactOnly = planLayerCopies(realPsdLike, {
    scope: 'artboards', place: 'above', matchMode: 'name', nameRule: 'exact', missingPolicy: 'skip',
    refLayer: { id: 52, name: '组 21 拷贝 20', depth: 0, flatIndex: 1, containerId: 50 }
  });
  assert.equal(exactOnly.items[1].skipped, true, '严格完全同名模式下「组 21 拷贝 23」不得匹配「组 21 拷贝 20」');

  const kwMatched = planLayerCopies(heterogenousDoc, {
    scope: 'auto', place: 'below', matchMode: 'contains', refKeyword: 'FG_', refKind: 'smartObject', missingPolicy: 'skip'
  });
  assert.equal(kwMatched.items[0].anchorId, 51);
  assert.equal(kwMatched.items[1].skipped, true, '画板 B 的 FG_紫 是组而不是智能对象，仅智能对象过滤时应跳过');

  const idxMatched = planLayerCopies(realPsdLike, {
    scope: 'artboards', place: 'above', matchMode: 'index', refIndex: 2, refDepth: 'direct', missingPolicy: 'skip'
  });
  assert.equal(idxMatched.items[1].anchorId, 512, 'index=2 应定位到第 2 个直接子层 F3明黄');
  const revExplicit = planLayerCopies(realPsdLike, {
    scope: 'artboards', place: 'above', matchMode: 'reverse_index', refIndex: 1, refDepth: 'direct', missingPolicy: 'skip'
  });
  assert.equal(revExplicit.items[1].anchorId, 513, 'reverse_index=1 应定位到倒数第 1 层 组 21 拷贝 23');

  // 6. 代码审核防回归：在 name 模式下即使残留 refKeyword，选中 refLayer 也必须优先生效；contains 下 index_fallback 不乱插
  const staleKwSafe = planLayerCopies(realPsdLike, {
    scope: 'artboards', place: 'above', matchMode: 'name', refKeyword: '已切换走但残留的关键词',
    refLayer: { id: 52, name: '组 21 拷贝 20', depth: 0, flatIndex: 1, containerId: 50 }
  });
  assert.equal(staleKwSafe.items[1].anchorId, 513, 'name 模式下残留 refKeyword 不得覆盖选中的 refLayer');
});

test('layerCopy 模式纯本地调用 host.copyLayersToTargets，不触发 service 与 capture', async () => {
  const calls = [];
  const host = {
    capture: async () => { calls.push('capture'); return {}; },
    copyLayersToTargets: async (opts) => {
      calls.push(['copy', opts]);
      return {
        totalTargets: 2,
        appliedTargets: 2,
        copiedCount: 2,
        skippedCount: 0,
        dryRun: opts.dryRun,
        items: [
          { targetId: 20, targetName: '画板 2', skipped: false, note: '插在「底图」上方 · 偏移(+900,0)' },
          { targetId: 30, targetName: '画板 3', skipped: false, note: '插在「底图」上方 · 偏移(+1800,0)' }
        ]
      };
    }
  };
  const service = {
    start: async () => { calls.push('service.start'); return {}; },
    inspect: async () => { calls.push('service.inspect'); return {}; }
  };
  const c = createController({ host, service, wait: async () => {} });
  c.setMode('layerCopy');
  await assert.rejects(() => c.run({ mode: 'layerCopy', sourceIds: [] }), { code: 'NO_SOURCE' });
  await assert.rejects(() => c.run({ mode: 'layerCopy', sourceIds: [101], place: 'above', matchMode: 'name', refLayer: null }), { code: 'NO_REF_LAYER' });
  await assert.rejects(() => c.run({ mode: 'layerCopy', sourceIds: [101], place: 'above', matchMode: 'contains', refKeyword: '  ' }), { code: 'NO_REF_LAYER' });
  await assert.rejects(() => c.run({ mode: 'layerCopy', sourceIds: [101], place: 'above', matchMode: 'index', refIndex: 0 }), { code: 'NO_REF_LAYER' });

  await c.run({
    mode: 'layerCopy',
    sourceIds: [101],
    scope: 'auto',
    place: 'above',
    matchMode: 'name',
    nameRule: 'exact',
    missingPolicy: 'bottom',
    refLayer: { id: 12, name: '底图', depth: 0, flatIndex: 1 },
    dryRun: true
  });
  assert.equal(calls[0][1].nameRule, 'exact');
  assert.equal(calls[0][1].missingPolicy, 'bottom');
  assert.equal(c.state().status, 'idle');
  assert.equal(c.state().layerCopyDryRun, true);
  assert.equal(c.state().layerCopyItems.length, 2);

  await c.run({
    mode: 'layerCopy',
    sourceIds: [101],
    scope: 'auto',
    place: 'above',
    refLayer: { id: 12, name: '底图', depth: 0, flatIndex: 1 },
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.equal(c.state().layerCopyDryRun, false);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
  assert.equal(calls.filter((x) => x === 'capture' || String(x).startsWith('service.')).length, 0);
});

test('planWrapLayerGroups 与 groupAction=wrap 支持按图层名称分别打组、去拷贝、跳组/背景/锁定及撤销提示', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 2, name: '已有组', isGroup: true, isArtboard: false, isBackground: false, locked: false, depth: 0 },
    { id: 3, name: '组内角标', isGroup: false, isArtboard: false, isBackground: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '锁定图层', isGroup: false, isArtboard: false, isBackground: false, locked: true, depth: 0 },
    { id: 5, name: '画板 1', isGroup: true, isArtboard: true, isBackground: false, locked: false, depth: 0 },
    { id: 6, name: '背景', isGroup: false, isArtboard: false, isBackground: true, locked: true, depth: 0 }
  ];

  // 默认跳过已有组、保留原图层名称（含「拷贝」）
  const skipPlan = planWrapLayerGroups(nodes, { wrapGroup: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 6);
  assert.equal(skipPlan.wrapped, 1);
  assert.equal(skipPlan.skippedGroup, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 3);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[1].reason, 'group');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'locked');
  assert.equal(skipPlan.items[4].reason, 'artboard');
  assert.equal(skipPlan.items[5].reason, 'background');

  // 开启「仍套一组」与「去尾部拷贝」
  const wrapAll = planWrapLayerGroups(nodes, { wrapGroup: 'wrap', stripCopy: true });
  assert.equal(wrapAll.wrapped, 2);
  assert.equal(wrapAll.items[0].newName, '主图产品');
  assert.equal(wrapAll.items[1].newName, '已有组');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'wrap' }],
        total: 1,
        wrapped: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedGroup: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'wrap');
  assert.equal(received[0].stripCopy, true);
  assert.equal(received[0].collapse, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计分别建组 1 个/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: true,
    groupWrapCollapse: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已为 1 个图层分别打组并按图层名命名/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});

test('planSmartObjects 与 groupAction=smart 支持批量转智能对象、跳过已有/空组/背景/画板/锁定及去拷贝后缀', async () => {
  const nodes = [
    { id: 1, name: '主图产品 拷贝 2', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 2, name: '包装组', isGroup: true, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 3, name: '组内层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 1, hasSelectedAncestor: true },
    { id: 4, name: '空分组', isGroup: true, isEmptyGroup: true, isArtboard: false, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 5, name: '已是智能', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: true, locked: false, depth: 0 },
    { id: 6, name: '画板 1', isGroup: true, isEmptyGroup: false, isArtboard: true, isBackground: false, isSmartObject: false, locked: false, depth: 0 },
    { id: 7, name: '锁定层', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: false, isSmartObject: false, locked: true, depth: 0 },
    { id: 8, name: '背景', isGroup: false, isEmptyGroup: false, isArtboard: false, isBackground: true, isSmartObject: false, locked: true, depth: 0 }
  ];

  const skipPlan = planSmartObjects(nodes, { existingSmart: 'skip', stripCopy: false });
  assert.equal(skipPlan.total, 8);
  assert.equal(skipPlan.converted, 2);
  assert.equal(skipPlan.skippedSmart, 1);
  assert.equal(skipPlan.skippedLocked, 1);
  assert.equal(skipPlan.skippedOther, 4);
  assert.equal(skipPlan.items[0].newName, '主图产品 拷贝 2');
  assert.equal(skipPlan.items[2].reason, 'ancestor');
  assert.equal(skipPlan.items[3].reason, 'empty');
  assert.equal(skipPlan.items[4].reason, 'smart');
  assert.equal(skipPlan.items[5].reason, 'artboard');

  const wrapExisting = planSmartObjects(nodes, { existingSmart: 'wrap', stripCopy: true });
  assert.equal(wrapExisting.converted, 3);
  assert.equal(wrapExisting.items[0].newName, '主图产品');

  const received = [];
  const host = {
    renameLayerGroups: async (opts) => {
      received.push(opts);
      return {
        items: [{ id: 1, oldName: '主图产品 拷贝 2', newName: '主图产品', depth: 0, changed: true, skipped: false, reason: '', op: 'smart' }],
        total: 1,
        converted: 1,
        renamed: 1,
        skippedLocked: 0,
        skippedSmart: 0,
        skippedOther: 0,
        dryRun: opts.dryRun
      };
    }
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'top_groups',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: true
  });
  assert.equal(received[0].action, 'smart');
  assert.equal(received[0].scope, 'top_groups');
  assert.equal(received[0].stripCopy, true);
  assert.equal(c.state().status, 'idle');
  assert.match(c.state().message, /预计转为智能对象 1 项/);

  await c.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'selected',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: true,
    dryRun: false
  });
  assert.equal(c.state().status, 'applied');
  assert.match(c.state().message, /已将 1 项转为智能对象/);
  assert.match(c.state().message, /Ctrl\+Z 可一步撤销/);
});


test('controller.clearLocalResult 在切换子操作时清掉上一子操作残留状态与预览，但运行中保持不动（坑 #51）', async () => {
  const host = {
    renameLayerGroups: async (opts) => ({
      items: [{ id: 1, oldName: 'A', newName: 'A', changed: false, op: 'clean', depth: 0 }],
      total: 1,
      renamed: 0,
      skippedLocked: 0,
      dryRun: !!opts.dryRun
    })
  };
  const c = createController({ host, service: {}, wait: async () => {} });
  c.setMode('groupRename');
  await c.run({ mode: 'groupRename', groupAction: 'clean', dryRun: false });
  assert.equal(c.state().status, 'applied');
  assert.equal(c.state().groupRenameItems.length, 1);
  c.clearLocalResult();
  assert.equal(c.state().status, 'idle');
  assert.equal(c.state().message, '');
  assert.equal(c.state().groupRenameItems.length, 0);
});
