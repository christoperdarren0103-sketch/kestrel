import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  KestrelError,
  resolveUserPath,
  displayPath,
  atomicWrite,
  relativeTime,
} from './paths.js';
import {
  resolveSettings,
  settingsIssue,
  saveConfig,
  setConfigValue,
  getConfigValue,
  normalizeConfig,
  CONFIG_HELP,
  TOOL_NAMES,
} from './config.js';
import { PROVIDER_ORDER, listProviders } from './presets.js';
import { Painter } from './theme.js';
import { ProviderError, isAbortError } from './providers/http.js';
import { createProvider } from './providers/index.js';
import { Agent } from './agent.js';
import { CheckpointManager } from './checkpoints.js';
import {
  saveHistory,
  loadHistory,
  exportSessionMarkdown,
  estimateConversationTokens,
} from './session.js';
import { startSession, isDirectory } from './session-start.js';
import {
  buildUserMessage,
  buildFileIndex,
  searchFileCompletions,
  formatMentionPath,
} from './mentions.js';
import {
  PromptEditor,
  buildPromptBlock,
  detectCompletion,
  applyCompletion,
  moveCursorVertical,
} from './ui/input.js';
import { MarkdownStream } from './ui/markdown.js';
import { TerminalUI } from './ui/terminal.js';
import {
  renderBanner,
  renderUserLines,
  renderToolLines,
  renderTurnMeta,
  renderNoticeLines,
  renderErrorLines,
  renderHelpLines,
  renderKeyValueLines,
  renderSessionListLines,
  toolLabel,
  shortenMiddle,
} from './ui/render.js';
import { formatTokens, truncate } from './util/text.js';
import { parseCommandLine, filterCommands, commandLabel, COMMANDS } from './commands.js';
import { writeProjectFile, statOrNull } from './tools/fs-util.js';
import { VERSION } from './version.js';

function stripQuotes(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function countLines(text) {
  const s = String(text ?? '');
  if (s === '') return 0;
  const parts = s.split('\n');
  return parts.length > 1 && parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

export class InteractiveApp {
  constructor({
    config,
    settings,
    session,
    cwd,
    paths,
    env,
    store,
    checkpoints,
    ui,
    painter,
    colorEnabled = false,
    autoApprove = false,
    planMode = false,
    cliModel = '',
    cliProvider = '',
    attach = [],
    resumed = false,
    startNotices = [],
  }) {
    this.config = config;
    this.settings = settings;
    this.session = session;
    this.cwd = cwd;
    this.paths = paths;
    this.env = env;
    this.store = store;
    this.checkpoints = checkpoints;
    this.ui = ui;
    this.painter = painter;
    this.colorEnabled = Boolean(colorEnabled);
    this.autoApprove = Boolean(autoApprove);
    this.planMode = Boolean(planMode);
    this.cliModel = cliModel || '';
    this.cliProvider = cliProvider || '';
    this.runtimeModel = null;
    this.runtimeProvider = null;
    this.pendingAttachments = Array.isArray(attach) ? [...attach] : [];
    this.resumed = Boolean(resumed);
    this.startNotices = Array.isArray(startNotices) ? startNotices : [];
    this.currentTheme = settings.theme;
    this._contextWarnedAt = null;

    this.provider = createProvider(settings);
    this.agent = new Agent({
      settings,
      config,
      provider: this.provider,
      cwd,
      session,
      checkpoints,
      hooks: this._createHooks(),
      autoApprove: this.autoApprove,
      planMode: this.planMode,
    });

    this.editor = new PromptEditor();
    this.fileIndex = [];
    this.busy = false;
    this.abortController = null;
    this.stream = null;

    this._promptResolve = null;
    this._popup = null;
    this._popupDismissed = false;
    this._flash = null;
    this._flashTimer = null;
    this._flashToken = null;
    this._lastCtrlC = 0;
    this.historySavePromise = null;
    this._sigHandler = null;
  }

  // -------------------------------------------------------------------------
  // Setup helpers
  // -------------------------------------------------------------------------

  _createHooks() {
    return {
      onThinking: (info) => this._handleThinking(info),
      onTextDelta: (delta) => this._handleTextDelta(delta),
      onTextEnd: (info) => this._handleTextEnd(info),
      onToolStart: (info) => this._handleToolStart(info),
      onToolEnd: (info) => this._handleToolEnd(info),
      onNotice: (info) => this._handleNotice(info),
      onRetry: (info) => this._handleRetry(info),
      onTurnEnd: (info) => this._handleTurnEnd(info),
      requestPermission: (info) => this._handlePermissionRequest(info),
    };
  }

  _printLines(lines) {
    for (const line of lines) this.ui.printLine(line);
  }

  _printNotice(level, text) {
    this._printLines(renderNoticeLines({ painter: this.painter, level, text, cols: this.ui.cols }));
  }

  _printError(err) {
    const error = err instanceof Error ? err : new Error(String(err));
    this._printLines(renderErrorLines({ painter: this.painter, error, cols: this.ui.cols }));
  }

  _formatKeyState() {
    const s = this.settings;
    if (s.apiKey) return s.apiKeySource === 'config' ? 'saved in config' : `from $${s.apiKeyEnvName || 'environment'}`;
    if (s.requiresKey) return 'missing';
    return 'not required';
  }

  _keyStateTone() {
    const s = this.settings;
    if (s.apiKey) return 'muted';
    return s.requiresKey ? 'error' : 'muted';
  }

  async _refreshFileIndex() {
    this.fileIndex = await buildFileIndex(this.cwd);
  }

  _recomputeSettings() {
    const next = resolveSettings(this.config, {
      env: this.env,
      provider: this.runtimeProvider || this.cliProvider || undefined,
      model: this.runtimeModel || this.cliModel || undefined,
    });
    this.settings = next;
    this.provider = createProvider(next);
    this.checkpoints.enabled = Boolean(next.checkpoints);
    this.agent.settings = next;
    this.agent.config = this.config;
    this.agent.provider = this.provider;
    this.agent.checkpoints = this.checkpoints;
    this.agent.autoApprove = this.autoApprove;
    this.agent.planMode = this.planMode;
    if (next.theme !== this.currentTheme) {
      this.currentTheme = next.theme;
      this.painter = new Painter({ theme: next.theme, color: this.colorEnabled });
      this.ui.painter = this.painter;
    }
    return next;
  }

  _setPlanMode(value) {
    this.planMode = Boolean(value);
    this.agent.planMode = this.planMode;
  }

  async _persistSession() {
    const s = this.session;
    if (!s) return false;
    const hasContent = (s.messages && s.messages.length > 0) || Boolean(s.summary) || (s.checkpoints && s.checkpoints.length > 0);
    if (!hasContent) return false;
    try {
      s.provider = this.settings.provider;
      s.model = this.settings.model;
      s.cwd = this.cwd;
      await this.store.save(s);
      return true;
    } catch (err) {
      this._printNotice('warning', `Could not save session: ${err && err.message ? err.message : String(err)}`);
      this.ui.printLine('');
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  _registerSignals() {
    this._sigHandler = () => {
      if (this.busy && this.abortController) {
        if (!this.abortController.signal.aborted) this.abortController.abort();
      } else if (this._promptResolve) {
        this._finishPrompt({ type: 'quit' });
      }
    };
    process.on('SIGINT', this._sigHandler);
    process.on('SIGTERM', this._sigHandler);
  }

  _removeSignals() {
    if (!this._sigHandler) return;
    process.removeListener('SIGINT', this._sigHandler);
    process.removeListener('SIGTERM', this._sigHandler);
    this._sigHandler = null;
  }

  _printBanner() {
    const lines = renderBanner({
      painter: this.painter,
      cols: this.ui.cols,
      version: VERSION,
      providerLabel: this.settings.preset ? this.settings.preset.label : this.settings.provider,
      model: this.settings.model,
      cwd: this.cwd,
      theme: this.settings.theme,
      sessionId: this.session.id,
      planMode: this.planMode,
      autoApprove: this.autoApprove,
    });
    this._printLines(lines);
    this.ui.printLine('');
  }

  _printStartNotices() {
    for (const n of this.startNotices) {
      this._printNotice(n.level === 'error' ? 'error' : n.level === 'warning' ? 'warning' : 'info', n.text);
    }
    if (this.startNotices.length > 0) this.ui.printLine('');
    if (this.resumed) {
      const p = this.painter;
      this.ui.printLine(
        '  ' +
          p.fg('accentStrong', 'Resumed', { bold: true }) +
          ' ' +
          p.fg('accent', this.session.id) +
          p.fg('muted', ` · ${this.session.title || 'New session'}`),
      );
      if (this.session.messages.length === 0 && this.session.summary) {
        this.ui.printLine(
          '  ' +
            p.fg(
              'dim',
              'This conversation was compacted earlier; its summary is loaded as context. Use /export to read it.',
            ),
        );
      }
      this.ui.printLine('');
    }
  }

  _printGoodbye() {
    if (!this.ui || !this.ui.stdout) return;
    const p = this.painter;
    const s = this.session;
    const hasContent = s && ((s.messages && s.messages.length > 0) || s.summary || (s.checkpoints && s.checkpoints.length > 0));
    if (hasContent) {
      this.ui.write(
        '\n  ' +
          p.fg('dim', `Session ${s.id} saved`) +
          p.fg('dim', ` · resume with: kestrel --resume ${s.id}`) +
          '\n',
      );
    } else {
      this.ui.write('\n  ' + p.fg('dim', 'Bye.') + '\n');
    }
  }

  async run() {
    await this._refreshFileIndex();
    try {
      const history = await loadHistory(this.paths);
      this.editor.setHistory(history);
    } catch {
      // History is optional.
    }
    this._registerSignals();
    this.ui.start();
    try {
      this._printBanner();
      this._printStartNotices();
      while (true) {
        const result = await this._readPrompt();
        if (!result || result.type === 'quit') break;
        const text = String(result.text || '').trim();
        if (!text) continue;
        this._addHistory(text);
        if (text.startsWith('/')) {
          const res = await this._handleSlash(text);
          if (res === 'quit') break;
          continue;
        }
        await this._handleUserMessage(text);
      }
    } finally {
      this._removeSignals();
      await this._persistSession();
      if (this.historySavePromise) {
        try {
          await this.historySavePromise;
        } catch {
          // ignore
        }
      }
      this._clearFlash();
      this.ui.keyHandler = null;
      this.ui.activeRedraw = null;
      this.ui.stopSpinner();
      this.ui.eraseBlock();
      this.ui._setCursorHidden(false);
      this.ui.stop();
      this._printGoodbye();
    }
    return 0;
  }

  // -------------------------------------------------------------------------
  // Prompt state and rendering
  // -------------------------------------------------------------------------

  _readPrompt() {
    this.ui.stopSpinner();
    this._popup = null;
    this._popupDismissed = false;
    this._clearFlash();
    this._lastCtrlC = 0;
    this.ui.keyHandler = (key) => this._handlePromptKey(key);
    return new Promise((resolve) => {
      this._promptResolve = (value) => {
        this._promptResolve = null;
        this.ui.keyHandler = null;
        this.ui.activeRedraw = null;
        this._clearFlash();
        this.ui.eraseBlock();
        this.ui._setCursorHidden(false);
        this._popup = null;
        this._popupDismissed = false;
        this.editor.reset();
        resolve(value);
      };
      this.ui.activeRedraw = () => this._renderPrompt();
      this._refreshPopup({ selection: 'reset' });
      this._renderPrompt();
    });
  }

  _finishPrompt(value) {
    if (this._promptResolve) this._promptResolve(value);
  }

  _buildPopupForRender() {
    if (this._popupDismissed || !this._popup || this._popup.items.length === 0) return null;
    return {
      type: this._popup.type,
      title: this._popup.title,
      rows: this._popup.items.map((it) => it.row),
      selectedIndex: this._popup.selectedIndex,
      maxRows: this._popup.type === 'slash' ? 10 : 8,
    };
  }

  _renderPrompt() {
    if (!this._promptResolve) return;
    const popup = this._buildPopupForRender();
    const block = buildPromptBlock({
      painter: this.painter,
      cols: this.ui.cols,
      height: this.ui.rows,
      text: this.editor.text,
      cursor: this.editor.cursor,
      popup,
      planMode: this.planMode,
      autoApprove: this.autoApprove,
      flash: this._flash,
    });
    this.ui.drawBlock(block.lines, { cursor: block.cursor });
  }

  _inputContentWidth() {
    const w = Math.max(12, this.ui.cols);
    const boxWidth = Math.max(10, Math.min(w - 4, 110));
    return Math.max(1, boxWidth - 6);
  }

  _setFlash(text, tone = 'warning') {
    this._clearFlash();
    const token = Symbol('flash');
    this._flashToken = token;
    this._flash = { text, tone };
    this._flashTimer = setTimeout(() => {
      if (this._flashToken !== token) return;
      this._flash = null;
      this._flashTimer = null;
      this._flashToken = null;
      if (this._promptResolve) this._renderPrompt();
    }, 2600);
    if (this._flashTimer.unref) this._flashTimer.unref();
  }

  _clearFlash() {
    if (this._flashTimer) clearTimeout(this._flashTimer);
    this._flashTimer = null;
    this._flash = null;
    this._flashToken = null;
  }

  // -------------------------------------------------------------------------
  // Completion popup
  // -------------------------------------------------------------------------

  _refreshPopup({ selection = 'reset' } = {}) {
    if (this._popupDismissed) {
      this._popup = null;
      return;
    }
    const ctx = detectCompletion(this.editor.text, this.editor.cursor);
    if (!ctx) {
      this._popup = null;
      return;
    }
    let items = [];
    if (ctx.type === 'slash') {
      items = filterCommands(ctx.query).map((cmd) => ({
        cmd,
        row: { label: commandLabel(cmd), description: cmd.description, tone: 'accent' },
      }));
    } else if (ctx.type === 'mention') {
      items = searchFileCompletions(this.fileIndex, ctx.query, 8).map((item) => ({
        item,
        row: {
          label: item.type === 'dir' ? `${item.path}/` : item.path,
          tone: item.type === 'dir' ? 'info' : 'accent',
        },
      }));
    }
    if (items.length === 0) {
      this._popup = null;
      return;
    }
    const sameQuery =
      this._popup &&
      this._popup.type === ctx.type &&
      this._popup.query === ctx.query &&
      this._popup.start === ctx.start;
    let selected = 0;
    if (selection === 'keep' && sameQuery) {
      selected = Math.max(0, Math.min(this._popup.selectedIndex, items.length - 1));
    }
    this._popup = {
      type: ctx.type,
      ctx,
      query: ctx.query,
      start: ctx.start,
      items,
      selectedIndex: selected,
      title: ctx.type === 'slash' ? 'Commands' : ctx.quoted ? 'Attach a file' : 'Attach files',
    };
  }

  _applyPopup(runSlash) {
    const popup = this._popup;
    if (!popup || popup.items.length === 0) return;
    const selected = popup.items[popup.selectedIndex];
    if (!selected) return;
    if (popup.type === 'slash') {
      const replacement = `/${selected.cmd.name}`;
      if (runSlash) {
        this.editor.setValue(replacement);
        this._popup = null;
        this._submitPrompt();
        return;
      }
      const res = applyCompletion(this.editor.text, popup.ctx, replacement + ' ');
      this.editor.setValue(res.text, res.cursor);
      this._popupDismissed = false;
      this._refreshPopup({ selection: 'reset' });
      this._renderPrompt();
      return;
    }
    if (popup.type === 'mention') {
      const res = applyCompletion(this.editor.text, popup.ctx, formatMentionPath(selected.item.path, selected.item.type));
      this.editor.setValue(res.text, res.cursor);
      this._popupDismissed = false;
      this._refreshPopup({ selection: 'reset' });
      this._renderPrompt();
    }
  }

  _afterEdit() {
    this._popupDismissed = false;
    this._refreshPopup({ selection: 'reset' });
    this._renderPrompt();
  }

  _handleCtrlC() {
    if (this.editor.text.length > 0) {
      this.editor.reset();
      this._popupDismissed = false;
      this._refreshPopup({ selection: 'reset' });
      this._renderPrompt();
      return;
    }
    const now = Date.now();
    if (now - this._lastCtrlC < 2000) {
      this._finishPrompt({ type: 'quit' });
      return;
    }
    this._lastCtrlC = now;
    this._setFlash('Press Ctrl+C again to exit', 'warning');
    this._renderPrompt();
  }

  _historyOrVertical(dir) {
    const text = this.editor.text;
    if (text.includes('\n')) {
      const next = moveCursorVertical(text, this.editor.cursor, this._inputContentWidth(), dir);
      if (next !== this.editor.cursor) {
        this.editor.cursor = next;
        this._afterEdit();
        return;
      }
    }
    const moved = dir < 0 ? this.editor.historyUp() : this.editor.historyDown();
    if (moved) this._afterEdit();
  }

  _handlePromptKey(key) {
    if (!this._promptResolve) return;
    if (!key || key.name === 'noop') return;
    this._clearFlash();

    if (key.name === 'ctrl' && key.key === 'c') {
      this._handleCtrlC();
      return;
    }
    if (key.name === 'ctrl' && key.key === 'd') {
      if (this.editor.text.length === 0) {
        this._finishPrompt({ type: 'quit' });
      } else {
        this.editor.deleteForward();
        this._afterEdit();
      }
      return;
    }
    if (key.name === 'ctrl' && key.key === 'l') {
      this._renderPrompt();
      return;
    }
    if (key.name === 'escape') {
      if (this._popup) {
        this._popupDismissed = true;
        this._popup = null;
        this._renderPrompt();
      }
      return;
    }
    if (key.name === 'shift-tab') {
      this._setPlanMode(!this.planMode);
      this._setFlash(
        this.planMode ? 'Plan mode on · read-only research and planning' : 'Plan mode off · tools can make changes with approval',
        this.planMode ? 'warning' : 'success',
      );
      this._renderPrompt();
      return;
    }

    if (this._popup) {
      const total = this._popup.items.length;
      if (key.name === 'up') {
        this._popup.selectedIndex = (this._popup.selectedIndex - 1 + total) % total;
        this._renderPrompt();
        return;
      }
      if (key.name === 'down') {
        this._popup.selectedIndex = (this._popup.selectedIndex + 1) % total;
        this._renderPrompt();
        return;
      }
      if (key.name === 'tab') {
        this._applyPopup(false);
        return;
      }
      if (key.name === 'enter') {
        this._applyPopup(this._popup.type === 'slash');
        return;
      }
    }

    if (key.name === 'enter') {
      this._submitPrompt();
      return;
    }
    if (key.name === 'up' || key.name === 'down') {
      this._historyOrVertical(key.name === 'up' ? -1 : 1);
      return;
    }
    if (key.name === 'tab') return;

    const beforeText = this.editor.text;
    const beforeCursor = this.editor.cursor;
    const consumed = this.editor.applyKey(key);
    if (!consumed) return;
    if (this.editor.text === beforeText && this.editor.cursor === beforeCursor) {
      this._clearFlash();
      this._renderPrompt();
      return;
    }
    this._afterEdit();
  }

  _submitPrompt() {
    if (!this._promptResolve) return;
    const raw = this.editor.text;
    if (raw.trim() === '') return;
    this._finishPrompt({ type: 'submit', text: raw });
  }

  _addHistory(text) {
    this.editor.addHistory(text);
    if (this.editor.history.length > 200) {
      this.editor.history = this.editor.history.slice(-200);
      this.editor.histIndex = this.editor.history.length;
    }
    this.historySavePromise = saveHistory(this.editor.history, this.paths);
  }

  // -------------------------------------------------------------------------
  // Turn output hooks
  // -------------------------------------------------------------------------

  _ensureStream() {
    if (this.stream) return this.stream;
    this.ui.stopSpinner();
    this.stream = new MarkdownStream({
      painter: this.painter,
      cols: this.ui.cols,
      write: (line) => {
        this.ui.printLine(line);
      },
    });
    return this.stream;
  }

  _finishStream({ blank = true } = {}) {
    if (!this.stream) return false;
    const stream = this.stream;
    this.stream = null;
    stream.finish();
    const hadOutput = Boolean(stream.started);
    if (hadOutput && blank) this.ui.printLine('');
    return hadOutput;
  }

  _handleThinking({ round } = {}) {
    this._finishStream({ blank: true });
    this.ui.startSpinner(round && round > 1 ? 'Thinking further' : 'Thinking');
  }

  _handleTextDelta(delta) {
    if (!delta) return;
    const stream = this._ensureStream();
    stream.push(delta);
  }

  _handleTextEnd() {
    // Flush the rendered markdown when this round produced text. When the model
    // only called tools, the spinner keeps running until the next event.
    this._finishStream({ blank: true });
  }

  _handleToolStart({ call } = {}) {
    this._finishStream({ blank: true });
    this.ui.startSpinner(`Running ${toolLabel(call && call.name)}`);
  }

  _handleToolEnd({ call, outcome } = {}) {
    this.ui.stopSpinner();
    this._finishStream({ blank: true });
    const lines = renderToolLines({ painter: this.painter, cols: this.ui.cols, call, outcome });
    this._printLines(lines);
    this.ui.printLine('');
  }

  _handleNotice({ level = 'warning', text = '' } = {}) {
    this.ui.stopSpinner();
    this._finishStream({ blank: true });
    this._printNotice(level, text);
    this.ui.printLine('');
  }

  _handleRetry({ attempt, maxRetries, delayMs, error } = {}) {
    this.ui.stopSpinner();
    this._finishStream({ blank: true });
    const wait = Math.max(0, Math.round(Number(delayMs) || 0) / 100) / 10;
    const why = error && error.message ? `: ${error.message}` : '';
    this._printNotice('warning', `Retrying in ${wait}s (attempt ${attempt}/${maxRetries})${why}`);
    this.ui.printLine('');
    this.ui.startSpinner(`Retrying in ${wait}s`);
  }

  _handleTurnEnd(summary = {}) {
    this.ui.stopSpinner();
    this._finishStream({ blank: true });
    this.ui.printLine(
      renderTurnMeta({
        painter: this.painter,
        durationMs: summary.durationMs || 0,
        usage: summary.usage || {},
        rounds: summary.rounds || 1,
      }),
    );
    const warning = this._contextWarning();
    if (warning) this._printNotice('warning', warning);
    this.ui.printLine('');
  }

  _contextWarning() {
    const window = Number(this.settings.contextWindow) || 0;
    if (!window) return '';
    const est = estimateConversationTokens(this.session);
    if (est < window * 0.8) return '';
    const count = this.session.messages.length;
    if (this._contextWarnedAt === count) return '';
    this._contextWarnedAt = count;
    return `Context is ~${formatTokens(est)} tokens (${Math.round((est / window) * 100)}% of the ${formatTokens(window)} window). Consider /compact to free space.`;
  }

  async _handlePermissionRequest({ toolName, approval } = {}) {
    this.ui.stopSpinner();
    this._finishStream({ blank: true });
    return this.ui.askPermission({ toolName, approval });
  }

  _onBusyKey(key) {
    if (!key) return;
    if (key.name === 'escape' || (key.name === 'ctrl' && key.key === 'c')) {
      if (this.abortController && !this.abortController.signal.aborted) {
        this.abortController.abort();
        this.ui.updateSpinner('Stopping');
      }
    }
  }

  async _withActivity(label, fn) {
    const controller = new AbortController();
    const wasBusy = this.busy;
    this.busy = true;
    this.abortController = controller;
    this.ui.keyHandler = (key) => {
      if (!key) return;
      if (key.name === 'escape' || (key.name === 'ctrl' && key.key === 'c')) {
        if (!controller.signal.aborted) {
          controller.abort();
          this.ui.updateSpinner('Stopping');
        }
      }
    };
    this.ui.startSpinner(label);
    try {
      return await fn(controller.signal);
    } finally {
      this.ui.stopSpinner();
      this._finishStream({ blank: true });
      this.busy = wasBusy;
      if (this.abortController === controller) this.abortController = null;
      if (!this._promptResolve) this.ui.keyHandler = null;
    }
  }

  // -------------------------------------------------------------------------
  // Sending a message
  // -------------------------------------------------------------------------

  async _handleUserMessage(text) {
    const issue = settingsIssue(this.settings);
    if (issue) {
      this._printError(issue);
      this.ui.printLine('');
      return;
    }
    let built;
    try {
      built = await buildUserMessage(text, { cwd: this.cwd, extraAttachments: this.pendingAttachments });
    } catch (err) {
      this._printError(err);
      this.ui.printLine('');
      return;
    }
    this.pendingAttachments = [];

    const userLines = renderUserLines({
      painter: this.painter,
      text,
      attachments: built.attachments,
      skipped: built.skipped,
      cols: this.ui.cols,
    });
    this._printLines(userLines);
    this.ui.printLine('');

    const controller = new AbortController();
    this.busy = true;
    this.abortController = controller;
    this.stream = null;
    this.ui.keyHandler = (key) => this._onBusyKey(key);
    this.agent.planMode = this.planMode;
    this.agent.cwd = this.cwd;
    this.agent.session = this.session;
    this.session.provider = this.settings.provider;
    this.session.model = this.settings.model;

    try {
      await this.agent.runTurn(built.blocks, { signal: controller.signal });
    } catch (err) {
      this.ui.stopSpinner();
      this._finishStream({ blank: true });
      if (isAbortError(err) || controller.signal.aborted) {
        this._printNotice('warning', 'Interrupted. Any files already changed were kept — use /undo to restore them.');
      } else {
        this._printError(err);
      }
      this.ui.printLine('');
    } finally {
      this.ui.stopSpinner();
      if (this.stream) this._finishStream({ blank: true });
      this.busy = false;
      this.abortController = null;
      this.ui.keyHandler = null;
    }
    await this._persistSession();
  }

  // -------------------------------------------------------------------------
  // Slash commands
  // -------------------------------------------------------------------------

  async _handleSlash(raw) {
    const parsed = parseCommandLine(raw);
    if (!parsed) {
      const word = raw.split(/\s+/)[0];
      this._printError(
        new KestrelError(`Unknown command ${word}`, {
          code: 'UNKNOWN_COMMAND',
          hint: 'Type /help to see available commands.',
        }),
      );
      this.ui.printLine('');
      return 'continue';
    }
    let result;
    try {
      result = await this._dispatchCommand(parsed.command.name, parsed.args);
    } catch (err) {
      if (isAbortError(err)) this._printNotice('warning', 'Interrupted.');
      else this._printError(err);
      this.ui.printLine('');
      return 'continue';
    }
    if (result === 'quit') return 'quit';
    this.ui.printLine('');
    return 'continue';
  }

  async _dispatchCommand(name, args) {
    switch (name) {
      case 'help':
        return this._cmdHelp();
      case 'clear':
        return this._cmdClear();
      case 'compact':
        return this._cmdCompact(args);
      case 'model':
        return this._cmdModel(args);
      case 'provider':
        return this._cmdProvider(args);
      case 'config':
        return this._cmdConfig(args);
      case 'permissions':
        return this._cmdPermissions(args);
      case 'plan':
        return this._cmdPlan(args);
      case 'undo':
        return this._cmdUndo(args);
      case 'init':
        return this._cmdInit(args);
      case 'sessions':
        return this._cmdSessions();
      case 'resume':
        return this._cmdResume(args);
      case 'export':
        return this._cmdExport(args);
      case 'status':
        return this._cmdStatus();
      case 'quit':
        return 'quit';
      default:
        throw new KestrelError(`Unknown command /${name}`, {
          code: 'UNKNOWN_COMMAND',
          hint: 'Type /help to see available commands.',
        });
    }
  }

  _cmdHelp() {
    this._printLines(renderHelpLines({ painter: this.painter, cols: this.ui.cols, commands: COMMANDS }));
  }

  async _cmdClear() {
    await this._persistSession();
    const session = await this.store.newSession({
      cwd: this.cwd,
      provider: this.settings.provider,
      model: this.settings.model,
    });
    this.session = session;
    this.agent.session = session;
    this.agent.sessionGrants.clear();
    this._contextWarnedAt = null;
    this._printNotice('info', `Started a new session ${session.id}. The previous conversation stays saved; /resume can bring it back.`);
  }

  async _cmdCompact(args) {
    const focus = args.trim();
    if (this.session.messages.length === 0 && !this.session.summary) {
      this._printNotice('info', 'Nothing to compact yet.');
      return;
    }
    const issue = settingsIssue(this.settings);
    if (issue) throw issue;
    const before = this.session.messages.length;
    const result = await this._withActivity('Compacting conversation', (signal) =>
      this.agent.compact(focus, { signal }),
    );
    if (result && result.compacted) {
      this.session.provider = this.settings.provider;
      this.session.model = this.settings.model;
      await this._persistSession();
      this._contextWarnedAt = null;
      const tokens = estimateConversationTokens(this.session);
      this._printNotice(
        'success',
        `Compacted ${before} message${before === 1 ? '' : 's'} into a summary (~${formatTokens(tokens)} tokens). The earlier turns are now represented by that summary.`,
      );
    }
  }

  async _cmdModel(args) {
    const name = args.trim();
    if (!name) {
      const rows = [
        ['provider', `${this.settings.preset.label} (${this.settings.provider})`],
        ['model', this.settings.model],
        ['base URL', this.settings.baseUrl || '(not set)', this.settings.baseUrl ? 'muted' : 'error'],
        ['API key', this._formatKeyState(), this._keyStateTone()],
        [
          'context',
          this.settings.contextWindow
            ? `~${formatTokens(estimateConversationTokens(this.session))} / ${formatTokens(this.settings.contextWindow)} tokens (estimated)`
            : `~${formatTokens(estimateConversationTokens(this.session))} tokens (estimated; no contextWindow set)`,
        ],
      ];
      this._printLines(renderKeyValueLines({ painter: this.painter, cols: this.ui.cols, title: 'Model', rows }));
      this.ui.printLine('  ' + this.painter.fg('dim', 'Change model: /model <name>  ·  Switch provider: /provider <id>'));
      return;
    }
    const nextConfig = normalizeConfig({ ...this.config, model: name });
    const saved = await saveConfig(nextConfig, { paths: this.paths, compact: true });
    this.config = saved;
    this.runtimeModel = saved.model;
    this._recomputeSettings();
    this.session.provider = this.settings.provider;
    this.session.model = this.settings.model;
    await this._persistSession();
    let msg = `Model set to ${this.settings.model} (${this.settings.preset.label}).`;
    if (this.env.KESTREL_MODEL && this.env.KESTREL_MODEL !== this.settings.model) {
      msg += ` KESTREL_MODEL is set in your environment and will override this in new runs.`;
    }
    this._printNotice('success', msg);
  }

  async _cmdProvider(args) {
    const p = this.painter;
    const name = args.trim().toLowerCase();
    if (!name) {
      this.ui.printLine('  ' + p.fg('accentStrong', 'Providers', { bold: true }));
      for (const preset of listProviders()) {
        const active = preset.id === this.settings.provider;
        const dot = active ? p.fg('accent', '●') : p.fg('dim', '○');
        const idCol = p.fg(active ? 'bright' : 'text', preset.id.padEnd(10), active ? { bold: true } : {});
        const label = p.fg(active ? 'text' : 'muted', preset.label);
        const desc = truncate(preset.description, Math.max(8, this.ui.cols - 18));
        this.ui.printLine(`  ${dot} ${idCol} ${label}`);
        this.ui.printLine(' '.repeat(16) + p.fg('dim', desc));
      }
      this.ui.printLine('  ' + p.fg('dim', 'Switch: /provider <id>  ·  Set up a key: kestrel setup'));
      return;
    }
    if (!PROVIDER_ORDER.includes(name)) {
      throw new KestrelError(`Unknown provider "${args.trim()}".`, {
        code: 'BAD_PROVIDER',
        hint: `Use one of: ${PROVIDER_ORDER.join(', ')}.`,
      });
    }
    if (name === this.settings.provider) {
      this._printNotice('info', `Already using ${this.settings.preset.label} (${name}) with model ${this.settings.model}.`);
      return;
    }
    const hadSavedKey = Boolean(this.config.apiKey);
    const nextConfig = setConfigValue(this.config, 'provider', name);
    const saved = await saveConfig(nextConfig, { paths: this.paths, compact: true });
    this.config = saved;
    this.runtimeProvider = name;
    this.runtimeModel = null;
    this.cliProvider = '';
    this.cliModel = '';
    this._recomputeSettings();
    this.session.provider = this.settings.provider;
    this.session.model = this.settings.model;
    await this._persistSession();

    let msg = `Switched to ${this.settings.preset.label} — model ${this.settings.model}.`;
    if (hadSavedKey) msg += ' The API key saved for the previous provider was cleared.';
    const issue = settingsIssue(this.settings);
    if (issue) {
      this._printNotice('warning', msg);
      this._printNotice('error', `${issue.message} ${issue.hint || ''}`.trim());
    } else {
      this._printNotice('success', msg);
    }
  }

  async _cmdConfig(args) {
    const p = this.painter;
    const trimmed = args.trim();
    if (!trimmed) {
      const rows = [
        ['provider', this.settings.provider],
        ['model', this.settings.model],
        ['baseUrl', this.settings.baseUrl || '(not set)', this.settings.baseUrl ? 'muted' : 'error'],
        ['apiKey', this._formatKeyState(), this._keyStateTone()],
        ['theme', this.settings.theme],
        ['maxTokens', String(this.settings.maxTokens)],
        ['temperature', this.settings.temperature === null ? 'auto (omitted)' : String(this.settings.temperature)],
        ['maxToolRounds', String(this.settings.maxToolRounds)],
        ['commandTimeoutMs', String(this.settings.commandTimeoutMs)],
        ['contextWindow', this.settings.contextWindow ? String(this.settings.contextWindow) : 'off'],
        ['permissions.allow', this.settings.permissions.allow.length ? this.settings.permissions.allow.join(', ') : '(none)'],
        ['checkpoints', this.settings.checkpoints ? 'on' : 'off'],
      ];
      this._printLines(renderKeyValueLines({ painter: p, cols: this.ui.cols, title: 'Configuration', rows }));
      this.ui.printLine('  ' + p.fg('dim', `File: ${this.paths.configFile}`));
      this.ui.printLine('  ' + p.fg('dim', 'Set: /config set <key> <value>  ·  Keys: /config keys'));
      return;
    }
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const verb = match ? match[1] : trimmed;
    const tail = match && match[2] !== undefined ? match[2].trim() : '';

    if (verb === 'set') {
      const setMatch = /^(\S+)\s+([\s\S]+)$/.exec(tail);
      if (!setMatch) {
        throw new KestrelError('Missing key or value.', {
          code: 'USAGE',
          hint: 'Usage: /config set <key> <value>. Run /config keys for valid keys.',
        });
      }
      const key = setMatch[1];
      const rawValue = stripQuotes(setMatch[2]);
      const hadSavedKey = Boolean(this.config.apiKey);
      const nextConfig = setConfigValue(this.config, key, rawValue);
      const saved = await saveConfig(nextConfig, { paths: this.paths, compact: true });
      this.config = saved;
      if (key === 'provider') {
        this.runtimeProvider = saved.provider;
        this.runtimeModel = null;
        this.cliProvider = '';
        this.cliModel = '';
      } else if (key === 'model') {
        this.runtimeModel = saved.model || null;
      }
      this._recomputeSettings();
      this.session.provider = this.settings.provider;
      this.session.model = this.settings.model;
      await this._persistSession();

      let msg;
      if (key === 'apiKey') msg = saved.apiKey ? 'API key saved.' : 'Saved API key cleared.';
      else if (key === 'theme') msg = `Theme set to ${saved.theme}.`;
      else if (key === 'provider') msg = `Set provider = ${saved.provider} (model ${this.settings.model}).`;
      else {
        const value = getConfigValue(saved, key);
        const shown = Array.isArray(value) ? value.join(', ') || '(none)' : value === null || value === '' ? '(empty)' : String(value);
        msg = `Set ${key} = ${shown}.`;
      }
      if (key === 'provider' && hadSavedKey) msg += ' The API key saved for the previous provider was cleared.';
      const issue =
        key === 'provider' || key === 'model' || key === 'baseUrl' || key === 'apiKey' || key === 'apiKeyEnv'
          ? settingsIssue(this.settings)
          : null;
      this._printNotice(issue ? 'warning' : 'success', msg);
      if (issue) this._printNotice('error', `${issue.message} ${issue.hint || ''}`.trim());
      return;
    }
    if (verb === 'get') {
      if (!tail) {
        throw new KestrelError('Missing config key.', { code: 'USAGE', hint: 'Usage: /config get <key>' });
      }
      const value = getConfigValue(this.config, tail);
      let shown;
      if (tail === 'apiKey') shown = value ? '•••••••• (hidden)' : '(empty)';
      else if (Array.isArray(value)) shown = value.length ? value.join(', ') : '(none)';
      else if (value === null || value === '') shown = '(empty)';
      else shown = String(value);
      this.ui.printLine('  ' + p.fg('accent', tail) + p.fg('dim', ' = ') + p.fg('text', shown));
      return;
    }
    if (verb === 'path') {
      this.ui.printLine('  ' + p.fg('text', this.paths.configFile));
      return;
    }
    if (verb === 'keys' || verb === 'help') {
      const width = CONFIG_HELP.reduce((m, [k]) => Math.max(m, k.length), 0);
      this.ui.printLine('  ' + p.fg('accentStrong', 'Config keys', { bold: true }));
      for (const [key, desc] of CONFIG_HELP) {
        this.ui.printLine('    ' + p.fg('accent', key.padEnd(width)) + '  ' + p.fg('muted', desc));
      }
      return;
    }
    if (verb === 'edit') {
      throw new KestrelError('The config file cannot be edited from inside the prompt.', {
        code: 'USAGE',
        hint: 'Exit Kestrel and run `kestrel config edit` (or edit the file with /config path).',
      });
    }
    throw new KestrelError(`Unknown /config action "${verb}".`, {
      code: 'USAGE',
      hint: 'Use /config, /config set <key> <value>, /config get <key>, /config keys, or /config path.',
    });
  }

  async _cmdPermissions(args) {
    const p = this.painter;
    const parts = args.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
      const allow = this.settings.permissions.allow;
      const grants = [...this.agent.sessionGrants];
      const rows = [
        [
          'pre-approved',
          allow.length === 0
            ? '(none — ask before each write, shell command, and outside read)'
            : allow.includes('all')
              ? 'all tools (no prompts)'
              : allow.join(', '),
          allow.length === 0 ? 'muted' : 'text',
        ],
        ['session grants', grants.length === 0 ? '(none)' : grants.join(', '), grants.length === 0 ? 'muted' : 'text'],
        ['auto-approve', this.autoApprove ? 'on (--yes)' : 'off', this.autoApprove ? 'warning' : 'muted'],
        ['plan mode', this.planMode ? 'on (read-only)' : 'off', this.planMode ? 'warning' : 'muted'],
        ['outside workspace', 'reads need approval; writes always need approval unless pre-approved', 'muted'],
      ];
      this._printLines(renderKeyValueLines({ painter: p, cols: this.ui.cols, title: 'Permissions', rows }));
      this.ui.printLine('  ' + p.fg('dim', '/permissions allow <tool|all>  ·  /permissions clear'));
      return;
    }
    const action = parts[0].toLowerCase();
    if (action === 'allow') {
      const tool = (parts[1] || '').toLowerCase();
      if (!tool) {
        throw new KestrelError('Which tool should be pre-approved?', {
          code: 'USAGE',
          hint: `Usage: /permissions allow <tool|all>. Tools: ${TOOL_NAMES.join(', ')}.`,
        });
      }
      if (tool !== 'all' && !TOOL_NAMES.includes(tool)) {
        throw new KestrelError(`Unknown tool "${parts[1]}".`, {
          code: 'USAGE',
          hint: `Use "all" or one of: ${TOOL_NAMES.join(', ')}.`,
        });
      }
      let allow = [...this.settings.permissions.allow];
      if (tool === 'all') allow = ['all'];
      else if (!allow.includes('all') && !allow.includes(tool)) allow.push(tool);
      const nextConfig = setConfigValue(this.config, 'permissions.allow', allow);
      const saved = await saveConfig(nextConfig, { paths: this.paths, compact: true });
      this.config = saved;
      this._recomputeSettings();
      this._printNotice(
        'success',
        tool === 'all'
          ? 'Pre-approved all tools. They will run without asking (saved to config).'
          : `Pre-approved ${tool}. It will run without asking (saved to config).`,
      );
      return;
    }
    if (action === 'clear') {
      const nextConfig = setConfigValue(this.config, 'permissions.allow', []);
      const saved = await saveConfig(nextConfig, { paths: this.paths, compact: true });
      this.config = saved;
      this.agent.sessionGrants.clear();
      this._recomputeSettings();
      this._printNotice('info', 'Cleared pre-approved tools and session grants.');
      return;
    }
    throw new KestrelError(`Unknown /permissions action "${parts[0]}".`, {
      code: 'USAGE',
      hint: 'Use /permissions, /permissions allow <tool|all>, or /permissions clear.',
    });
  }

  _cmdPlan(args) {
    const p = this.painter;
    const arg = args.trim().toLowerCase();
    if (!arg || arg === 'status') {
      const rows = [
        ['state', this.planMode ? 'on — read-only' : 'off', this.planMode ? 'warning' : 'muted'],
        ['tools', this.planMode ? 'read_file, list_files, grep only' : 'all tools available (with approval rules)'],
        ['toggle', 'Shift+Tab, or /plan on | off'],
      ];
      this._printLines(renderKeyValueLines({ painter: p, cols: this.ui.cols, title: 'Plan mode', rows }));
      return;
    }
    if (arg === 'on') {
      this._setPlanMode(true);
      this._printNotice('info', 'Plan mode is on. Kestrel can read and search, but edits and shell commands are blocked.');
      return;
    }
    if (arg === 'off') {
      this._setPlanMode(false);
      this._printNotice('info', 'Plan mode is off. Tools can make changes again, with approval.');
      return;
    }
    throw new KestrelError(`Unknown /plan option "${args.trim()}".`, {
      code: 'USAGE',
      hint: 'Use /plan, /plan on, or /plan off.',
    });
  }

  async _cmdUndo(args) {
    const p = this.painter;
    const arg = args.trim();
    if (arg !== '' && arg !== '--force') {
      throw new KestrelError(`Unknown /undo option "${arg}".`, {
        code: 'USAGE',
        hint: 'Use /undo, or /undo --force to overwrite files changed since Kestrel edited them.',
      });
    }
    if (!this.settings.checkpoints) {
      this._printNotice('info', 'Checkpoints are disabled, so there is nothing to undo. Enable them with /config set checkpoints true.');
      return;
    }
    const res = await this.checkpoints.undoLast(this.session, { force: arg === '--force' });
    if (res.ok) {
      const count = res.restored.length;
      this.ui.printLine(
        '  ' +
          p.fg('success', '✓', { bold: true }) +
          ' ' +
          p.fg('text', `Undid the last checkpoint (${count} file${count === 1 ? '' : 's'})`),
      );
      for (const r of res.restored) {
        const verb = r.action === 'restored' ? 'restored' : 'deleted ';
        this.ui.printLine(
          '    ' + p.fg(r.action === 'restored' ? 'success' : 'warning', verb) + ' ' + p.fg('bright', displayPath(r.path, this.cwd)),
        );
      }
      this.ui.printLine('  ' + p.fg('dim', 'Files are back to their state before that turn. Conversation history is unchanged.'));
      await this._persistSession();
      return;
    }
    if (res.reason === 'empty') {
      this._printNotice('info', 'Nothing to undo.');
      return;
    }
    if (res.reason === 'conflict') {
      this.ui.printLine(
        '  ' +
          p.fg('warning', '!', { bold: true }) +
          ' ' +
          p.fg('warning', `Cannot undo safely — ${res.conflicts.length} file${res.conflicts.length === 1 ? '' : 's'} changed since Kestrel edited them:`),
      );
      for (const c of res.conflicts) {
        this.ui.printLine('    ' + p.fg('warning', '•') + ' ' + p.fg('bright', displayPath(c.path, this.cwd)) + p.fg('muted', ` — ${c.reason}`));
      }
      this.ui.printLine('    ' + p.fg('info', '→ ') + p.fg('muted', 'Run /undo --force to overwrite those files anyway.'));
      return;
    }
    const message = res.message || `Undo failed (${res.reason || 'unknown error'}).`;
    const hint = res.restored && res.restored.length > 0 ? `${res.restored.length} file(s) were restored before the failure.` : '';
    this._printError(new KestrelError(message, { code: 'UNDO_FAILED', hint }));
  }

  async _cmdInit(args) {
    if (args.trim()) {
      throw new KestrelError('/init takes no arguments.', { code: 'USAGE', hint: 'Usage: /init' });
    }
    const rel = 'KESTREL.md';
    const abs = path.join(this.cwd, rel);
    const existing = await statOrNull(abs);
    if (existing) {
      if (!existing.isFile()) {
        throw new KestrelError(`${rel} exists but is not a regular file.`, {
          code: 'INIT_FAILED',
          hint: 'Move it aside, then run /init again.',
        });
      }
      const choice = await this.ui.pick({
        title: 'KESTREL.md already exists',
        items: [
          { label: 'Keep existing file', description: 'Leave KESTREL.md unchanged' },
          { label: 'Overwrite KESTREL.md', description: 'Generate a fresh project guide' },
        ],
        currentIndex: 0,
        hintPairs: [
          ['↑↓', 'move'],
          ['enter', 'select'],
          ['esc', 'cancel'],
        ],
      });
      if (choice !== 1) {
        this._printNotice('info', 'Kept the existing KESTREL.md.');
        return;
      }
    }
    const issue = settingsIssue(this.settings);
    if (issue) throw issue;
    const doc = await this._withActivity('Researching the project and drafting KESTREL.md', (signal) =>
      this.agent.generateProjectDoc({ signal }),
    );
    const afterBuf = Buffer.from(doc, 'utf8');
    let beforeBuf = null;
    let beforeMode = null;
    const current = await statOrNull(abs);
    if (current) {
      if (!current.isFile()) {
        throw new KestrelError(`${rel} exists but is not a regular file.`, { code: 'INIT_FAILED' });
      }
      beforeBuf = await fsp.readFile(abs);
      beforeMode = current.mode & 0o777;
    }
    await writeProjectFile(abs, afterBuf, { preserveModeFrom: beforeMode });
    let recorded = false;
    let note = '';
    if (this.settings.checkpoints && this.checkpoints) {
      try {
        // The previous turn's checkpoint is finished; start a fresh one for this write.
        this.checkpoints.beginTurn();
        const rec = await this.checkpoints.record(this.session, {
          path: abs,
          before: beforeBuf,
          after: afterBuf,
          beforeMode,
        });
        recorded = Boolean(rec && rec.recorded);
        if (!recorded && rec && rec.reason) note = ` · not checkpointed: ${rec.reason}`;
      } catch (err) {
        note = ` · checkpoint failed: ${err && err.message ? err.message : String(err)}`;
      }
    }
    const lines = countLines(doc);
    this._printNotice(
      'success',
      `Wrote ${rel} (${lines} line${lines === 1 ? '' : 's'}${recorded ? ' · checkpoint saved, /undo can revert it' : ''}${note}).`,
    );
    await this._persistSession();
  }

  async _cmdSessions() {
    const sessions = await this.store.list();
    if (sessions.length === 0) {
      this._printNotice('info', 'No saved sessions yet. Sessions are saved automatically after each turn.');
      return;
    }
    const p = this.painter;
    this.ui.printLine('  ' + p.fg('accentStrong', `Saved sessions (${sessions.length})`, { bold: true }));
    this.ui.printLine('');
    this._printLines(
      renderSessionListLines({
        painter: p,
        cols: this.ui.cols,
        sessions,
        currentId: this.session.id,
        limit: 12,
      }),
    );
    this.ui.printLine('');
    this.ui.printLine('  ' + p.fg('dim', 'Resume with /resume <id>, or /resume alone to pick from a list.'));
  }

  async _cmdResume(args) {
    const id = args.trim();
    if (id) {
      await this._resumeById(id);
      return;
    }
    const sessions = await this.store.list();
    if (sessions.length === 0) {
      this._printNotice('info', 'No saved sessions to resume.');
      return;
    }
    const titleWidth = Math.max(10, Math.min(36, this.ui.cols - 40));
    const items = sessions.slice(0, 60).map((s) => ({
      label: s.id,
      description: `${relativeTime(s.updatedAt)} · ${s.messageCount} msg · ${truncate(s.title || 'New session', titleWidth)}`,
    }));
    const idx = await this.ui.pick({
      title: 'Resume a session',
      items,
      currentIndex: 0,
      hintPairs: [
        ['↑↓', 'move'],
        ['enter', 'resume'],
        ['esc', 'cancel'],
      ],
    });
    if (idx === null) {
      this._printNotice('info', 'Resume cancelled.');
      return;
    }
    await this._resumeById(sessions[idx].id);
  }

  async _resumeById(id) {
    const target = await this.store.load(id);
    if (target.id === this.session.id) {
      this._printNotice('info', `Already in session ${target.id}.`);
      return;
    }
    await this._persistSession();
    const warnings = [];
    let adopted = false;
    if (target.cwd && target.cwd !== this.cwd) {
      if (await isDirectory(target.cwd)) {
        this.cwd = target.cwd;
        adopted = true;
      } else {
        warnings.push(`Workspace ${target.cwd} no longer exists; continuing in ${this.cwd}.`);
        target.cwd = this.cwd;
      }
    } else if (!target.cwd) {
      target.cwd = this.cwd;
    }
    const previousUpdatedAt = target.updatedAt;
    if (adopted) await this._refreshFileIndex();

    this.session = target;
    this.agent.session = target;
    this.agent.cwd = this.cwd;
    this.agent.sessionGrants.clear();
    this._contextWarnedAt = null;
    target.provider = this.settings.provider;
    target.model = this.settings.model;
    await this._persistSession();

    const p = this.painter;
    const count = target.messages.length;
    const summaryTag = target.summary ? ' · has summary' : '';
    this.ui.printLine('  ' + p.fg('accentStrong', 'Resumed session', { bold: true }) + ' ' + p.fg('accent', target.id));
    this.ui.printLine('    ' + p.fg('bright', target.title || 'New session'));
    this.ui.printLine(
      '    ' + p.fg('muted', `${count} message${count === 1 ? '' : 's'}${summaryTag} · updated ${relativeTime(previousUpdatedAt)}`),
    );
    this.ui.printLine('    ' + p.fg('muted', `workspace ${shortenMiddle(this.cwd, Math.max(16, this.ui.cols - 16))}`));
    for (const w of warnings) {
      this._printLines(renderNoticeLines({ painter: p, level: 'warning', text: w, cols: this.ui.cols }));
    }
    if (count === 0 && target.summary) {
      this.ui.printLine('');
      this.ui.printLine('  ' + p.fg('accentStrong', 'Summary', { bold: true }));
      const lines = target.summary
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
      for (const l of lines.slice(0, 10)) {
        this.ui.printLine('    ' + p.fg('muted', truncate(l, Math.max(12, this.ui.cols - 6))));
      }
      if (lines.length > 10) {
        this.ui.printLine('    ' + p.fg('dim', `… ${lines.length - 10} more line${lines.length - 10 === 1 ? '' : 's'} kept in context`));
      }
    }
  }

  async _cmdExport(args) {
    const arg = stripQuotes(args.trim());
    const hasContent = this.session.messages.length > 0 || Boolean(this.session.summary);
    if (!hasContent) {
      this._printNotice('info', 'Nothing to export yet.');
      return;
    }
    const targetRaw = arg || `kestrel-${this.session.id}.md`;
    const abs = resolveUserPath(targetRaw, this.cwd);
    const existing = await statOrNull(abs);
    if (existing && existing.isDirectory()) {
      throw new KestrelError(`Cannot export to ${abs}: it is a directory.`, {
        code: 'EXPORT_FAILED',
        hint: 'Pass a file path, for example /export notes/session.md.',
      });
    }
    const markdown = exportSessionMarkdown(this.session);
    await atomicWrite(abs, markdown, { mode: 0o600 });
    const parts = [];
    if (this.session.messages.length > 0) parts.push(`${this.session.messages.length} message${this.session.messages.length === 1 ? '' : 's'}`);
    if (this.session.summary) parts.push('summary');
    this._printNotice('success', `Exported ${parts.join(' and ')} to ${displayPath(abs, this.cwd)}.`);
  }

  _cmdStatus() {
    const s = this.settings;
    const p = this.painter;
    const allow = s.permissions.allow;
    const grants = [...this.agent.sessionGrants];
    const est = estimateConversationTokens(this.session);
    const rows = [
      ['session', `${this.session.id} — ${this.session.title || 'New session'}`],
      ['workspace', shortenMiddle(this.cwd, 56)],
      ['provider', `${s.preset.label} (${s.provider})`],
      ['model', s.model],
      ['base URL', s.baseUrl],
      ['API key', this._formatKeyState(), this._keyStateTone()],
      ['theme', s.theme],
      ['plan mode', this.planMode ? 'on (read-only)' : 'off', this.planMode ? 'warning' : 'muted'],
      ['auto-approve', this.autoApprove ? 'on (--yes)' : 'off', this.autoApprove ? 'warning' : 'muted'],
      [
        'permissions',
        allow.length === 0 ? 'ask before every write, shell command, and outside read' : allow.includes('all') ? 'all tools pre-approved' : `pre-approved: ${allow.join(', ')}`,
      ],
      ['session grants', grants.length === 0 ? '(none)' : grants.join(', ')],
      [
        'context',
        `~${formatTokens(est)} tokens${s.contextWindow ? ` of ${formatTokens(s.contextWindow)}` : ''} (estimated) · ${this.session.messages.length} message${this.session.messages.length === 1 ? '' : 's'}${this.session.summary ? ' + summary' : ''}`,
      ],
      [
        'checkpoints',
        s.checkpoints ? `${this.session.checkpoints.length} undoable turn${this.session.checkpoints.length === 1 ? '' : 's'}` : 'disabled',
        s.checkpoints ? 'muted' : 'warning',
      ],
      ['config', shortenMiddle(this.paths.configFile, 56)],
    ];
    this._printLines(renderKeyValueLines({ painter: p, cols: this.ui.cols, title: 'Status', rows }));
  }
}
