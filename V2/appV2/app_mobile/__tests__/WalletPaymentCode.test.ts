import {NativeModules, Platform} from 'react-native';
import {runChatTask, type ChatMessage} from '../src/services/chatApi';
import {RingAssistantTurn} from '../src/services/ringAssistant';
import {setRingPhoneControlEnabled} from '../src/services/ringPhoneControlSettings';
import {runWalletCode, walletCodeTool} from '../src/services/walletPaymentCode';
import {runSiliconFlowChat} from '../src/services/siliconFlowChat';

const installed = {微信:['com.tencent.mm'], 支付宝:['com.eg.android.AlipayGphone']};
const listApps = jest.fn();
const show = jest.fn();
const cancel = jest.fn();
const originals = {SpurPhoneActions: NativeModules.SpurPhoneActions, SpurDevices: NativeModules.SpurDevices, SpurMcpHttp: NativeModules.SpurMcpHttp};
const user = (content: string): ChatMessage => ({role:'user', content});
const fresh = () => new AbortController().signal;
const typed = (messages: ChatMessage[]) => runChatTask(messages, '', fresh(), undefined, 'composer').then(r => r.response);
let take: RingAssistantTurn | undefined;
function press(text: string) {
  take = new RingAssistantTurn(Date.now());
  return take.run(text, fresh());
}
beforeEach(async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'));
  listApps.mockReset().mockResolvedValue(installed);
  show.mockReset().mockImplementation(async wallet => ({wallet, status:'requested', reason:'menu_requested'}));
  cancel.mockReset();
  NativeModules.SpurDevices = {launchableAppPackages:listApps};
  NativeModules.SpurPhoneActions = {showPaymentCode:show, cancelPaymentCode:cancel, openApp:jest.fn(), openInstalledApp:jest.fn()};
  await setRingPhoneControlEnabled(true);
});
afterEach(() => {
  take?.cancel();
  Object.assign(NativeModules, originals);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

test.each([
  ['打开微信付款码', 'wechat'], ['微信，打开付款码。', 'wechat'], ['在微信里面打开我的付款码', 'wechat'],
  ['帮我把支付宝的付款码打开吧', 'alipay'], ['打开付款码，用支付宝', 'alipay'], ['支付寶付款碼', 'alipay'],
  ['出示微信收付款码', 'wechat'], ['Show my WeChat payment QR code.', 'wechat'],
  ["Open Alipay’s payment code", 'alipay'], ['Please show the payment code in Alipay', 'alipay'],
  ['WeChat pay code', 'wechat'],
  ['打开微信然后打开付款码', 'wechat'], ['进微信打开付款码', 'wechat'],
  ['Open WeChat and show my payment code', 'wechat'], ['Go into Alipay and open the payment code', 'alipay'],
])('%s requests the named wallet locally from the typed composer', async (text, wallet) => {
  const answer = await typed([user(text)]);
  expect(answer).toMatch(/已请求|Asked/);
  expect(show).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledWith(wallet, expect.stringMatching(/^wallet-/));
  expect(listApps).not.toHaveBeenCalled();
  expect(NativeModules.SpurPhoneActions.openApp).not.toHaveBeenCalled();
});

test.each(['ring','composer'])('wallet choice preserves the original request in %s, without a model or app-only launch', async origin => {
  const original = user('付款码');
  const question = origin === 'ring' ? await press(original.content) : await typed([original]);
  expect(question).toMatch(/微信.*支付宝/);
  expect(show).not.toHaveBeenCalled();
  const result = origin === 'ring' ? await press('就用支付宝吧') :
    await typed([original, {role:'assistant', content:question!}, user('就用支付宝吧')]);
  expect(result).toMatch(/已请求支付宝/);
  expect(show).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledWith('alipay', expect.any(String));
  expect(NativeModules.SpurPhoneActions.openInstalledApp).not.toHaveBeenCalled();
  if (origin === 'ring') expect(await take!.run('就用支付宝吧', fresh())).toBeNull();
});

test('an anonymous request uses a single official installation; a lookalike label cannot select it', async () => {
  listApps.mockResolvedValueOnce({WeChat:['example.fake'], 支付:['com.eg.android.AlipayGphone']});
  await press('打开付款码');
  expect(show).toHaveBeenCalledWith('alipay', expect.any(String));
  listApps.mockResolvedValueOnce({微信:['example.fake']});
  expect(await typed([user('付款码')])).toContain('未找到');
  expect(show).toHaveBeenCalledTimes(1);
});

test.each(['打开微信或者支付宝的付款码', 'Show my payment code in Alipay or WeChat'])('an explicit choice between wallets asks before acting: %s', async text => {
  const foreground = jest.fn(async () => 'alipay');
  NativeModules.SpurPhoneActions.foregroundPaymentWallet = foreground;
  listApps.mockResolvedValue({支付宝:installed.支付宝});
  const question = await typed([user(text)]);
  expect(question).toMatch(/[?？]$/);
  expect(show).not.toHaveBeenCalled();
  expect(foreground).not.toHaveBeenCalled();
  await typed([user(text),{role:'assistant',content:question},user('WeChat')]);
  expect(show).toHaveBeenCalledWith('wechat',expect.any(String));
});

test.each([['打开微信','wechat'], ['打开支付宝','alipay']])('after the first ring press says %s, the next press uses the verified foreground wallet', async (opening, wallet) => {
  const phone = NativeModules.SpurPhoneActions;
  let visible: string | null = null;
  phone.openApp.mockImplementation(async (app: string) => { visible = app; return 'Opened.'; });
  phone.openInstalledApp.mockImplementation(async (pkg: string) => {
    if (pkg === installed.支付宝[0]) visible = 'alipay';
    return 'Opened.';
  });
  phone.foregroundPaymentWallet = jest.fn(async () => visible);
  expect(await press(opening)).toBe('Opened.');
  expect(await press('打开付款码')).toContain('已请求');
  expect(show).toHaveBeenCalledWith(wallet,expect.any(String));
});

test.each([null, 'unknown.package', 'error'])('unverified foreground %s asks for a choice without launching a wallet', async response => {
  NativeModules.SpurPhoneActions.foregroundPaymentWallet = async () => {
    if (response === 'error') throw new Error('Window inaccessible');
    return response;
  };
  expect(await typed([user('打开付款码')])).toMatch(/微信.*支付宝/);
  expect(show).not.toHaveBeenCalled();
});

test('cancelling during the foreground lookup prevents a delayed wallet launch', async () => {
  let started!: () => void;
  let finish!: (wallet: string) => void;
  const lookup = new Promise<void>(resolve => { started = resolve; });
  NativeModules.SpurPhoneActions.foregroundPaymentWallet = () => new Promise(resolve => { finish = resolve; started(); });
  const first = press('打开付款码');
  await lookup;
  take!.cancel();
  finish('wechat');
  expect(await first).toBeNull();
  expect(show).not.toHaveBeenCalled();
});

test('cancel and disabled ring settings clear the pending choice; unrelated chat history cannot supply it', async () => {
  const text = 'Open my payment code';
  const question = await press(text);
  expect(await press('Cancel')).toBe('Cancelled.');
  await press(text);
  await setRingPhoneControlEnabled(false);
  expect(await press('Alipay')).toBeNull();
  expect(await runWalletCode([user('buy tea'), {role:'assistant',content:question!}, user('WeChat')], fresh())).toBeNull();
  expect(show).not.toHaveBeenCalled();
});

test.each(['收款码', '帮我打开支付宝 出行码', '打开支付宝的乘车码', '打开支付宝会员码', '帮我打开微信收款码', '支付给朋友', '向他转账', 'send my WeChat payment code',
  'Open the Alipay receive code', 'Scan a WeChat payment code', '打开微信付款码是他说的', '“打开微信付款码”',
  '把打开微信付款码记在笔记里', 'Show a picture of a WeChat payment code', 'Show my PayPal payment barcode',
  '告诉我怎么打开微信付款码', '微信支付验证码', 'Please show the Alipay checkout receipt',
  'Open WeChat and show my payment code and send it', '先打开微信转账然后打开付款码'])(
  'this payer-code shortcut does not claim %s', async text => {
    expect(await runWalletCode([user(text)], fresh())).toBeNull();
    expect(walletCodeTool(text)).toBeUndefined();
    expect(show).not.toHaveBeenCalled();
    expect(listApps).not.toHaveBeenCalled();
  });

test('only native handoff outcomes determine what Spur says', async () => {
  show.mockResolvedValueOnce({wallet:'wechat',status:'manual',reason:'accessibility_needed'});
  expect(await press('微信付款码')).toContain('无障碍');
  show.mockResolvedValueOnce({wallet:'alipay',status:'manual',reason:'menu_unavailable'});
  expect(await typed([user('支付宝付款码')])).toContain('手动');
  show.mockRejectedValueOnce(new Error('WeChat is not installed.'));
  expect(await typed([user('WeChat payment code')])).toBe('WeChat is not installed.');
});

test.each([
  ['protected', 'any verification or checkout prompt', '如有验证'], ['unrecognized','couldn’t identify the next step','未识别出下一步'],
  ['ambiguous','Several controls matched','有多个控件'], ['tree_limit', 'too many controls','控件较多'], ['left_wallet','foreground app changed','前台应用'],
  ['tap_declined','declined the tap','未接受点击'], ['screen_changed','screen changed','页面已切换'],
])('native handoff reason %s reaches both locales', async (reason, en, zh) => {
  show.mockResolvedValue({wallet:'wechat',status:'manual', reason});
  expect(await typed([user('WeChat payment code')])).toContain(en);
  expect(await typed([user('微信付款码')])).toContain(zh);
});

test.each([
  ['wechat_home_unrecognized', 'chat list', '返回微信的聊天列表'],
  ['wechat_home_controls', 'couldn’t use + or Me', '未找到可点的「+」或「我」'],
  ['wechat_menu_unrecognized', 'tapped +', '已点「+」'],
  ['wechat_services_unrecognized', 'Me → Services → Money', '「我」→「服务」→「收付款」'],
  ['wechat_payer_entry_unrecognized', 'tapped Services', '已点「服务」'],
])('WeChat navigation reports the verified stage %s for ring and composer', async (reason, en, zh) => {
  show.mockResolvedValue({wallet:'wechat',status:'manual',reason});
  expect(await typed([user('WeChat payment code')])).toContain(en);
  expect(await press('微信付款码')).toContain(zh);
  expect(show).toHaveBeenCalledTimes(2);
});

test.each(['unrecognized','ambiguous'])('Alipay %s feedback offers its own manual route in both languages', async reason => {
  show.mockResolvedValue({wallet:'alipay',status:'manual',reason});
  const english = await typed([user('Alipay payment code')]);
  const chinese = await press('支付宝付款码');
  expect(english).toContain('Alipay Home, tap Pay/Receive');
  expect(chinese).toContain('支付宝首页的「收付款」');
  expect(english.includes('Several controls')).toBe(reason === 'ambiguous');
  expect(chinese!.includes('多个控件')).toBe(reason === 'ambiguous');
});

test('a new physical take cancels pending native navigation using its own request ID', async () => {
  let started!: () => void;
  let finish!: (value: unknown) => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  show.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; started(); }));
  const first = press('打开微信付款码');
  await pending;
  const id = show.mock.calls[0][1];
  take = new RingAssistantTurn(Date.now());
  expect(cancel).toHaveBeenCalledWith(id);
  finish({wallet:'wechat',status:'requested',reason:'shortcut_requested'});
  expect(await first).toBeNull();
});

test('the semantic tool is tied to the wallet actually named in a display request', async () => {
  const tool = walletCodeTool('Please bring up the barcode the cashier needs in my Alipay wallet');
  expect(tool).toBeDefined();
  await expect(tool!.run({wallet:'wechat'}, fresh())).rejects.toThrow(/empty arguments/);
  expect(show).not.toHaveBeenCalled();
  expect(await tool!.run({}, fresh())).toMatch(/Asked Alipay/);
  expect(show).toHaveBeenCalledWith('alipay',expect.any(String));
});

test('a model-selected wallet handoff ends the turn; a referenced note cannot grant the model that tool', async () => {
  const spoken = 'Please bring up the barcode the cashier needs in my Alipay wallet';
  const request = jest.fn()
    .mockResolvedValueOnce({status:200, body:JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[
      {id:'one',type:'function',function:{name:'phone_show_payment_code',arguments:'{}'}},
      {id:'two',type:'function',function:{name:'phone_show_payment_code',arguments:'{}'}},
    ]}}]})})
    .mockResolvedValueOnce({status:200,body:JSON.stringify({choices:[{message:{role:'assistant',content:'Summary'}}]})});
  NativeModules.SpurMcpHttp = {request,cancel:jest.fn()};
  const config = {apiKey:'test',model:'fixture',signal:fresh(),requestId:'test',allowActions:true,actionOrigin:'composer' as const};
  const first = await runSiliconFlowChat({...config,messages:[user(spoken)],notes:''});
  expect(first.response).toMatch(/Asked Alipay/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledTimes(1);
  await runSiliconFlowChat({...config,messages:[user('Summarize this note')],notes:spoken});
  const toolNames = JSON.parse(request.mock.calls[1][4]).tools.map((tool: {function:{name:string}}) => tool.function.name);
  expect(toolNames).not.toContain('phone_show_payment_code');
  expect(show).toHaveBeenCalledTimes(1);
});
