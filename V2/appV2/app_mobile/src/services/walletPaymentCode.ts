import { NativeModules, Platform } from 'react-native';
import type { ChatMessage } from './chatApi';
import type { AgentTool } from './agentTool';
import type { VoiceCommandDebug } from './voiceCommandSessions';
import type { LaunchableAppPackages } from './installedAppNames';

type Wallet = 'wechat' | 'alipay';
type Request = { wallet?: Wallet; chinese: boolean; explicitChoice?: boolean };
type Receipt = { wallet: Wallet; status: 'requested' | 'manual' | 'already_open'; reason: string };
type Bridge = {
  foregroundPaymentWallet?(): Promise<Wallet | null>;
  showPaymentCode(wallet: Wallet, requestId: string): Promise<Receipt>;
  cancelPaymentCode(requestId: string): void;
};

const packages = {wechat: 'com.tencent.mm', alipay: 'com.eg.android.AlipayGphone'};
const walletName = /微信(?:支付)?|支付[宝寶]|\bwechat\b|\bweixin\b|\bali\s?pay\b/gi;
const questions = {
  zh: '要用微信还是支付宝打开付款码？',
  en: 'Which payment code should I show, WeChat or Alipay?',
};
const codeZh = /(?:付款|支付|付[钱錢])(?:二[维維]|[条條][形碼码]?)?[码碼]|收付款[码碼]?/;
const codeEn = /\b(?:(?:pay(?:ment)?|payer)[ -]+(?:(?:qr|bar)[ -]*)?code|(?:qr code|barcode|code) (?:to pay|for payment))\b/i;
const unrelated = /(?:收款|收[钱錢]|收[帐賬]|转[账帐]|轉[帳賬]|汇款|匯款|结[账帳]|結[帳賬]|扫码|掃碼|扫描|掃描|截[图圖]|复制|複製|分享|[发發]送|转发|轉發|保存|上传|上傳|验证码|驗證碼|代[码碼]|不要|别打开|別打開|怎么|怎麼|如何|什么意思|什麼意思|例子|举例|舉例|(?:[他她我]|别人|別人)[说說]|[记記](?:下|住|录|錄)|翻[译譯]|\b(?:do not|don't|don’t|not|never|how|what is|explain|example|quote|said|say the words|note|remind|translate|send|transfer|receive|collect|checkout|screenshot|copy|share|upload|save|scan the|scan a)\b)/i;
let serial = 0;

function namedWallet(name: string): Wallet {
  return /微信|wechat|weixin/i.test(name) ? 'wechat' : 'alipay';
}
function requestText(raw: string): string {
  return raw.normalize('NFKC').trim().toLowerCase().replace(/[。.!！?？]+$/, '').trim();
}
function cleanSource(text: string): boolean {
  const reference = /(?:[笔筆][记記]|日[记記]|便[签籤]|[说說]明|文章|教程|文件|照片|[图圖]片|示[例范範]|[历歷]史|\b(?:picture|photo|image|tutorial|instructions|guide|article|report|document|message about|example|receipt|history|settings)\b)/i;
  return !!text && text.length <= 180 && !/["“”‘「」『』\n]|^['’]|['’]$/.test(text) && !reference.test(text) && !unrelated.test(text);
}
function requestFor(raw: string, semantic = false): Request | undefined {
  const text = requestText(raw);
  if (!cleanSource(text)) return;
  const names = text.match(walletName) ?? [];
  const wallets = new Set(names.map(namedWallet));
  if (wallets.size > 1) {
    // An explicit either/or asks for a wallet choice; two names elsewhere do not authorize either.
    const alternatives = /(?:在|用|\b(?:in|on|using)\s+)?(?:微信(?:支付)?\s*(?:还是|還是|或(?:者)?)\s*支付[宝寶]|支付[宝寶]\s*(?:还是|還是|或(?:者)?)\s*微信(?:支付)?|wechat(?: pay)?\s+or\s+alipay|alipay\s+or\s+wechat(?: pay)?)(?:里|裡|中|的)?/i;
    if (!semantic && alternatives.test(text)) {
      const request = requestFor(text.replace(alternatives, ' '));
      if (request) return {...request, explicitChoice:true};
    }
    return;
  }
  const chinese = /[\u3400-\u9fff]/.test(text);
  const wallet = [...wallets][0];
  if (semantic) {
    // Derive eligibility solely from the current user utterance, never a note, screen or model argument.
    const display = chinese ? /^(?:请|請|帮我|幫我|麻[烦煩]|我想|给我|給我|打开|打開|出示|亮|显示|顯示|调出|調出|把|能不能|可以)/ :
      /^(?:(?:hey )?spur[, ]+|please |(?:can|could|would) you )*(?:bring up|pull up|display|open|show|let me see)\b/;
    const payer = chinese ? /(?:付[款钱錢]|支付|收[银銀][员員]).*[码碼]|[码碼].*(?:付[款钱錢]|支付|收[银銀][员員])/ :
      /\b(?:pay(?:ment)?|cashier|merchant)\b/;
    // A wallet's brand (e.g. 支付宝) doesn't describe the purpose of a transit or membership code.
    const purpose = text.replace(/支付[宝寶]|微信(?:支付(?![码碼]))?|\b(?:ali\s?pay|weixin|wechat)\b/gi, ' ');
    if (wallet && display.test(text) && payer.test(purpose) && /[码碼]|\b(?:qr|barcode|code)\b/.test(purpose)) return {wallet, chinese};
    return;
  }
  if (names.length > 1) return;
  if (chinese) {
    const compact = text.replace(/[\s,:，：、]/g, '').replace(/^(?:hey)?spur/i, '');
    if (!codeZh.test(compact)) return;
    let core = compact.replace(/(?:在|用|从|從|选|選|到)?(?:微信(?:支付)?|支付[宝寶]|wechat|weixin|alipay)(?:里[面边]?|裡面?|中|上)?的?/i, '')
      .replace(codeZh, '#').replace(/^(?:(?:能不能|可不可以|可以|能否|麻[烦煩](?:你|您)?|[请請](?:你|您)?|[帮幫]我|替我|我想要?|我要|给我|給我))+/, '');
    if (wallet) core = core.replace(/^(?:先)?(?:[打点點][开開]|[进進][入到]?|切[换換]到|去)(?:然[后後]|接[着著]|再|[并並]且?)?(?=[打点點][开開]|出示|展示|亮出|[顯显]示|[调調]出)/, '');
    if (/^(?:把|将|將)?(?:[打点點][开開]|[调調]出|亮出|出示|展示|[顯显]示|看看?|切[换換]到)?(?:一下)?(?:我的)?#(?:[打点點][开開]|[调調]出[来來]?|亮出[来來]?|给我看|給我看)?(?:吧|吗|嗎|啊)?$/.test(core)) return {wallet, chinese};
  } else {
    if (!codeEn.test(text)) return;
    let core = text.replace(/(?:\b(?:in|on|using|with|from|via)\s+)?\b(?:wechat|weixin|ali\s?pay)\b(?:['’]s)?/i, ' ')
      .replace(codeEn, '#').replace(/[,.:]/g, ' ').trim().replace(/\s+/g, ' ')
      .replace(/^(?:(?:hey )?spur |please |(?:can|could|would) you )+/, '');
    if (wallet) core = core.replace(/^(?:first )?(?:open|launch|start|go (?:in|into|to)|switch to) (?:(?:and then|and|then) )?(?=open |show |display |bring up |pull up |let me see )/, '');
    if (/^(?:(?:open|show(?: me)?|display|bring up|pull up|let me see) )?(?:(?:my|the) )?#(?: please)?$/.test(core)) return {wallet, chinese};
  }
}

function choice(raw: string): Wallet | 'cancel' | undefined {
  const text = requestText(raw).replace(/^(?:(?:我的)?回答(?:是)?|就用|就选|就選|我选|我選|用|選|选|my answer is\b|use\b|choose\b)[\s:：]*/, '').replace(/(?:吧| please)$/, '').trim();
  if (/^(?:算了|取消|不用了|cancel|neither|never mind)$/.test(text)) return 'cancel';
  if (/^(?:微信(?:支付)?|支付[宝寶]|wechat(?: pay)?|weixin|ali\s?pay)$/i.test(text)) return namedWallet(text);
}
function check(signal: AbortSignal) {
  if (signal.aborted) throw Object.assign(new Error('Phone command stopped.'), {name: 'AbortError'});
}

function navigationHint(wallet: Wallet, reason: string, zh: boolean): string | undefined {
  if (wallet === 'wechat') {
    switch (reason) {
      case 'wechat_home_unrecognized':
        return zh ? 'Spur 未识别当前微信页面。请返回微信的聊天列表后重试。' :
          'Spur couldn’t recognize this WeChat screen. Return to the chat list and try again.';
      case 'wechat_home_controls':
        return zh ? '已找到微信主页，但未找到可点的「+」或「我」。请手动点「+」→「收付款」。' :
          'Spur found WeChat home but couldn’t use + or Me. Tap + → Money.';
      case 'wechat_menu_unrecognized':
        return zh ? 'Spur 已点「+」，但未识别到付款入口。请在「+」菜单中点「收付款」。' :
          'Spur tapped + but couldn’t identify the payment entry. Choose Money in the + menu.';
      case 'wechat_services_unrecognized':
        return zh ? 'Spur 已点「我」，但未找到可用的「服务」。请手动打开「我」→「服务」→「收付款」。' :
          'Spur tapped Me but couldn’t find Services. Open Me → Services → Money.';
      case 'wechat_payer_entry_unrecognized':
        return zh ? 'Spur 已点「服务」，但未识别到付款入口。请在服务页点「收付款」。' :
          'Spur tapped Services but couldn’t identify the payment entry. Choose Money on the Services page.';
    }
  }
  const path = wallet === 'wechat'
    ? (zh ? '请手动点微信主页的「+」→「收付款」。' : 'In WeChat, tap + → Money.')
    : (zh ? '请手动点支付宝首页的「收付款」。' : 'On Alipay Home, tap Pay/Receive.');
  if (reason === 'unrecognized') return (zh ? 'Spur 未识别出下一步。' : 'Spur couldn’t identify the next step. ') + path;
  if (reason === 'ambiguous') {
    if (wallet === 'wechat') return zh ? '有多个控件与当前步骤匹配。请手动点「我」→「服务」→「收付款」。' :
      'Several controls matched the next step. In WeChat, open Me → Services → Money.';
    return (zh ? '有多个控件与当前步骤匹配。' : 'Several controls matched the next step. ') + path;
  }
  if (reason === 'tree_limit') return (zh ? '当前页面控件较多，Spur 已停止检查。' : 'This screen has too many controls for Spur to check. ') + path;
}

async function display(request: Request, signal: AbortSignal, debug?: VoiceCommandDebug): Promise<string> {
  check(signal);
  const zh = request.chinese;
  const phone = NativeModules.SpurPhoneActions as Bridge | undefined;
  let { wallet } = request;
  const askWallet = () => {
    debug?.({title:'Wallet choice required', detail:'Spur needs a wallet selection to continue.', outcome:'needs_input'});
    return zh ? questions.zh : questions.en;
  };
  if (!wallet) {
    if (request.explicitChoice) return askWallet();
    const directory = NativeModules.SpurDevices as {launchableAppPackages(): Promise<LaunchableAppPackages>} | undefined;
    if (!directory?.launchableAppPackages) return askWallet();
    let apps: LaunchableAppPackages;
    try { apps = await directory.launchableAppPackages(); }
    catch { check(signal); return askWallet(); }
    check(signal);
    const installed = new Set(Object.values(apps).flat());
    const choices = (Object.keys(packages) as Wallet[]).filter(key => installed.has(packages[key]));
    if (!choices.length) {
      debug?.({title:'Neither wallet is installed', outcome:'failed'});
      return zh ? '此 Android 用户中未找到微信或支付宝。' : 'WeChat and Alipay are unavailable in this Android profile.';
    }
    if (choices.length === 1) wallet = choices[0];
    else {
      let visible: Wallet | null | undefined;
      try { visible = await phone?.foregroundPaymentWallet?.(); }
      catch { /* Ask the user when Android cannot verify the current window. */ }
      check(signal);
      wallet = choices.find(candidate => candidate === visible);
      if (!wallet) return askWallet();
    }
  }
  if (!phone?.showPaymentCode || !phone.cancelPaymentCode) {
    debug?.({title:'Android wallet controls are unavailable', outcome:'failed'});
    return zh ? '请更新 Spur 以打开钱包付款码。' : 'Update Spur to open wallet payment codes.';
  }
  const id = 'wallet-' + Date.now().toString(36) + '-' + (++serial).toString(36);
  const cancel = () => phone.cancelPaymentCode(id);
  signal.addEventListener('abort', cancel, {once: true});
  const name = wallet === 'wechat' ? (zh ? '微信' : 'WeChat') : (zh ? '支付宝' : 'Alipay');
  try {
    const startedAt = Date.now();
    debug?.({title:'Requested payment-code navigation', detail:wallet === 'wechat' ? 'WeChat' : 'Alipay'});
    const result = await phone.showPaymentCode(wallet, id);
    check(signal);
    if (result.wallet !== wallet) throw new Error('Unexpected wallet response.');
    if (debug) {
      const reasons = ['shortcut_requested','menu_requested','presentation_prompt','accessibility_needed','protected','unrecognized','ambiguous','tree_limit',
        'left_wallet','screen_changed','tap_declined','wechat_home_unrecognized','wechat_home_controls','wechat_menu_unrecognized',
        'wechat_services_unrecognized','wechat_payer_entry_unrecognized'];
      const reason = reasons.includes(result.reason) ? result.reason.replace(/_/g, ' ') : undefined;
      debug({title:result.status === 'requested' ? 'Android handed off to wallet' : result.status === 'already_open'
        ? 'Payment-code screen already open' : 'Wallet needs manual navigation', detail:reason,
        durationMs:Date.now() - startedAt, outcome:result.status === 'requested' ? 'handed_off' : result.status === 'manual' ? 'needs_input' : undefined});
    }
    if (result.status === 'requested') return zh ? `已请求${name}显示付款码。` : `Asked ${name} to show your payment code.`;
    if (result.status === 'already_open') return zh ? `${name}付款码页面已打开。` : `The ${name} payment-code screen is already open.`;
    if (result.reason === 'accessibility_needed') return zh ? `请在${name}中手动打开付款码，或在安卓无障碍设置中启用 Spur 戒指控制。` :
      `Open the payment code in ${name}, or enable Spur ring controls in Android Accessibility.`;
    if (result.reason === 'protected') return zh ? `Spur 已停在${name}当前页面。如有验证或结账提示，请自行处理或返回主页。` :
      `Spur stopped on this ${name} screen. Handle any verification or checkout prompt, or return home.`;
    const hint = navigationHint(wallet, result.reason, zh);
    if (hint) return hint;
    if (result.reason === 'left_wallet') return zh ? `前台应用已切换。请返回${name}打开付款码。` :
      `The foreground app changed. Return to ${name} to open the payment code.`;
    if (result.reason === 'screen_changed') return zh ? `${name}页面已切换。请在当前页面选择付款码。` :
      `The ${name} screen changed. Choose the payment-code entry from the current screen.`;
    if (result.reason === 'tap_declined') return zh ? `${name}未接受点击。请手动选择付款码。` :
      `${name} declined the tap. Select the payment code manually.`;
    return zh ? `请在${name}中手动选择付款码。` : `Select the payment-code entry in ${name} to finish.`;
  } catch (error) {
    check(signal);
    debug?.({title:'Android could not open the wallet entry', outcome:'failed'});
    return error instanceof Error ? error.message : (zh ? '无法打开付款码。' : 'Could not open the payment code.');
  } finally { signal.removeEventListener('abort', cancel); }
}

export function walletChoiceQuestion(text: string): boolean {
  return text === questions.zh || text === questions.en;
}

export async function runWalletCode(messages: ChatMessage[], signal: AbortSignal, debug?: VoiceCommandDebug): Promise<string | null> {
  const last = messages[messages.length - 1];
  if (Platform.OS !== 'android' || last?.role !== 'user') return null;
  const question = messages[messages.length - 2];
  const previous = messages[messages.length - 3];
  if (question?.role === 'assistant' && walletChoiceQuestion(question.content) && previous?.role === 'user') {
    const selected = choice(last.content);
    const request = requestFor(previous.content) ?? requestFor(previous.content, true);
    if (request && !request.wallet && selected) {
      check(signal);
      debug?.({title:'Answered the previous wallet choice', route:'Wallet shortcut', outcome:selected === 'cancel' ? 'cancelled' : undefined});
      if (selected === 'cancel') return request.chinese ? '已取消。' : 'Cancelled.';
      return display({...request, wallet: selected}, signal, debug);
    }
  }
  const request = requestFor(last.content);
  if (!request) return null;
  debug?.({title:'Matched a payment-code request', route:'Wallet shortcut'});
  return display(request, signal, debug);
}

export function walletCodeTool(currentRequest: string, debug?: VoiceCommandDebug): AgentTool | undefined {
  if (Platform.OS !== 'android' || !NativeModules.SpurPhoneActions?.showPaymentCode) return;
  const request = requestFor(currentRequest, true);
  if (!request) return;
  return {
    name:'phone_show_payment_code', description:'Show the payer code requested in the current user message. Spur selects only the wallet authorized by the user or asks for a choice. Ends this task at the wallet menu handoff.',
    parameters:{type:'object', properties:{}, required:[], additionalProperties:false},
    async run(args, signal) {
      if (Object.keys(args).length) throw new Error('The wallet is taken from the user request. Use empty arguments.');
      return display(request, signal, debug);
    },
  };
}
