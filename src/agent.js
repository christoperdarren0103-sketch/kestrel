import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getTool, TOOLS, READ_ONLY_TOOLS, toolDefinitions, summarizeTarget } from './tools/index.js';
import { walkFiles } from './tools/walk.js';
import { displayPath, isTermux } from './paths.js';
import { isAbortError, throwIfAborted, ProviderError } from './providers/http.js';

export const MAX_PROJECT_DOC_BYTES = 64 * 1024;

export async function loadProjectInstructions(cwd) {
  const candidates = ['KESTREL.md', '.kestrel/KESTREL.md', 'AGENTS.md'];
  for (const rel of candidates) {
    const file = path.join(cwd, rel);
    try {
      const st = await fsp.stat(file);
      if (!st.isFile()) continue;
      let text = await fsp.readFile(file, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > MAX_PROJECT_DOC_BYTES) {
        text = Buffer.from(text, 'utf8').subarray(0, MAX_PROJECT_DOC_BYTES).toString('utf8') + '\n… [truncated]';
      }
      return { source: rel, text: text.replace(/^\uFEFF/, '').trim() };
    } catch {
      // try next candidate
    }
  }
  return { source: '', text: '' };
}

export function buildSystemPrompt({
  cwd,
  planMode = false,
  projectInstructions = null,
  customPrompt = '',
  summary = '',
  model = '',
  providerLabel = '',
}) {
  const sections = [];
  sections.push(
    [
      'You are Kestrel, an agentic coding assistant running in the user\'s terminal.',
      'You help with real software work: reading and understanding codebases, writing and editing code, running commands, debugging, testing, and explaining what you find.',
      'Be direct, accurate, and concise. Do not pad answers with filler, restate the request, or invent files, APIs, or command results. If something fails, say what happened and what you tried.',
    ].join('\n'),
  );
  sections.push(
    [
      '# Environment',
      `- Workspace root: ${cwd}`,
      `- Platform: ${process.platform}${isTermux() ? ' (Android / Termux)' : ''}`,
      `- Shell: ${process.platform === 'win32' ? 'cmd.exe' : process.env.SHELL || '/bin/sh'}`,
      `- Date: ${new Date().toISOString().slice(0, 10)}`,
      `- Model: ${providerLabel ? `${providerLabel} / ` : ''}${model || 'unknown'}`,
      '- You have full filesystem access through your tools. Paths can be absolute, relative to the workspace, or start with ~. Reads outside the workspace ask the user first; writes and shell commands always ask unless pre-approved.',
    ].join('\n'),
  );
  sections.push(
    [
      '# How to work',
      '- Act on the request. When the user asks for a change, inspect the relevant files, make the change, and verify it when possible instead of only describing steps.',
      '- Read a file before editing it. Use edit_file for targeted changes and preserve surrounding code and style. Use write_file for new files or complete rewrites.',
      '- Prefer read_file, list_files, and grep over shell equivalents. Use run_command for tests, builds, git, package managers, and scripts.',
      '- Match the project\'s existing conventions, dependencies, and formatting. Do not add dependencies unless needed.',
      '- Keep commands non-interactive. If a command needs input, use flags or environment variables to avoid prompts.',
      '- When you make a tool call, do not also guess its result. Wait for the tool result before continuing.',
      '- After finishing, summarize what changed and how it was verified, briefly. Mention anything you could not verify or any risks.',
      '- If the request is ambiguous in a way that could cause wrong work, ask a short clarifying question. Otherwise make reasonable, reversible assumptions and state them.',
      '- Format answers for a terminal: short paragraphs, fenced code blocks with a language tag, and compact lists. Avoid huge tables unless they are genuinely useful.',
      '- Never expose secrets (API keys, tokens, passwords) in output or files.',
    ].join('\n'),
  );
  if (planMode) {
    sections.push(
      [
        '# Plan mode is ACTIVE (read-only)',
        'You may only inspect the project with read_file, list_files, and grep. Write, edit, and shell tools are unavailable.',
        'Research thoroughly, then present a concrete implementation plan: files to change, the approach, commands to verify, and open questions. Do not claim you made changes. The user will leave plan mode before you implement.',
      ].join('\n'),
    );
  }
  if (projectInstructions && projectInstructions.text) {
    sections.push(
      [
        `# Project instructions (${projectInstructions.source})`,
        'The following guidance comes from the project itself. Follow it unless it conflicts with the user\'s direct request or safety.',
        projectInstructions.text,
      ].join('\n'),
    );
  }
  if (summary) {
    sections.push(
      [
        '# Earlier conversation summary',
        'Older messages were compacted into this summary. Treat it as prior context. If a detail is needed, re-read files or ask.',
        summary,
      ].join('\n'),
    );
  }
  if (customPrompt && customPrompt.trim()) {
    sections.push(['# Additional user instructions', customPrompt.trim()].join('\n'));
  }
  return sections.join('\n\n');
}

function truncateText(s, max) {
  const str = String(s ?? '');
  return str.length > max ? `${str.slice(0, max)}\n… [${str.length - max} characters omitted]` : str;
}

export function conversationToText(messages, summary = '', maxChars = 60000) {
  const lines = [];
  if (summary) {
    lines.push('Existing summary from an earlier compaction:', summary, '');
  }
  for (const msg of messages || []) {
    const role = msg.role === 'assistant' ? 'ASSISTANT' : 'USER';
    for (const b of msg.content || []) {
      if (b.type === 'text' && b.text) lines.push(`${role}: ${b.text}`);
      else if (b.type === 'image') lines.push(`${role}: [image attached: ${b.name || b.mediaType || 'image'}]`);
      else if (b.type === 'tool_use') lines.push(`ASSISTANT CALLS TOOL ${b.name}: ${truncateText(JSON.stringify(b.input || {}), 1000)}`);
      else if (b.type === 'tool_result') {
        const content = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
        lines.push(`TOOL RESULT${b.is_error ? ' (ERROR)' : ''}: ${truncateText(content, 2200)}`);
      }
    }
    lines.push('');
  }
  let text = lines.join('\n').trim();
  if (text.length > maxChars) {
    const headLen = Math.floor(maxChars * 0.3);
    const tailLen = maxChars - headLen - 80;
    text = `${text.slice(0, headLen)}\n\n… [middle of transcript omitted] …\n\n${text.slice(-tailLen)}`;
  }
  return text;
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0 };
}

function addUsage(a, b) {
  a.inputTokens += Number(b && b.inputTokens) || 0;
  a.outputTokens += Number(b && b.outputTokens) || 0;
}

function toolResultBlock(call, content, isError = false) {
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    content: content || '(no output)',
    ...(isError ? { is_error: true } : {}),
  };
}

export class Agent {
  constructor({
    settings,
    config,
    provider,
    cwd = process.cwd(),
    session,
    checkpoints = null,
    hooks = {},
    tools = TOOLS,
    autoApprove = false,
    planMode = false,
  }) {
    if (!settings) throw new Error('Agent requires settings');
    if (!config) throw new Error('Agent requires config');
    if (!provider) throw new Error('Agent requires a provider');
    if (!session) throw new Error('Agent requires a session');
    this.settings = settings;
    this.config = config;
    this.provider = provider;
    this.cwd = cwd;
    this.session = session;
    this.checkpoints = checkpoints;
    this.hooks = hooks || {};
    this.tools = tools;
    this.autoApprove = Boolean(autoApprove);
    this.planMode = Boolean(planMode);
    this.sessionGrants = new Set();
  }

  _emit(name, payload) {
    const fn = this.hooks[name];
    if (typeof fn !== 'function') return;
    try {
      const r = fn(payload);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      // Rendering hooks must never break the agent loop.
    }
  }

  isPreapproved(toolName) {
    if (this.autoApprove) return true;
    const allow = (this.settings.permissions && this.settings.permissions.allow) || [];
    if (allow.includes('all') || allow.includes(toolName)) return true;
    return this.sessionGrants.has(toolName);
  }

  _toolContext() {
    return {
      cwd: this.cwd,
      settings: this.settings,
      config: this.config,
      session: this.session,
      checkpointsEnabled: Boolean(this.settings.checkpoints && this.checkpoints),
      recordChange:
        this.settings.checkpoints && this.checkpoints
          ? async (change) => this.checkpoints.record(this.session, change)
          : undefined,
    };
  }

  _systemPrompt(planMode, projectInstructions, tools) {
    return buildSystemPrompt({
      cwd: this.cwd,
      planMode,
      projectInstructions,
      customPrompt: this.settings.systemPrompt,
      summary: this.session.summary,
      model: this.settings.model,
      providerLabel: this.settings.preset ? this.settings.preset.label : this.settings.provider,
      tools,
    });
  }

  async runTurn(userBlocks, { signal } = {}) {
    const session = this.session;
    const beforeLen = session.messages.length;
    const beforeSummary = session.summary;
    const startTime = Date.now();
    const blocks = Array.isArray(userBlocks) ? userBlocks : [{ type: 'text', text: String(userBlocks) }];
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
    session.messages.push({ role: 'user', content: blocks });
    if (this.checkpoints) this.checkpoints.beginTurn();

    const planMode = this.planMode;
    const activeTools = planMode ? READ_ONLY_TOOLS : this.tools;
    const toolDefs = toolDefinitions(activeTools);
    const toolsByName = new Map(activeTools.map((t) => [t.name, t]));
    const projectInstructions = await loadProjectInstructions(this.cwd);
    const totalUsage = emptyUsage();
    let rounds = 0;
    let toolBatches = 0;
    let lastText = '';
    const toolCallsLog = [];

    try {
      while (true) {
        throwIfAborted(signal);
        rounds++;
        const roundIndex = rounds;
        this._emit('onThinking', { round: roundIndex });
        let result;
        try {
          result = await this.provider.stream({
            system: this._systemPrompt(planMode, projectInstructions, activeTools),
            messages: session.messages,
            tools: toolDefs,
            signal,
            onTextDelta: (delta) => {
              if (delta) this._emit('onTextDelta', delta);
            },
            onRetry: (info) => this._emit('onRetry', { ...info, phase: 'chat' }),
          });
        } catch (err) {
          throw err;
        }
        throwIfAborted(signal);
        const content = Array.isArray(result.content) ? result.content.filter(Boolean) : [];
        if (content.length === 0) {
          throw new ProviderError('The model returned an empty response.', {
            code: 'EMPTY_RESPONSE',
            retryable: true,
            hint: 'Try again, or switch models with /model.',
          });
        }
        const roundUsage = result.usage || emptyUsage();
        addUsage(totalUsage, roundUsage);
        this._emit('onTextEnd', {
          round: roundIndex,
          usage: roundUsage,
          stopReason: result.stopReason,
        });
        if (result.stopReason === 'max_tokens' || result.stopReason === 'length') {
          this._emit('onNotice', {
            level: 'warning',
            text: 'The response hit the output token limit. Ask Kestrel to continue, or raise maxTokens with `kestrel config set maxTokens 16384`.',
          });
        }
        session.messages.push({ role: 'assistant', content });
        const textBlocks = content.filter((b) => b.type === 'text' && b.text);
        const textNow = textBlocks.map((b) => b.text).join('\n\n');
        if (textNow) lastText = textNow;
        const toolUses = content.filter((b) => b.type === 'tool_use');
        if (toolUses.length === 0) break;

        if (toolBatches >= this.settings.maxToolRounds) {
          const results = toolUses.map((call) =>
            toolResultBlock(
              call,
              `Tool not executed: reached the limit of ${this.settings.maxToolRounds} tool rounds for one message. Summarize progress and ask the user how to continue.`,
              true,
            ),
          );
          session.messages.push({ role: 'user', content: results });
          this._emit('onNotice', {
            level: 'warning',
            text: `Reached the limit of ${this.settings.maxToolRounds} tool rounds. Send another message to continue.`,
          });
          break;
        }
        toolBatches++;
        const toolResults = [];
        for (const call of toolUses) {
          throwIfAborted(signal);
          const outcome = await this._executeToolCall(call, { planMode, toolsByName, signal });
          toolResults.push(outcome.resultBlock);
          toolCallsLog.push({
            name: call.name,
            input: call.input || {},
            ok: outcome.ok,
            denied: Boolean(outcome.denied),
            ...(outcome.error ? { error: outcome.error } : {}),
          });
        }
        session.messages.push({ role: 'user', content: toolResults });
      }

      const durationMs = Date.now() - startTime;
      const summary = {
        usage: totalUsage,
        durationMs,
        rounds,
        finalText: lastText,
        toolCalls: toolCallsLog,
      };
      this._emit('onTurnEnd', summary);
      return summary;
    } catch (err) {
      // Roll the conversation back to a valid state. File changes stay on disk
      // (and in checkpoints) so the user can inspect or /undo them.
      session.messages.length = beforeLen;
      session.summary = beforeSummary;
      throw err;
    }
  }

  async _executeToolCall(call, { planMode, toolsByName, signal }) {
    const name = call.name || '';
    const tool = toolsByName.get(name) || getTool(name);
    const availableInRound = toolsByName.has(name);
    const baseTarget = summarizeTarget(name, call.input || {});
    const fail = async (message, { denied = false, meta = 'error', tone = 'error' } = {}) => {
      const outcome = {
        ok: false,
        denied,
        error: message,
        display: {
          target: baseTarget,
          meta,
          tone,
          lines: message ? [{ text: message, tone }] : [],
        },
      };
      this._emit('onToolEnd', { call, outcome });
      return { ok: false, denied, error: message, resultBlock: toolResultBlock(call, message, true) };
    };
    const blockedByPlan = Boolean(planMode && !availableInRound && tool && tool.mutating);
    const planBlocked = async (target) => {
      const msg =
        'Plan mode is active (read-only), so this tool call was blocked. Continue researching with read_file, list_files, or grep, and include the proposed change in your plan. The user must turn plan mode off before changes can be made.';
      const outcome = {
        ok: false,
        denied: true,
        error: 'Blocked by plan mode (read-only).',
        display: {
          target,
          meta: 'blocked · plan mode',
          tone: 'warning',
          lines: [{ text: 'Plan mode is read-only. Press Shift+Tab or run /plan off to allow changes.', tone: 'warning' }],
        },
      };
      this._emit('onToolEnd', { call, outcome });
      return { ok: false, denied: true, error: 'Blocked by plan mode.', resultBlock: toolResultBlock(call, msg, true) };
    };

    if (!tool || (!availableInRound && !blockedByPlan)) {
      return fail(`Unknown or unavailable tool "${name}". Available tools: ${[...toolsByName.keys()].join(', ')}.`);
    }
    if (call._parse_error) {
      return fail(`${call._parse_error} No changes were made. Reissue the tool call with valid JSON.`);
    }
    if (blockedByPlan) return planBlocked(baseTarget);
    let plan;
    try {
      plan = await tool.prepare(call.input || {}, this._toolContext());
    } catch (err) {
      return fail(err && err.message ? err.message : String(err));
    }
    const target = (plan && plan.display && plan.display.target) || baseTarget;
    const needsPermission = plan.policy === 'mutate' || plan.policy === 'outside';

    if (plan.mutating && planMode) {
      return planBlocked(target);
    }

    if (needsPermission && !this.isPreapproved(tool.name)) {
      const decision = await this._askPermission({ call, tool, plan });
      if (decision !== 'allow') {
        const message = decision.message || 'Permission denied by the user. No changes were made.';
        const outcome = {
          ok: false,
          denied: true,
          error: decision.reason || 'Permission denied',
          display: {
            target,
            meta: 'denied',
            tone: 'warning',
            lines: [{ text: message, tone: 'warning' }],
          },
        };
        this._emit('onToolEnd', { call, outcome });
        return { ok: false, denied: true, error: message, resultBlock: toolResultBlock(call, message, true) };
      }
    }

    this._emit('onToolStart', { call, target });
    try {
      throwIfAborted(signal);
      const res = (await plan.execute({ signal, ctx: this._toolContext() })) || {};
      const display = res.display || {};
      const outcome = {
        ok: true,
        denied: false,
        display: {
          target: display.target || target,
          meta: display.meta || '',
          tone: display.tone || 'success',
          lines: Array.isArray(display.lines) ? display.lines : [],
        },
      };
      this._emit('onToolEnd', { call, outcome });
      return {
        ok: true,
        denied: false,
        resultBlock: toolResultBlock(call, typeof res.output === 'string' ? res.output : String(res.output ?? '')),
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      const message = err && err.message ? err.message : String(err);
      return fail(message, { meta: 'failed', tone: 'error' });
    }
  }

  async _askPermission({ call, tool, plan }) {
    const fn = this.hooks.requestPermission;
    if (typeof fn !== 'function') {
      return {
        message: `Permission required for ${tool.name}, but no interactive prompt is available. No changes were made. Re-run with --yes or add "${tool.name}" to permissions.allow.`,
        reason: 'permission required',
      };
    }
    let raw;
    try {
      raw = await fn({
        call,
        toolName: tool.name,
        tool,
        plan,
        approval: plan.approval || {
          kind: plan.policy === 'outside' ? 'outside' : 'mutate',
          title: plan.policy === 'outside' ? 'Access outside the workspace' : 'Confirm action',
          lines: [tool.name],
        },
      });
    } catch {
      raw = 'deny';
    }
    let decision = raw;
    let message = '';
    if (raw && typeof raw === 'object') {
      decision = raw.decision;
      message = raw.message || '';
    }
    if (decision === 'session') {
      this.sessionGrants.add(tool.name);
      return 'allow';
    }
    if (decision === 'once' || decision === 'allow') return 'allow';
    if (typeof raw === 'object' && raw.message) {
      return { message: raw.message, reason: raw.reason || 'permission denied' };
    }
    return { message: '', reason: '' };
  }

  async compact(focus = '', { signal } = {}) {
    const session = this.session;
    if (session.messages.length === 0 && !session.summary) {
      return { compacted: false, reason: 'empty' };
    }
    const transcript = conversationToText(session.messages, session.summary, 60000);
    const instruction = [
      'You are compacting a coding-agent conversation so work can continue with less context.',
      'Write a dense, factual summary that preserves:',
      '- The user\'s goal and constraints, including exact names, paths, commands, and versions.',
      '- What was discovered about the codebase and the environment.',
      '- Every file created, edited, or deleted and the nature of each change.',
      '- Tests/builds/commands run and their outcomes (pass/fail and relevant errors).',
      '- Decisions made, failed approaches, and anything still open or pending.',
      '- Any user preferences or project conventions that matter for next steps.',
      'Use short sections and bullets. Do not invent facts. If something is uncertain, say so.',
      focus ? `Focus especially on: ${focus}` : '',
      'Output only the summary text.',
    ]
      .filter(Boolean)
      .join('\n');
    const userText = `<conversation>\n${transcript}\n</conversation>\n\nSummarize the conversation above for continuing the work.`;
    const result = await this.provider.stream({
      system: instruction,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      tools: [],
      signal,
      onTextDelta: () => {},
      onRetry: (info) => this._emit('onRetry', { ...info, phase: 'compact' }),
    });
    const summary = (result.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!summary) throw new Error('The model returned an empty summary. Nothing was changed.');
    session.summary = summary;
    session.messages = [];
    return { compacted: true, summary, usage: result.usage || emptyUsage() };
  }

  async generateProjectDoc({ signal } = {}) {
    const snapshot = await buildProjectSnapshot(this.cwd);
    const system = [
      'You write KESTREL.md files: concise project guides that an AI coding agent reads before working in a repository.',
      'Use the provided snapshot only. Do not invent commands, paths, frameworks, or conventions you cannot see.',
      'If a build/test command is not visible, say where it would normally live or omit it rather than guessing.',
      'Structure (skip empty sections): # Project name, one-line overview, ## Stack, ## Commands (build/test/lint/run from manifests), ## Architecture & key files, ## Conventions, ## Gotchas.',
      'Keep it under 80 lines. Output Markdown only, with no outer code fence and no commentary.',
    ].join('\n');
    const result = await this.provider.stream({
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: snapshot }] }],
      tools: [],
      signal,
      onTextDelta: () => {},
      onRetry: (info) => this._emit('onRetry', { ...info, phase: 'init' }),
    });
    let text = (result.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    text = text.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/i, '').trim();
    if (!text) throw new Error('The model returned an empty document. Nothing was written.');
    return text + '\n';
  }
}

export async function buildProjectSnapshot(cwd, maxFiles = 250) {
  const name = path.basename(cwd) || cwd;
  const lines = [`Workspace: ${cwd}`, `Project directory: ${name}`, ''];
  let top = [];
  try {
    const entries = await fsp.readdir(cwd, { withFileTypes: true });
    top = entries
      .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {
    // ignore
  }
  lines.push('Top level:', top.join('  ') || '(empty)', '');
  let walked = { files: [], truncated: false };
  try {
    walked = await walkFiles(cwd, { maxFiles, includeHidden: false });
  } catch {
    // ignore
  }
  lines.push(`Files (${walked.files.length}${walked.truncated ? '+' : ''}):`);
  lines.push(walked.files.slice(0, 180).join('\n') || '(none)', '');
  const manifestNames = [
    'package.json',
    'pyproject.toml',
    'requirements.txt',
    'Cargo.toml',
    'go.mod',
    'Gemfile',
    'composer.json',
    'Makefile',
    'justfile',
    'README.md',
    'readme.md',
    'docker-compose.yml',
    'Dockerfile',
    'tsconfig.json',
  ];
  for (const f of manifestNames) {
    try {
      const full = path.join(cwd, f);
      const st = await fsp.stat(full);
      if (!st.isFile() || st.size > 100000) continue;
      let text = await fsp.readFile(full, 'utf8');
      if (text.length > 3500) text = text.slice(0, 3500) + '\n… [truncated]';
      lines.push(`--- ${f} ---`, text, '');
    } catch {
      // missing
    }
  }
  return truncateText(lines.join('\n'), 26000);
}
