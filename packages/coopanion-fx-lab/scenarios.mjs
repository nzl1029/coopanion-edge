/* FX Lab 场景剧本库：覆盖单特效、抓帧转身、四槽并发、常驻、跨屏弹道、跨屏动作、多形象缩放、物理打断与异常 Fuzz */

export const SUITES = [
  {
    id: 'transitions',
    name: '全量转场单测（动态 Manifest）',
    description: '自动遍历已注册全部转场（2D + WebGL2 双层），校验 ack、首帧延迟、帧率与零上下文丢失。',
    kind: 'single',
  },
  {
    id: 'capture-turn',
    name: '抓帧与转身边界专项',
    description: '在转场前 0–90ms 强制触发角色压扁转身，验证 waitForTurnSettle 防残影截断与朝向同步。',
    kind: 'single',
  },
  {
    id: 'four-slot',
    name: '四槽位并发与清屏守卫',
    description: '同时叠加 WebGL2 双层转场 + 2D 粒子 + 贴纸/自定义 Overlay，验证 Plan B 清屏守卫与单 rAF 调度。',
    kind: 'single',
  },
  {
    id: 'ambient',
    name: '常驻场景与转场共存',
    description: '挂载常驻粒子/光环并在桌宠走动转身与瞬时转场叠播后执行 stop/clear，验证不闪黑、无泄漏与 rAF 归零。',
    kind: 'single',
  },
  {
    id: 'cross-screen-projectile',
    name: '跨屏魔法弹道（双视口联动）',
    description: 'PC 16:9 与手机 9:20 双视口联动：水平直穿、斜向弧线、A→B→A 往返接力与延迟衔接验证。',
    kind: 'dual',
  },
  {
    id: 'cross-screen-action',
    name: '跨屏动作编排（串行/并行）',
    description: '验证 A 端挥手/抛物 → B 端接住/欢呼的串行接力、双端同拍齐演与离场唤醒收起。',
    kind: 'dual',
  },
  {
    id: 'figures-scale',
    name: '多形象与动态缩放适配',
    description: '轮换 whale / kitten / wardrobe-whale 外观并在播放期动态调整视口与缩放，验证取色与裁剪框。',
    kind: 'single',
  },
  {
    id: 'physics-interrupt',
    name: '物理状态冲突与高频打断',
    description: '覆盖悬空 waitLanded、30% 进度强行打断、80ms 连发与急停，断言桌宠不卡隐身且无孤儿画布。',
    kind: 'single',
  },
  {
    id: 'resilience',
    name: '上下文丢失恢复与异常 Fuzz',
    description: '模拟 WEBGL_lose_context 恢复、关闭彩蛋降级、越界坐标、未知特效与超 16KB params 门禁。',
    kind: 'single',
  },
];

export const ASSERT_THRESHOLDS = {
  maxTtffMs: 450,
  maxTtffSettleMs: 1200, // gravity_singularity 等含姿态就位等待的特效
  maxJank33: 2,
  maxJsMeanMs: 2.0,
  maxGlContextLost: 0,
};

export function evaluateCase(result, opts = {}) {
  const failures = [];
  const warnings = [];
  const ciMode = opts.ciMode === true;
  if (opts.expectAck !== false && result.ackTimeout) {
    failures.push('ack 超时未回执');
  }
  if (opts.expectedEffect && result.ackEffect && result.ackEffect !== opts.expectedEffect) {
    failures.push(`预期特效 ${opts.expectedEffect}，实际回退为 ${result.ackEffect}`);
  }
  if (opts.allowContextLost !== true && (result.glContextLost || 0) > ASSERT_THRESHOLDS.maxGlContextLost) {
    failures.push(`发生 WebGL2 上下文丢失 (${result.glContextLost} 次)`);
  }
  if (ciMode && opts.expectFrames !== false && typeof result.frames === 'number') {
    const minFrames = opts.minFrames ?? 5;
    if (result.frames < minFrames) {
      failures.push(`采样帧数过少 (${result.frames} < ${minFrames}，疑似提前 ACK 或未渲染)`);
    }
  }
  if ((result.clearGuardWarnings || 0) > 0) {
    warnings.push(`触发清屏守卫拦截 ${result.clearGuardWarnings} 次`);
  }
  if (!ciMode) {
    const ttffLimit = opts.maxTtffMs ?? ASSERT_THRESHOLDS.maxTtffMs;
    if (typeof result.ttffMs === 'number' && result.ttffMs > ttffLimit) {
      warnings.push(`首帧延迟偏高 (${result.ttffMs} ms > ${ttffLimit} ms)`);
    }
    if (typeof result.jank33 === 'number' && result.jank33 > (opts.maxJank33 ?? ASSERT_THRESHOLDS.maxJank33)) {
      warnings.push(`存在 >33ms 掉帧 (${result.jank33} 帧, ftMax=${result.ftMax}ms)`);
    }
  }
  if (opts.expectVisibleAfter && result.petOpacityAfter !== undefined && result.petOpacityAfter < 0.9) {
    failures.push(`结束后桌宠卡在隐身状态 (opacity=${result.petOpacityAfter})`);
  }
  if (Array.isArray(result.jsErrors) && result.jsErrors.length > 0 && opts.allowJsErrors !== true) {
    failures.push(`运行时 JS 异常 (${result.jsErrors.length}): ${result.jsErrors[0]}`);
  }
  if (opts.customChecks) {
    for (const chk of opts.customChecks) {
      if (!chk.ok) (chk.warnOnly ? warnings : failures).push(chk.message);
    }
  }
  const status = failures.length > 0 ? 'FAIL' : warnings.length > 0 ? 'WARN' : 'PASS';
  return { status, failures, warnings };
}
