import { readFileTool, listFilesTool } from './read.js';
import { grepTool } from './search.js';
import { writeFileTool } from './write.js';
import { editFileTool } from './edit.js';
import { runCommandTool } from './shell.js';

export const TOOLS = [readFileTool, listFilesTool, grepTool, editFileTool, writeFileTool, runCommandTool];

export const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export const READ_ONLY_TOOLS = TOOLS.filter((t) => !t.mutating);

export function getTool(name) {
  return TOOL_MAP.get(name) || null;
}

export function toolDefinitions(tools = TOOLS) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

export function summarizeTarget(name, input) {
  const tool = getTool(name);
  if (tool && typeof tool.target === 'function') {
    try {
      return tool.target(input || {}) || '';
    } catch {
      return '';
    }
  }
  return '';
}
