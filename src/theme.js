// Curated terminal palettes. Restrained, high-contrast, and readable on both
// truecolor desktop terminals and Termux.

const THEMES = {
  ember: {
    label: 'Warm ink with copper accents',
    accent: '#E8A06B',
    accentStrong: '#FFB982',
    accentDim: '#9A6B4E',
    muted: '#9A938A',
    dim: '#6B655D',
    text: '#E9E4DC',
    bright: '#FFFFFF',
    border: '#4D4740',
    code: '#F1C58D',
    codeBg: '#2A2420',
    success: '#9CC48A',
    error: '#F0787F',
    warning: '#E6C27A',
    info: '#8DBDD8',
    tool: '#D9B38C',
    selectionBg: '#E8A06B',
    selectionFg: '#1C1612',
    add: '#9CC48A',
    del: '#F0787F',
    addBg: '#1E2A1C',
    delBg: '#32201F',
    spinner: '#E8A06B',
  },
  tide: {
    label: 'Cool slate with sea-glass accents',
    accent: '#73C7C0',
    accentStrong: '#9BE3DC',
    accentDim: '#4E8C88',
    muted: '#93A0A6',
    dim: '#637077',
    text: '#E2E8EA',
    bright: '#FFFFFF',
    border: '#3D4B50',
    code: '#A8DFD9',
    codeBg: '#1D2A2C',
    success: '#9CC48A',
    error: '#F0787F',
    warning: '#E6C27A',
    info: '#8FB8F5',
    tool: '#9BCAD0',
    selectionBg: '#73C7C0',
    selectionFg: '#0E1A1B',
    add: '#9CC48A',
    del: '#F0787F',
    addBg: '#1B2A22',
    delBg: '#302022',
    spinner: '#73C7C0',
  },
  mono: {
    label: 'High-contrast monochrome',
    accent: '#F2F2F2',
    accentStrong: '#FFFFFF',
    accentDim: '#A8A8A8',
    muted: '#A0A0A0',
    dim: '#6E6E6E',
    text: '#E6E6E6',
    bright: '#FFFFFF',
    border: '#585858',
    code: '#F2F2F2',
    codeBg: '#2B2B2B',
    success: '#E6E6E6',
    error: '#FFFFFF',
    warning: '#D0D0D0',
    info: '#C4C4C4',
    tool: '#DADADA',
    selectionBg: '#E6E6E6',
    selectionFg: '#111111',
    add: '#FFFFFF',
    del: '#A8A8A8',
    addBg: '#262626',
    delBg: '#1C1C1C',
    spinner: '#FFFFFF',
  },
};

export const THEME_NAMES = Object.keys(THEMES);

export function getTheme(name) {
  return THEMES[name] || THEMES.ember;
}

function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  }
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export class Painter {
  constructor({ theme = 'ember', color = true } = {}) {
    this.palette = getTheme(theme);
    this.color = Boolean(color);
  }

  // Paint using a named palette token or a #rrggbb value.
  fg(color, text, { bold = false, dim = false, italic = false, underline = false, strike = false } = {}) {
    if (!this.color) return String(text);
    const hex = this.palette[color] || color;
    let code = '';
    if (bold) code += '\x1b[1m';
    if (dim) code += '\x1b[2m';
    if (italic) code += '\x1b[3m';
    if (underline) code += '\x1b[4m';
    if (strike) code += '\x1b[9m';
    if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex)) {
      const [r, g, b] = hexToRgb(hex);
      code += `\x1b[38;2;${r};${g};${b}m`;
    }
    return `${code}${text}\x1b[0m`;
  }

  bg(bgColor, text, { fg = null, bold = false, dim = false, underline = false } = {}) {
    if (!this.color) return String(text);
    let code = '';
    if (bold) code += '\x1b[1m';
    if (dim) code += '\x1b[2m';
    if (underline) code += '\x1b[4m';
    if (fg) {
      const hex = this.palette[fg] || fg;
      if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex)) {
        const [r, g, b] = hexToRgb(hex);
        code += `\x1b[38;2;${r};${g};${b}m`;
      }
    }
    const bhex = this.palette[bgColor] || bgColor;
    if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(bhex)) {
      const [r, g, b] = hexToRgb(bhex);
      code += `\x1b[48;2;${r};${g};${b}m`;
    }
    return `${code}${text}\x1b[0m`;
  }

  fgBg(bgColor, text, opts = {}) {
    return this.bg(bgColor, text, opts);
  }

  bold(text) {
    return this.color ? `\x1b[1m${text}\x1b[22m` : String(text);
  }

  dim(text) {
    return this.color ? `\x1b[2m${text}\x1b[22m` : String(text);
  }

  italic(text) {
    return this.color ? `\x1b[3m${text}\x1b[23m` : String(text);
  }

  underline(text) {
    return this.color ? `\x1b[4m${text}\x1b[24m` : String(text);
  }

  reset() {
    return this.color ? '\x1b[0m' : '';
  }

  // Map a tone name to a palette token.
  tone(tone, text, opts = {}) {
    const map = {
      accent: 'accent',
      strong: 'accentStrong',
      muted: 'muted',
      dim: 'dim',
      text: 'text',
      error: 'error',
      success: 'success',
      warning: 'warning',
      info: 'info',
      tool: 'tool',
      code: 'code',
      add: 'add',
      del: 'del',
      border: 'border',
    };
    const token = map[tone] || tone;
    if (tone === 'add') return this.bg('addBg', this.fg('add', text, opts));
    if (tone === 'del') return this.bg('delBg', this.fg('del', text, opts));
    return this.fg(token, text, opts);
  }
}

export function shouldUseColor({ stream = process.stdout, noColor = false, env = process.env } = {}) {
  if (noColor) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR === '0') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream && stream.isTTY);
}
