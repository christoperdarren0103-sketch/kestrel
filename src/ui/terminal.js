import { StringDecoder } from 'node:string_decoder';
import { KeyParser } from './keys.js';
import { displayWidth, truncateAnsi } from '../util/text.js';
import { buildMenuPanel, buildPermissionPanel } from './widgets.js';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class TerminalUI {
  constructor({ stdin = process.stdin, stdout = process.stdout, painter }) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.painter = painter;
    this.input = stdin;
    this.started = false;
    this.router = null;
    this.keyHandler = null;
    this.activeRedraw = null;

    this.blockLines = 0;
    this.blockCursorRow = 0;
    this.cursorHidden = false;
    this.cursorVisibleAtBlock = false;

    this.parser = new KeyParser();
    this.decoder = new StringDecoder('utf8');

    this.spinner = {
      timer: null,
      text: '',
      frame: 0,
      shown: false,
      startedAt: 0,
    };

    this._onData = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
      const events = this.parser.push(text);
      for (const key of events) {
        try {
          if (this.keyHandler) this.keyHandler(key);
          else if (this.router) this.router(key);
        } catch (err) {
          // A bug in a key handler should not leave the terminal in raw mode.
          this.stop();
          throw err;
        }
      }
    };
    this._onResize = () => {
      if (typeof this.activeRedraw === 'function') {
        try {
          this.activeRedraw();
        } catch {
          // ignore resize redraw errors
        }
      }
    };
  }

  get cols() {
    return Math.max(20, Number(this.stdout.columns) || 80);
  }

  get rows() {
    return Math.max(6, Number(this.stdout.rows) || 24);
  }

  write(data) {
    this.stdout.write(data);
  }

  _setCursorHidden(hidden) {
    if (hidden === this.cursorHidden) return;
    this.cursorHidden = hidden;
    this.write(hidden ? '\x1b[?25l' : '\x1b[?25h');
  }

  start(router) {
    if (this.started) return;
    this.router = router;
    if (this.stdin.isTTY && typeof this.stdin.setRawMode === 'function') {
      this.stdin.setRawMode(true);
    }
    this.stdin.resume();
    this.stdin.on('data', this._onData);
    this.stdout.on('resize', this._onResize);
    this.write('\x1b[?2004h');
    this._setCursorHidden(false);
    this.started = true;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.stopSpinner();
    this.keyHandler = null;
    this.activeRedraw = null;
    try {
      this.stdin.removeListener('data', this._onData);
      this.stdout.removeListener('resize', this._onResize);
      this.write('\x1b[?2004l');
      this._setCursorHidden(false);
      if (this.stdin.isTTY && typeof this.stdin.setRawMode === 'function') this.stdin.setRawMode(false);
      this.stdin.pause();
    } catch {
      // best effort cleanup
    }
  }

  // Remove the current interactive block and put the cursor at its first column.
  eraseBlock() {
    if (this.blockLines > 0) {
      if (this.blockCursorRow > 0) this.write(`\x1b[${this.blockCursorRow}A`);
      this.write('\r\x1b[J');
      this.blockLines = 0;
      this.blockCursorRow = 0;
    }
  }

  // Draw a block of lines and optionally position the visible cursor inside it.
  drawBlock(lines, { cursor = null } = {}) {
    const arr = Array.isArray(lines) && lines.length > 0 ? lines : [''];
    this.eraseBlock();
    if (cursor) {
      this._setCursorHidden(false);
      this.cursorVisibleAtBlock = true;
      this.write(arr.join('\n'));
      const up = arr.length - 1 - Math.max(0, Math.min(arr.length - 1, cursor.row));
      if (up > 0) this.write(`\x1b[${up}A`);
      this.write('\r');
      if (cursor.col > 0) this.write(`\x1b[${cursor.col}C`);
      this.blockLines = arr.length;
      this.blockCursorRow = cursor.row;
    } else {
      this._setCursorHidden(true);
      this.cursorVisibleAtBlock = false;
      this.write(arr.join('\n'));
      this.blockLines = arr.length;
      this.blockCursorRow = arr.length - 1;
    }
  }

  printLine(text = '') {
    this.write(`${text}\n`);
  }

  // -------------------------------------------------------------------------
  // Spinner (single transient line)
  // -------------------------------------------------------------------------

  _spinnerLine() {
    const p = this.painter;
    const glyph = SPINNER_FRAMES[this.spinner.frame % SPINNER_FRAMES.length];
    const label = this.spinner.text ? `${this.spinner.text}…` : 'Working…';
    return '  ' + p.fg('spinner', glyph) + ' ' + p.fg('muted', label) + p.fg('dim', '   esc to cancel');
  }

  _paintSpinner() {
    const line = truncateAnsi(this._spinnerLine(), Math.max(4, this.cols - 1));
    if (!this.spinner.shown) {
      this.spinner.shown = true;
      this._setCursorHidden(true);
      this.write(line);
    } else {
      this.write('\r\x1b[2K' + line);
    }
    this.spinner.frame++;
  }

  startSpinner(text = 'Thinking') {
    this.stopSpinner();
    if (this.blockLines > 0) this.eraseBlock();
    this.spinner.text = text;
    this.spinner.frame = 0;
    this.spinner.shown = false;
    this.spinner.startedAt = Date.now();
    this.spinner.timer = setInterval(() => {
      if (!this.spinner.shown && Date.now() - this.spinner.startedAt < 110) return;
      this._paintSpinner();
    }, 80);
    if (this.spinner.timer.unref) this.spinner.timer.unref();
  }

  updateSpinner(text) {
    if (!this.spinner.timer) return;
    this.spinner.text = text;
    if (this.spinner.shown) this.write('\r\x1b[2K' + truncateAnsi(this._spinnerLine(), Math.max(4, this.cols - 1)));
  }

  // Stop and erase the spinner. Cursor visibility is restored; callers that
  // draw a modal block will hide it again through drawBlock().
  stopSpinner() {
    if (this.spinner.timer) {
      clearInterval(this.spinner.timer);
      this.spinner.timer = null;
    }
    if (this.spinner.shown) {
      this.write('\r\x1b[2K');
      this.spinner.shown = false;
      this._setCursorHidden(false);
    }
  }

  // -------------------------------------------------------------------------
  // Modals
  // -------------------------------------------------------------------------

  pick({ title = '', items = [], currentIndex = 0, hintPairs = null, maxRows = null, hintPrefix = null }) {
    if (!items || items.length === 0) return Promise.resolve(null);
    const rows = items.map((it) => (typeof it === 'string' ? { label: it } : it));
    let selected = Math.max(0, Math.min(currentIndex, rows.length - 1));
    this.stopSpinner();
    return new Promise((resolve) => {
      const prevHandler = this.keyHandler;
      const render = () => {
        const max = maxRows !== null ? maxRows : Math.max(1, Math.min(rows.length, this.rows - 6));
        const panel = buildMenuPanel({
          painter: this.painter,
          cols: this.cols,
          title,
          rows,
          selectedIndex: selected,
          hintPairs: hintPairs || [
            ['↑↓', 'move'],
            ['enter', 'select'],
            ['esc', 'cancel'],
          ],
          maxRows: max,
          hintPrefix,
        });
        this.drawBlock(panel.lines, { cursor: null });
      };
      const handler = (key) => {
        if (!key) return;
        if (key.name === 'up') selected = (selected - 1 + rows.length) % rows.length;
        else if (key.name === 'down') selected = (selected + 1) % rows.length;
        else if (key.name === 'home') selected = 0;
        else if (key.name === 'end') selected = rows.length - 1;
        else if (key.name === 'pageup') selected = Math.max(0, selected - 5);
        else if (key.name === 'pagedown') selected = Math.min(rows.length - 1, selected + 5);
        else if (key.name === 'text' && key.text) {
          const ch = key.text.toLowerCase();
          if (ch === 'k') selected = (selected - 1 + rows.length) % rows.length;
          else if (ch === 'j') selected = (selected + 1) % rows.length;
          else return;
        } else if (key.name === 'enter') {
          finish(selected);
          return;
        } else if (key.name === 'escape' || (key.name === 'ctrl' && key.key === 'c')) {
          finish(null);
          return;
        } else {
          return;
        }
        render();
      };
      const finish = (value) => {
        this.keyHandler = prevHandler || null;
        this.activeRedraw = null;
        this.eraseBlock();
        this._setCursorHidden(false);
        resolve(value);
      };
      this.keyHandler = handler;
      this.activeRedraw = render;
      render();
    });
  }

  askPermission({ toolName, approval }) {
    this.stopSpinner();
    return new Promise((resolve) => {
      const prevHandler = this.keyHandler;
      const bodyLines = Array.isArray(approval.lines) ? approval.lines : [String(approval.lines || '')];
      const render = () => {
        const panel = buildPermissionPanel({
          painter: this.painter,
          cols: this.cols,
          rows: this.rows,
          title: `permission · ${toolName}`,
          bodyLines,
          hintPairs: [
            ['y', 'allow once'],
            ['a', 'allow for session'],
            ['n', 'deny'],
          ],
        });
        this.drawBlock(panel.lines, { cursor: null });
      };
      const handler = (key) => {
        if (!key) return;
        if (key.name === 'escape' || (key.name === 'ctrl' && key.key === 'c')) return finish('deny');
        if (key.name === 'text' && key.text) {
          const ch = key.text.trim().toLowerCase()[0];
          if (ch === 'y') return finish('once');
          if (ch === 'a') return finish('session');
          if (ch === 'n' || ch === 'q') return finish('deny');
        }
        if (key.name === 'enter') return finish('deny');
      };
      const finish = (value) => {
        this.keyHandler = prevHandler || null;
        this.activeRedraw = null;
        this.eraseBlock();
        this._setCursorHidden(false);
        resolve(value);
      };
      this.keyHandler = handler;
      this.activeRedraw = render;
      render();
    });
  }
}
