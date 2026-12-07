import {
  phoneWorkflowFingerprints, safeWorkflowLabel,
  type PhoneWorkflow, type PhoneWorkflowStep,
} from './phoneWorkflowMemory';

type Row = {id: string; role: string; label: string; actions: string[]; heading?: boolean};
type Observation = {rows: Row[]; signature: string; goals: Set<string>};

function row(value: unknown): value is Row {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Row>;
  return typeof item.id === 'string' && typeof item.label === 'string' && typeof item.role === 'string' &&
    Array.isArray(item.actions) && item.actions.every(action => typeof action === 'string');
}

const compact = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s，。！？、,!.?]/g, '');
const selector = (item: Row) => JSON.stringify([item.role, item.label.normalize('NFKC').trim()]);
const submission = /^(?:(?:send|submit|delete|remove|confirm|allow|approve|accept|publish|uninstall)(?:\s|$)|(?:buy now|pay now|place order|send money|book now|save changes|sign out)\b|(?:發送|发送|提交|刪除|删除|移除|立即购|立即購|确认|確認|允许|允許|同意|支付订单|立即支付|立即付款|立即下单|立即下單|發佈|卸载|卸載|退出登录))/i;
const privateOrWriting = /\b(?:contacts?|people|messages?|chats?|email|recipient|password|passcode|otp|pin|verification|account number|card number|reply|compose|draft|send|write)\b|联系人|聯絡人|通讯录|通訊錄|好友|聊天|消息|訊息|邮箱|郵箱|收件人|密码|密碼|验证码|驗證碼|卡号|卡號|身份证|身分證|回复|回覆|发送|發送|撰写|撰寫/i;

function eligible(item: Row, action: string): boolean {
  const label = item.label.trim();
  if (!label || !item.actions.includes(action) || submission.test(label)) return false;
  if (!item.actions.includes('enter_text')) return true;
  if (action !== 'tap' && action !== 'enter_text') return false;
  return /^(?:EditText|SearchView|AutoCompleteTextView|TextInputEditText)$/i.test(item.role) &&
    /^(?:search\b|find\b|搜[索尋寻]|查[找詢询])/i.test(label) && !privateOrWriting.test(label);
}

function queryFromRequest(value: string, request: string): boolean {
  if (value.length < 2 || value.length > 120 || value !== value.trim() || /[\r\n@]|\d(?:[\s-]*\d){5}|:\/\//.test(value)) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = '[^a-zA-Z0-9_]';
  const left = /^\w/.test(value) ? '(?:^|' + boundary + ')' : '';
  const right = /\w$/.test(value) ? '(?:$|' + boundary + ')' : '';
  return new RegExp(left + escaped + right).test(request);
}

// Only a literal navigation destination can be verified automatically by a page heading.
// More complex requests can still be learned when the person confirms the result.
function namesDestination(request: string, app: string, heading: string): boolean {
  const title = compact(heading);
  if (title.length < 2 || title === compact(app)) return false;
  const task = compact(request).replace(/^(?:(?:hey)?spur|please|helpme|canyou|couldyou|请|請|帮我|幫我|麻烦|麻煩)+/, '');
  const appName = compact(app);
  return ['open', 'show', 'goto', '打开', '打開', '显示', '顯示', '出示', '进入', '進入'].some(verb => {
    if (!task.startsWith(verb)) return false;
    const target = task.slice(verb.length);
    return target === title || (appName && [appName + title, appName + '的' + title, appName + '里的' + title,
      title + 'in' + appName, title + 'on' + appName].includes(target));
  });
}

/** A single live task. Only HMACs, package, actions and explicitly public labels leave this trace. */
export class PhoneWorkflowTrace {
  private valid = true;
  private pkg = '';
  private app = '';
  private steps: PhoneWorkflowStep[] = [];
  private current?: Observation;
  private before?: Observation;
  private goal?: string;
  private verified = false;
  private diverged = false;
  private missingStep = false;

  constructor(private request: string, private saved?: PhoneWorkflow) {}

  get stale() { return this.diverged || this.missingStep; }
  get handedOffPrivately() { return this.valid && this.steps.length > 0 && this.goal === 'private-handoff'; }

  invalidate() { this.valid = false; this.current = this.before = undefined; }

  open(pkg: string, app: string, verified: boolean) {
    if (!verified || this.pkg) { this.invalidate(); return; }
    this.pkg = pkg;
    this.app = app;
    if (this.saved && this.saved.packageName !== pkg) this.diverged = true;
  }

  private async fingerprints(values: string[]) {
    try {
      const hashes = await phoneWorkflowFingerprints(values);
      if (hashes.length === values.length) return hashes;
    } catch { /* Local memory availability never determines whether a phone action can run. */ }
    this.invalidate();
    return [];
  }

  async screen(value: unknown): Promise<unknown> {
    if (!this.valid) return value;
    const screen = value as {packageName?: unknown; elements?: unknown; reviewOnly?: unknown; truncated?: unknown} | null;
    if (!this.pkg || screen?.packageName !== this.pkg || screen.reviewOnly || !Array.isArray(screen.elements) ||
        !screen.elements.every(row)) {
      this.invalidate();
      return value;
    }
    const rows: Row[] = screen.elements;
    const goals = new Set(rows.filter(item => item.heading === true && !item.actions.length &&
      namesDestination(this.request, this.app, item.label)).map(selector));
    const signature = JSON.stringify(rows.map(item => [item.role, item.label, item.actions, item.heading === true]));
    this.current = {rows, signature, goals};
    if (this.before) {
      this.goal = undefined;
      this.verified = false;
      if (this.before.signature !== signature && rows.length) {
        const title = this.steps[this.steps.length - 1]?.action !== 'enter_text' &&
          [...goals].find(key => !this.before!.goals.has(key));
        this.goal = title || 'user-confirmed-arrival';
        this.verified = !!title;
      }
    }
    const next = this.saved?.steps[this.steps.length];
    if (!next || this.diverged) return value;
    const candidates = rows.filter(item => eligible(item, next.action) &&
      (!item.actions.includes('enter_text') || !this.privateSearch(rows)));
    const keys = candidates.length ? await this.fingerprints(candidates.map(selector)) : [];
    if (!this.valid) return value;
    const matches = candidates.filter((_, index) => keys[index] === next.selector);
    this.missingStep = matches.length > 1 || (!screen.truncated && candidates.length > 0 && !matches.length);
    if (matches.length !== 1) return value;
    return {...screen, workflowNext: {action: next.action, element: matches[0].id,
      ...(next.action === 'enter_text' && {valueFrom:'current user request'})}};
  }

  private privateSearch(rows: Row[]): boolean {
    return privateOrWriting.test(this.request) || privateOrWriting.test(this.app) ||
      /(?:contacts|messaging|mail)(?:\.|$)/i.test(this.pkg) ||
      rows.some(item => (item.heading || item.actions.includes('enter_text')) && privateOrWriting.test(item.label));
  }

  async action(id: string, action: string, value = '') {
    if (!this.valid) return;
    const screen = this.current;
    this.current = undefined; // Native element IDs are single-use.
    if (!screen || this.steps.length >= 12 || (action !== 'tap' && action !== 'handoff' &&
        action !== 'forward' && action !== 'backward' && action !== 'enter_text')) { this.invalidate(); return; }
    if (action === 'enter_text' && (this.privateSearch(screen.rows) || !queryFromRequest(value, this.request))) {
      this.invalidate();
      return;
    }
    const item = screen.rows.find(found => found.id === id);
    if (!item || !eligible(item, action) || (item.actions.includes('enter_text') && this.privateSearch(screen.rows))) {
      this.invalidate();
      return;
    }
    const key = selector(item);
    if (screen.rows.filter(other => eligible(other, action) && selector(other) === key).length !== 1) {
      this.invalidate();
      return;
    }
    const [fingerprint] = await this.fingerprints([key]);
    if (!fingerprint) return;
    const expected = this.saved?.steps[this.steps.length];
    if (this.saved && (expected?.action !== action || expected.selector !== fingerprint)) this.diverged = true;
    const label = safeWorkflowLabel(item.label);
    this.steps.push({action, selector: fingerprint, ...(label && {label})});
    this.before = screen;
    this.goal = action === 'handoff' ? 'private-handoff' : undefined;
    this.verified = false;
    this.missingStep = false;
  }

  privateScreen() {
    this.current = undefined;
    if (this.steps.length) {
      this.goal = 'private-handoff';
      this.verified = false;
    }
  }

  async result(): Promise<{workflow: PhoneWorkflow; verified: boolean} | undefined> {
    if (!this.valid || !this.steps.length || !this.goal) return;
    const [goal] = await this.fingerprints([this.goal]);
    if (!goal) return;
    if (this.saved && this.verified && this.saved.goal !== goal) this.diverged = true;
    return {workflow: {packageName: this.pkg, steps: [...this.steps], goal}, verified: this.verified};
  }
}
