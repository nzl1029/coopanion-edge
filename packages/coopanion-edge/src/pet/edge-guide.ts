import type { Language } from '../../../../vendor/cortico/src/core/language.ts';

export interface EdgeGuidePet {
  petState?: () => { connected?: boolean };
  dialog?: (d: {
    text: string;
    actions?: string[];
    input?:
      | { kind: 'buttons'; options: Array<{ label: string; primary?: boolean }> }
      | { kind: 'text'; submit: string; placeholder?: string; value?: string; maxLength?: number; alt?: string };
  }) => {
    readonly answer: Promise<
      | { index: number }
      | { text: string }
      | { alt: true }
      | { closed: true }
      | { done: true }
      | { unavailable: true }
    >;
    close(): void;
  };
}

export interface EdgeGuideDeps {
  getPet: () => EdgeGuidePet | null;
  getLanguage: () => Language;
  isPaired: () => boolean;
  isConnected: () => boolean;
  isRemoteAuthBlocked?: () => boolean;
  hasRemoteWebUiPassword?: () => boolean;
  isRemoteModelReady: () => Promise<boolean>;
  getUserName: () => string;
  setUserName: (name: string) => void;
  openSettings: (path?: string) => void;
  markOnboarded: () => Promise<void>;
  /** 是否为用户在菜单中手动触发的引导（手动触发时允许重新修改称呼）。 */
  isManual?: boolean;
  /** 仅用于故障排查（离线/鉴权/模型检查）时，若一切就绪则跳过步骤 3 问称呼直接退出。 */
  skipNamePrompt?: boolean;
  pushLog: (line: string) => void;
}

const strings = (lang: Language) =>
  lang === 'en'
    ? {
        needPair:
          'Hi! I am running in lightweight Edge mode. Connect me to your Remote Core in Settings ("Remote Connection") to get started.',
        openConnect: 'Open Connection Settings',
        later: 'Later',
        needWebUiPassword:
          'Connected to Remote Core! Your remote WebUI has a password enabled—enter it in Settings ("Remote Connection") so the console works properly.',
        wrongWebUiPassword:
          'The saved remote WebUI password was rejected. Please update it in Settings ("Remote Connection").',
        openPassword: 'Enter WebUI Password',
        needModel:
          'Connected to Remote Core! Please finish setting up an LLM API key in Settings so we can start chatting.',
        openModel: 'Open Model Settings',
        askName: 'Cloud brain and model are ready! What should I call you?',
        namePlaceholder: 'Your name',
        submitName: 'Call me this',
        skip: 'Skip',
        done: (name: string) => `Nice to meet you, ${name}! Poke me or type anytime to chat.`,
        defaultName: 'Partner',
      }
    : {
        needPair:
          '嗨！我正运行在轻量边缘模式，还没有连上云端大脑。打开设置页左侧「远端连接」填一下远端地址和配对码吧～',
        openConnect: '去配置远端连接',
        later: '稍后再说',
        needWebUiPassword:
          '已经连上云端大脑啦！不过远端 WebUI 开启了访问密码，去「远端连接」填一下 WebUI 访问密码才能正常打开云端设置哦～',
        wrongWebUiPassword:
          '远端 WebUI 访问密码好像不对哦，去「远端连接」重新填写一下密码吧～',
        openPassword: '去填写密码',
        needModel:
          '已经连上云端大脑啦！不过远端还没有配置好可用的模型 API Key，去设置页配一下模型吧～',
        openModel: '去配置模型',
        askName: '云端大脑和模型都就绪啦！平时我应该怎么称呼你呢？',
        namePlaceholder: '输入你的称呼',
        submitName: '就这样叫我',
        skip: '跳过',
        done: (name: string) => `好呀，${name}！以后随时戳我或者直接打字就能聊天啦～`,
        defaultName: '伙伴',
      };

async function waitForPetConnected(getPet: () => EdgeGuidePet | null, timeoutMs = 15_000): Promise<EdgeGuidePet | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pet = getPet();
    if (pet?.dialog && pet.petState?.().connected) return pet;
    await new Promise((r) => setTimeout(r, 400));
  }
  const pet = getPet();
  return pet?.dialog && pet.petState?.().connected ? pet : null;
}

/**
 * Edge 模式的轻量桌宠气泡引导流程。
 * 不依赖 `core/` 或 `vendor/cortico/` 的任何内部实现。
 */
export async function runEdgePetGuide(deps: EdgeGuideDeps): Promise<void> {
  const pet = await waitForPetConnected(deps.getPet);
  if (!pet?.dialog) return;

  const t = strings(deps.getLanguage());
  deps.pushLog('[guide] starting lightweight Edge pet onboarding');

  // 步骤 1：确认已配对并连上远端枢纽
  if (!deps.isPaired() || !deps.isConnected()) {
    const ans = await pet.dialog({
      text: t.needPair,
      actions: ['wave'],
      input: {
        kind: 'buttons',
        options: [{ label: t.openConnect, primary: true }, { label: t.later }],
      },
    }).answer;
    if ('index' in ans && ans.index === 0) {
      deps.openSettings('#/provider/world:edge-setup');
    }
    return;
  }

  // 步骤 2：检查远端 WebUI 密码与大模型就绪状态
  const modelReady = deps.isRemoteAuthBlocked?.() ? false : await deps.isRemoteModelReady();
  if (deps.isRemoteAuthBlocked?.()) {
    const ans = await pet.dialog({
      text: deps.hasRemoteWebUiPassword?.() ? t.wrongWebUiPassword : t.needWebUiPassword,
      actions: ['thinking'],
      input: {
        kind: 'buttons',
        options: [{ label: t.openPassword, primary: true }, { label: t.later }],
      },
    }).answer;
    if ('index' in ans && ans.index === 0) {
      deps.openSettings('#/provider/world:edge-setup');
    }
    return;
  }
  if (!modelReady) {
    const ans = await pet.dialog({
      text: t.needModel,
      actions: ['thinking'],
      input: {
        kind: 'buttons',
        options: [{ label: t.openModel, primary: true }, { label: t.later }],
      },
    }).answer;
    if ('index' in ans && ans.index === 0) {
      deps.openSettings('#/providers');
    }
    return;
  }

  // 步骤 3：询问用户称呼并完成引导
  const existingName = deps.getUserName().trim();
  const hasSyncedCustomName =
    Boolean(existingName) && existingName !== '伙伴' && existingName !== 'Partner' && existingName !== t.defaultName;
  if (!deps.isManual && (deps.skipNamePrompt || hasSyncedCustomName)) {
    if (hasSyncedCustomName) {
      await deps.markOnboarded();
      deps.pushLog(`[guide] skipped name prompt (already synced: ${existingName})`);
    } else {
      deps.pushLog('[guide] skipped name prompt (troubleshoot mode)');
    }
    return;
  }

  const currentName = existingName || t.defaultName;
  const nameAns = await pet.dialog({
    text: t.askName,
    actions: ['happy'],
    input: {
      kind: 'text',
      submit: t.submitName,
      placeholder: t.namePlaceholder,
      value: currentName === t.defaultName ? '' : currentName,
      maxLength: 24,
      alt: t.skip,
    },
  }).answer;

  if ('closed' in nameAns || 'unavailable' in nameAns) return;

  let finalName = currentName;
  if ('text' in nameAns && nameAns.text.trim()) {
    finalName = nameAns.text.trim().slice(0, 24);
    deps.setUserName(finalName);
  }

  await deps.markOnboarded();
  await pet.dialog({
    text: t.done(finalName),
    actions: ['love', 'jump'],
  }).answer;
  deps.pushLog('[guide] Edge pet onboarding completed');
}
