// Translate raw terminal input into small, normalized key events.

const CSI_RE = /^\x1b\[([0-9;?]*)([A-Za-z~])/;

export class KeyParser {
  constructor() {
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += chunk;
    const events = [];
    while (this.buffer.length > 0) {
      const b = this.buffer;
      if (b[0] === '\x1b') {
        // Bracketed paste
        if (b.startsWith('\x1b[200~')) {
          const end = b.indexOf('\x1b[201~', 6);
          if (end === -1) break; // wait for the rest of the paste
          events.push({ name: 'paste', text: b.slice(6, end) });
          this.buffer = b.slice(end + 6);
          continue;
        }
        if (b.startsWith('\x1b[201~')) {
          this.buffer = b.slice(6);
          continue;
        }
        if (b.length === 1) {
          events.push({ name: 'escape' });
          this.buffer = '';
          break;
        }
        // Shift/Alt+Enter and common modifyOtherKeys variants.
        if (b.startsWith('\x1b[13;2u') || b.startsWith('\x1b[13;2~') || b.startsWith('\x1b[27;2;13~')) {
          const len = b.startsWith('\x1b[13;2u') ? 7 : b.startsWith('\x1b[13;2~') ? 7 : 11;
          events.push({ name: 'newline' });
          this.buffer = b.slice(len);
          continue;
        }
        if (b.startsWith('\x1b\r') || b.startsWith('\x1b\n')) {
          events.push({ name: 'newline' });
          this.buffer = b.slice(2);
          continue;
        }
        if (b.startsWith('\x1b\x7f') || b.startsWith('\x1b\x08')) {
          events.push({ name: 'word-backspace' });
          this.buffer = b.slice(2);
          continue;
        }
        if (b.startsWith('\x1b[Z')) {
          events.push({ name: 'shift-tab' });
          this.buffer = b.slice(3);
          continue;
        }
        if (b.startsWith('\x1bO')) {
          if (b.length < 3) break;
          const c = b[2];
          const map = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' };
          if (map[c]) events.push({ name: map[c] });
          this.buffer = b.slice(3);
          continue;
        }
        if (b.startsWith('\x1b[')) {
          const m = CSI_RE.exec(b);
          if (m) {
            const params = m[1] || '';
            const final = m[2];
            events.push(csiEvent(params, final));
            this.buffer = b.slice(m[0].length);
            continue;
          }
          // Could be an incomplete CSI sequence split across reads.
          if (b.length <= 24 && /^\x1b\[[0-9;?]*$/.test(b)) break;
          // Unknown/invalid escape: drop the ESC and keep going.
          this.buffer = b.slice(1);
          continue;
        }
        // Alt+letter shortcuts we care about.
        const alt = b[1];
        if (alt === 'b' || alt === 'B') {
          events.push({ name: 'word-left' });
          this.buffer = b.slice(2);
          continue;
        }
        if (alt === 'f' || alt === 'F') {
          events.push({ name: 'word-right' });
          this.buffer = b.slice(2);
          continue;
        }
        // Unrecognized escape (likely Alt+key or a stray ESC): ignore the pair.
        this.buffer = b.slice(b.length >= 2 ? 2 : 1);
        continue;
      }

      const ch = b[0];
      const code = ch.charCodeAt(0);
      if (code === 13) {
        events.push({ name: 'enter' });
        this.buffer = b.slice(1);
        continue;
      }
      if (code === 10) {
        events.push({ name: 'newline' });
        this.buffer = b.slice(1);
        continue;
      }
      if (code === 9) {
        events.push({ name: 'tab' });
        this.buffer = b.slice(1);
        continue;
      }
      if (code === 127 || code === 8) {
        events.push({ name: 'backspace' });
        this.buffer = b.slice(1);
        continue;
      }
      if (code < 32) {
        // Ctrl+letter (1..26) or other control char.
        if (code >= 1 && code <= 26) {
          const letter = String.fromCharCode(code + 96);
          events.push({ name: 'ctrl', key: letter });
        }
        this.buffer = b.slice(1);
        continue;
      }
      // Gather printable text until the next control character or ESC.
      let end = 1;
      while (end < b.length) {
        const c = b.charCodeAt(end);
        if (c < 32 || c === 127 || b[end] === '\x1b') break;
        end++;
      }
      events.push({ name: 'text', text: b.slice(0, end) });
      this.buffer = b.slice(end);
    }
    return events;
  }
}

function csiEvent(params, final) {
  const parts = params.split(';');
  const mod = parts[1] ? Number(parts[1]) : 1;
  const ctrlOrAlt = mod === 5 || mod === 3 || mod === 7;
  switch (final) {
    case 'A':
      return { name: 'up' };
    case 'B':
      return { name: 'down' };
    case 'C':
      return { name: ctrlOrAlt ? 'word-right' : 'right' };
    case 'D':
      return { name: ctrlOrAlt ? 'word-left' : 'left' };
    case 'H':
      return { name: 'home' };
    case 'F':
      return { name: 'end' };
    case 'Z':
      return { name: 'shift-tab' };
    case '~': {
      const num = Number(parts[0]);
      if (num === 1 || num === 7) return { name: 'home' };
      if (num === 4 || num === 8) return { name: 'end' };
      if (num === 3) return { name: 'delete' };
      if (num === 5) return { name: 'pageup' };
      if (num === 6) return { name: 'pagedown' };
      if (num === 13 && mod === 2) return { name: 'newline' };
      if (num === 27 && mod === 2) return { name: 'newline' };
      if (num === 13) return { name: 'enter' };
      return { name: 'noop' };
    }
    default:
      return { name: 'noop' };
  }
}
