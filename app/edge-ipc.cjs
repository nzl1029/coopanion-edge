'use strict';

/**
 * Edge-only IPC handlers attached to the Core host process.
 * Kept in a standalone module so `app/main.cjs` stays minimally diverged from upstream.
 */
function registerEdgeIpc({ core, dialog, safeStorage, getSettingsWindow }) {
  const getOwner = () => {
    const win = typeof getSettingsWindow === 'function' ? getSettingsWindow() : undefined;
    return win && !win.isDestroyed() ? win : undefined;
  };

  // Section 3.2.3: Native modal confirmation when installing a `world` extension in COOPANION_MODE=edge
  core.on('edge:confirm-world-install', async (req, reply) => {
    const owner = getOwner();
    if (!owner) {
      // External browser fallback: no active Electron settings window handle
      reply({ choice: null, remember: false });
      return;
    }
    const result = await dialog.showMessageBox(owner, {
      type: 'question',
      title: '选择扩展安装位置',
      message: `选择 World 扩展「${req.name || req.spec}」的安装位置`,
      detail: '「安装到本机」适合桌宠、键鼠操作等贴近当前设备的扩展；「安装到远端」适合需要 24 小时在线的云端扩展。',
      buttons: ['安装到本机', '安装到远端', '取消'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: '记住本次选择，后续安装不再弹窗（可在远程连接重置）',
      checkboxChecked: false,
      noLink: true,
    });
    const choice = result.response === 0 ? 'local' : result.response === 1 ? 'remote' : 'cancel';
    reply({ choice, remember: !!result.checkboxChecked });
  });

  core.on('edge:confirm-fx-js-tofu', async (req, reply) => {
    try {
      const owner = getOwner();
      const total = Number(req.totalPending) > 1 ? ` (待审核 1/${Number(req.totalPending)})` : '';
      const shaShort = typeof req.sha256 === 'string' ? req.sha256.slice(0, 12) : '?';
      const fromLabel = (typeof req.fromDeviceName === 'string' && req.fromDeviceName.trim())
        ? req.fromDeviceName.trim()
        : (req.fromDeviceId || '未知设备');
      const options = {
        type: 'question',
        title: `跨端特效脚本审核${total}`,
        message: `收到来自「${fromLabel}」的特效脚本：${req.kind || 'effects'}/${req.name || '?'}`,
        detail: `SHA-256 指纹：${shaShort}\n确认允许后将写入本机特效目录并即时加载；点击「稍后处理」可之后在设置页审核。`,
        buttons: ['允许', '拒绝', '稍后处理'],
        defaultId: 0,
        cancelId: 2,
        checkboxLabel: '30 分钟内信任该设备（自动放行同设备其余待审脚本）',
        checkboxChecked: false,
        noLink: true,
      };
      const result = owner
        ? await dialog.showMessageBox(owner, options)
        : await dialog.showMessageBox(options);
      const action = result.response === 0 ? 'approve' : result.response === 1 ? 'reject' : 'later';
      reply({ action, trustDevice: !!result.checkboxChecked });
    } catch {
      reply({ action: 'later', trustDevice: false });
    }
  });

  core.on('edge:pick-path', async (req, reply) => {
    const properties = [req.kind === 'directory' ? 'openDirectory' : 'openFile'];
    const exts = Array.isArray(req.extensions)
      ? req.extensions.map((e) => String(e).replace(/^\./, '')).filter(Boolean)
      : [];
    const options = {
      properties,
      ...(typeof req.title === 'string' && req.title ? { title: req.title } : {}),
      ...(typeof req.currentPath === 'string' && req.currentPath
        ? { defaultPath: req.currentPath }
        : typeof req.recommendedDir === 'string' && req.recommendedDir
          ? { defaultPath: req.recommendedDir }
          : {}),
      ...(exts.length > 0 && req.kind !== 'directory' ? { filters: [{ name: 'Files', extensions: exts }] } : {}),
    };
    try {
      const owner = getOwner();
      const result = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      reply({ path: result.canceled ? null : (result.filePaths[0] ?? null) });
    } catch (err) {
      reply({ path: null, error: err instanceof Error ? err.message : String(err) });
    }
  });

  core.on('edge:safe-storage-encrypt', (req, reply) => {
    try {
      if (!safeStorage.isEncryptionAvailable()) {
        reply({ available: false });
        return;
      }
      const values = req?.values && typeof req.values === 'object' ? req.values : {};
      const encrypted = {};
      for (const [k, v] of Object.entries(values)) {
        if (typeof v === 'string' && v.length > 0) {
          encrypted[k] = safeStorage.encryptString(v).toString('base64');
        }
      }
      reply({ available: true, encrypted });
    } catch {
      reply({ available: false });
    }
  });

  core.on('edge:safe-storage-decrypt', (req, reply) => {
    try {
      if (!safeStorage.isEncryptionAvailable()) {
        reply({ available: false });
        return;
      }
      const values = req?.values && typeof req.values === 'object' ? req.values : {};
      const decrypted = {};
      for (const [k, v] of Object.entries(values)) {
        if (typeof v === 'string' && v.length > 0) {
          try {
            decrypted[k] = safeStorage.decryptString(Buffer.from(v, 'base64'));
          } catch {
            // Ignore single corrupted ciphertext field so startup stays resilient
          }
        }
      }
      reply({ available: true, decrypted });
    } catch {
      reply({ available: false });
    }
  });
}

module.exports = { registerEdgeIpc };
