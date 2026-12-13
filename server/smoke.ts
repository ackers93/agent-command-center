import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { SmokeResult } from '../src/smoke-plan.ts';
import type { SmokePlan, SmokeStep } from './smoke-plan.ts';

const keyCodes = { Enter: 13, Escape: 27, Tab: 9, ArrowLeft: 37, ArrowRight: 39,
  ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, Space: 32 };

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function smokeTest(plan: SmokePlan): Promise<SmokeResult> {
  const profile = await mkdtemp(join(tmpdir(), 'village-smoke-'));
  const browser = spawn(process.env.VILLAGE_CHROME ?? chrome,
    ['--headless', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-extensions', `--user-data-dir=${profile}`],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const input = browser.stdio[3] as Writable;
  const output = browser.stdio[4] as Readable;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let id = 0;
  let buffer = '';
  let failure: Error | undefined;
  function fail(error: Error) {
    failure ??= error;
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }
  const closed = new Promise<void>(resolve => browser.once('close', () => {
    fail(new Error('Chrome closed during the smoke test.'));
    resolve();
  }));
  browser.on('error', error => fail(new Error((error as NodeJS.ErrnoException).code === 'ENOENT'
    ? 'Install Google Chrome or set VILLAGE_CHROME to a Chromium executable.' : error.message)));
  input.on('error', fail);
  output.on('error', fail);
  output.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  const timeout = setTimeout(() => fail(new Error('The smoke test exceeded 60 seconds.')), 60_000);
  function send(method: string, params = {}, sessionId?: string): Promise<any> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  let passed = false;
  let detail = '';
  let screenshot: string | undefined;
  const steps: SmokeResult['steps'] = [];
  try {
    await send('Browser.getVersion');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method: string, params?: object) => send(method, params, sessionId);
    const evaluate = async (expression: string) => {
      const response = await page('Runtime.evaluate', { expression, returnByValue: true });
      if (response.exceptionDetails) throw new Error('The page check could not run.');
      return response.result.value;
    };
    const origin = new URL(plan.url).origin;
    async function inspect(step: SmokeStep, prepare = false) {
      return evaluate(`(() => {
        if (location.origin !== ${JSON.stringify(origin)}) return { away: true };
        const element = document.querySelector(${JSON.stringify(step.selector)});
        const visible = Boolean(element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          element.getBoundingClientRect().width && element.getBoundingClientRect().height);
        const enabled = visible && !element.matches(':disabled,[aria-disabled="true"]');
        const editable = enabled && !element.readOnly &&
          (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement &&
           ['text','search','email','tel','url','password','number'].includes(element.type) || element.isContentEditable);
        const action = ${JSON.stringify(step.action)};
        let point;
        let focused = false;
        if (${prepare} && enabled) {
          element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          if (action === 'click') {
            const { x, y, width, height } = element.getBoundingClientRect();
            const left = Math.max(0, x), right = Math.min(innerWidth, x + width);
            const top = Math.max(0, y), bottom = Math.min(innerHeight, y + height);
            const px = (left + right) / 2, py = (top + bottom) / 2;
            if (left < right && top < bottom && element.contains(document.elementFromPoint(px, py))) {
              point = { x: px, y: py };
            }
          } else if (action === 'press' || action === 'fill' && editable) {
            element.focus();
            focused = document.activeElement === element;
            if (action === 'fill' && focused) {
              if (element.isContentEditable) {
                const selection = getSelection();
                selection.selectAllChildren(element);
              } else element.select();
            }
          }
        }
        return { visible, enabled, editable, point, focused, text: element?.innerText,
          value: element?.value, attribute: element?.getAttribute(${JSON.stringify('name' in step ? step.name : '')}) };
      })()`);
    }

    async function perform(step: SmokeStep) {
      const deadline = Date.now() + 5000;
      const prepare = ['click', 'press', 'fill'].includes(step.action);
      do {
        const state = await inspect(step, prepare);
        if (state.away) {
          const location = await evaluate('location.href');
          if (location !== 'about:blank') throw new Error('The page left the target origin.');
        } else {
          switch (step.action) {
            case 'visible': if (state.visible) return; break;
            case 'hidden': if (!state.visible) return; break;
            case 'enabled': if (state.enabled) return; break;
            case 'text': if (state.visible && state.text?.includes(step.contains)) return; break;
            case 'value': if (state.visible && state.value === step.equals) return; break;
            case 'attribute': if (state.visible && state.attribute === step.equals) return; break;
            case 'fill':
              if (state.focused && state.editable) {
                if (step.text) await page('Input.insertText', { text: step.text });
                else {
                  await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
                  await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
                }
                return;
              }
              break;
            case 'press':
              if (state.focused) {
                const key = step.key === 'Space' ? ' ' : step.key;
                const keyEvent = { key, code: step.key, windowsVirtualKeyCode: keyCodes[step.key] };
                await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...keyEvent });
                await page('Input.dispatchKeyEvent', { type: 'keyUp', ...keyEvent });
                return;
              }
              break;
            case 'click':
              if (state.point) {
                const mouse = { ...state.point, button: 'left', clickCount: 1 };
                await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
                await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
                return;
              }
              break;
          }
        }
        await delay(100);
      } while (Date.now() < deadline);
      throw new Error(`Timed out waiting for ${step.action} on ${step.selector}.`);
    }

    try {
      await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const navigation = await page('Page.navigate', { url: plan.url });
      if (navigation.errorText) throw new Error(navigation.errorText);
      for (const step of plan.steps) {
        try {
          await perform(step);
          steps.push({ action: step.action, selector: step.selector, passed: true });
        } catch (error) {
          steps.push({ action: step.action, selector: step.selector, passed: false, detail: (error as Error).message });
          throw error;
        }
      }
      passed = true;
      detail = `${steps.length} of ${plan.steps.length} steps passed.`;
    } catch (error) {
      detail = (error as Error).message;
    }
    try {
      await page('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true });
      screenshot = (await page('Page.captureScreenshot', { format: 'jpeg', quality: 80 })).data;
    } catch (error) {
      passed = false;
      detail += ` Screenshot failed. ${(error as Error).message}`;
    }
  } catch (error) {
    detail = (error as Error).message;
  } finally {
    clearTimeout(timeout);
    const forceClose = setTimeout(() => browser.kill('SIGKILL'), 2000);
    if (failure) browser.kill('SIGTERM');
    else void send('Browser.close').catch(() => {});
    await closed;
    clearTimeout(forceClose);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
  return { passed, detail, steps, screenshot };
}
