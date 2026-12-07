import { NativeModules, Platform } from 'react-native';
import type { VoiceCommandDebug } from './voiceCommandSessions';
import { safeWorkflowLabel } from './phoneWorkflowMemory';
import { installedAppsForUtterance, type InstalledApp, type LaunchableAppPackages } from './installedAppNames';

type App = 'wechat' | 'amap';
type Action =
  | { kind: 'open'; app: App }
  | { kind: 'openInstalled'; target: InstalledApp }
  | { kind: 'search'; query: string }
  | { kind: 'tap' | 'insert'; app?: App; value: string };

interface PhoneActions {
  openApp(app: App): Promise<string>;
  openInstalledApp(packageName: string, label: string | null): Promise<string>;
  searchAmap(query: string): Promise<string>;
  activeApp(): Promise<App | null>;
  tap(app: App, label: string): Promise<string>;
  insertText(app: App, text: string): Promise<string>;
}

const appName = '(?:WeChat|Weixin|微信|Amap|Gaode(?: Maps?)?|高德(?:地图|地圖)?)';
const launchVerb = '^(?:(?:open|launch|switch to)(?=[\\s,:，：。])|打开|打開|启动|啟動|切换到|切換到)[\\s,:，：。]*';
const open = new RegExp(launchVerb + '(' + appName + ')[.!。！]?$', 'i');
const openInstalled = new RegExp(launchVerb + '(.+)$', 'i');
const appPrefix = new RegExp('^(?:(?:in|on)\\s+|在)(' + appName + ')(?:中|里|裡)?[\\s,:，：]*', 'i');
const appSuffix = new RegExp('(?:\\s+(?:in|into|on)\\s+|[，,]?\\s*在)(' + appName + ')(?:中|里|裡)?[.!。！]?$', 'i');
const searchApp = /^(?:(?:search(?:\s+on)?|use)\s+(?:amap|gaode(?: maps?)?)\s+(?:to search for|to find|for)\s+|(?:用|使用|打开|打開)?高德(?:地图|地圖)?(?:搜索|搜尋|查找|搜一下|搜))(.+)$/is;
const search = /^(?:find\s+|search\s+(?:for\s+)?|look\s+up\s+|搜索|搜尋|查找|搜一下|搜)(.+)$/is;
const insert = /^(?:type\b|insert\b|enter\b|输入|輸入|键入|鍵入)[\s:：]*(.+)$/is;
const tap = /^(?:tap\b(?:\s+on\b)?|click\b(?:\s+on\b)?|press\b|点击|點擊|点一下|點一下|点按|點按)[\s:：]*(.+)$/is;
const nextAction = /(?:\s*[,，;；]\s*(?:(?:and\s+)?then\s+|and\s+|然后|然後)?|\s+(?:and then|then|and)\s+|\s*(?:然后|然後|并且|並且|再)\s*)(?=(?:tap|press|click|type|enter|insert|find|search|open|launch)\b|点击|點擊|点按|點按|输入|輸入|搜索|搜尋|打开|打開)/i;
const editable = /^(?:(?:the\s+)?(?:(?:chat|message|text|input)\s+(?:box|field)|chat input|text ?box)|(?:消息|訊息|聊天|文本|文字)?(?:输入框|輸入框))$/i;

function resolveName(name: string): App {
  return /^(wechat|weixin|微信)$/i.test(name) ? 'wechat' : 'amap';
}

function unquote(value: string) {
  const text = value.trim();
  const enclosed = /^(?:"([\s\S]*)"|'([\s\S]*)'|“([\s\S]*)”|「([\s\S]*)」|‘([\s\S]*)’)[.!。！]?$/.exec(text);
  return enclosed ? enclosed.slice(1).find(group => group !== undefined)! : text;
}

function parseAction(text: string, scope?: App): Action | undefined {
  const launch = open.exec(text);
  if (launch) return { kind: 'open', app: resolveName(launch[1]) };
  const directSearch = searchApp.exec(text);
  if (directSearch) return { kind: 'search', query: unquote(directSearch[1]) };
  // "Type in WeChat: ..." puts the app before the literal dictation.
  const literal = insert.exec(text)?.[1];
  const target = !scope && literal ? appPrefix.exec(literal) : null;
  if (target && literal) return { kind: 'insert', app: resolveName(target[1]),
    value: unquote(literal.slice(target[0].length)) };
  const suffix = scope ? null : appSuffix.exec(text);
  const app = suffix ? resolveName(suffix[1]) : scope;
  const instruction = suffix ? text.slice(0, suffix.index).trim() : text;
  const lookup = search.exec(instruction);
  if (lookup && app === 'amap') return { kind: 'search', query: unquote(lookup[1]) };
  const draft = insert.exec(instruction);
  if (draft) return { kind: 'insert', app, value: unquote(draft[1]) };
  const control = tap.exec(instruction);
  if (!control) return undefined;
  const spoken = control[1].replace(/[.!。！]$/, '');
  const button = /^(?:the\s+)?(.+?)\s+button$/i.exec(spoken);
  const label = unquote(button ? button[1] : spoken);
  return { kind: 'tap', app, value: editable.test(label) ? '@editable' : label };
}

type AppRequest = { name: string; bare: boolean };

function commands(transcript: string): Action[] | AppRequest | undefined {
  let remaining = transcript.trim()
    .replace(/^(?:hey\s+)?spur\b[\s,:，：]*/i, '')
    .replace(/^(?:please\s+|请|請|帮我|幫我)/i, '').trim();
  const prefix = appPrefix.exec(remaining);
  let scope = prefix ? resolveName(prefix[1]) : undefined;
  if (prefix) remaining = remaining.slice(prefix[0].length);
  const actions: Action[] = [];
  while (remaining && actions.length < 5) {
    // A draft or search consumes the rest verbatim, including words like "then tap Send".
    const separator = insert.test(remaining) || search.test(remaining) || searchApp.test(remaining)
      ? null : nextAction.exec(remaining);
    const segment = (separator ? remaining.slice(0, separator.index) : remaining).trim();
    const action = parseAction(segment, scope);
    if (!action && !separator && !prefix && !actions.length) {
      // Only a standalone launch can target an arbitrary app. In-app controls have their own scope.
      const name = openInstalled.exec(segment)?.[1].trim();
      if (name) return { name: unquote(name), bare: false };
      if (segment === transcript.trim() && segment.length <= 256 &&
          !/^["'“‘「『]/.test(segment) && !/[\r\n]/.test(segment)) {
        return { name: segment, bare: true };
      }
    }
    if (!action || ('value' in action && !action.value.trim()) ||
      (action.kind === 'search' && !action.query.trim())) return undefined;
    actions.push(action);
    if (!separator) return actions;
    if (action.kind === 'search') scope = 'amap';
    else if ('app' in action && action.app) scope = action.app;
    remaining = remaining.slice(separator.index + separator[0].length);
  }
  return undefined;
}

let executing = false;

function describeAction(action: Action, foreground?: App): string {
  switch (action.kind) {
    case 'openInstalled': return 'Launch ' + action.target.packageName;
    case 'open': return 'Open ' + action.app;
    case 'search': return 'Search in Amap';
    case 'tap': return 'Tap ' + (action.value === '@editable' ? 'text field' : safeWorkflowLabel(action.value) ?? 'a visible control') + ' in ' + foreground;
    case 'insert': return 'Insert ' + action.value.length + ' characters in ' + foreground;
  }
}

function actionFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/accessibility|ring controls disconnected/i.test(message)) return 'Android accessibility controls are unavailable.';
  if (/unlock/i.test(message)) return 'The phone needs to be unlocked.';
  if (/editable field/i.test(message)) return 'Could not find an editable field.';
  if (/visible control/i.test(message)) return 'Could not match the requested control on screen.';
  if (/foreground|visible for this command/i.test(message)) return 'The expected app was not in the foreground.';
  return 'Android could not complete the requested action.';
}

/** Runs only directly supplied commands. Transcripts used as notes or model context do not enter here. */
export async function runPhoneCommand(
  transcript: string, signal?: AbortSignal, origin: 'ring' | 'composer' = 'ring',
  debug?: VoiceCommandDebug,
): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  let actions = commands(transcript);
  if (!actions) return null;
  const native = NativeModules.SpurPhoneActions as PhoneActions | undefined;
  if (!Array.isArray(actions)) {
    const { bare, name } = actions;
    const devices = NativeModules.SpurDevices as
      { launchableAppPackages(): Promise<LaunchableAppPackages> } | undefined;
    if (!native?.openInstalledApp || !devices?.launchableAppPackages) {
      if (!bare && origin === 'ring') debug?.({title:'Installed-app launching unavailable', route:'Phone shortcut', outcome:'failed'});
      return bare || origin === 'composer' ? null : 'Install the Spur Android update with installed-app launching.';
    }
    if (signal?.aborted) return 'Phone command stopped.';
    let matches: InstalledApp[];
    try {
      matches = installedAppsForUtterance(name, await devices.launchableAppPackages());
    } catch (error) {
      if (bare) return null;
      debug?.({title:'Could not list installed apps', route:'Phone shortcut', outcome:'failed'});
      return error instanceof Error ? error.message : 'Spur could not read the installed apps.';
    }
    if (signal?.aborted) return 'Phone command stopped.';
    if (!matches.length) return null;
    if (matches.length > 1) {
      debug?.({title:'Multiple apps matched', detail:matches.length + ' installed apps match the spoken name.', route:'Phone shortcut', outcome:'needs_input'});
      const choices = matches.map(match => `“open ${match.packageName}”`).join(' or ');
      return `More than one installed app matches “${name}”. Type ${choices} to choose.`;
    }
    actions = [{kind: 'openInstalled', target: matches[0]}];
  }
  if (!native || executing) {
    debug?.({title:native ? 'Another phone command is running' : 'Phone controls unavailable', route:'Phone shortcut', outcome:'failed'});
    return native ? 'Another phone command is running. Try again when it finishes.' : 'Install the Spur Android update with phone controls.';
  }
  executing = true;
  const results: string[] = [];
  try {
    for (const action of actions) {
      if (signal?.aborted) break;
      const startedAt = Date.now();
      const begin = (foreground?: App) => debug?.({title:'Running phone shortcut', detail:describeAction(action, foreground), route:'Phone shortcut'});
      if (action.kind === 'openInstalled') {
        begin();
        results.push(await native.openInstalledApp(action.target.packageName, action.target.label));
      } else if (action.kind === 'open') {
        begin();
        results.push(await native.openApp(action.app));
      } else if (action.kind === 'search') {
        begin();
        results.push(await native.searchAmap(action.query));
      }
      else {
        const app = action.app ?? await native.activeApp();
        if (signal?.aborted) break;
        if (!app && actions.length === 1) return null;
        if (!app) throw new Error('Name the app in the command, or enable Spur phone controls and bring WeChat or Amap to the foreground.');
        begin(app);
        results.push(action.kind === 'tap'
          ? await native.tap(app, action.value)
          : await native.insertText(app, action.value));
      }
      const requested = results[results.length - 1]?.startsWith('Asked ');
      const lastAction = action === actions[actions.length - 1];
      debug?.({title:requested ? 'Android accepted the request' : 'Android returned an action receipt',
        durationMs:Date.now() - startedAt, outcome:requested && lastAction ? 'handed_off' : undefined});
    }
  } catch (error) {
    debug?.({title:'Phone shortcut failed', detail:actionFailure(error), route:'Phone shortcut', outcome:'failed'});
    results.push(error instanceof Error ? error.message : 'Spur could not complete this action.');
  } finally {
    executing = false;
  }
  return results.join(' ') || 'Phone command stopped.';
}
