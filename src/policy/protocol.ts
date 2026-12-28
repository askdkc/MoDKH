import { macDirectory } from '../mac.ts';
import fs from 'node:fs';
import path from 'node:path';
import { ToolError, type ToolCall } from '../agent/types.ts';
import { configDir } from '../cli/config.ts';
import { sha256 } from '../lisp/runtime.ts';
import { prepareCommand } from '../tools/job-tools.ts';
import { resolveInRoot } from '../tools/guard.ts';
import { outsideWorkspace } from '../sandbox/launch.ts';
import { policy } from './engine.ts';

export const actions = ['file.read', 'file.write', 'process.exec', 'network.connect', 'database.read',
  'database.write', 'memory.read', 'memory.write', 'agent.spawn', 'agent.inspect', 'agent.stop', 'credential.use'] as const;
type Action = typeof actions[number];
export interface Operation { action: Action; resource: string }
interface Rule extends Operation { effect: 'allow' | 'deny' | 'ask'; role?: string }
export interface Profile {
  rules: Rule[];
  expires: number;
  tokens: number;
  costMicros: number;
  microsPerToken: number;
  maxChildren: number;
  auditSocket?: string;
  brokerSocket?: string;
  traceSocket?: string;
}
function invalid(): never { throw new ToolError('DENIED', 'Invalid or unsupported policy input'); }

export function loadProfile(root: string): Profile | undefined {
  const file = process.env.MODKH_POLICY;
  if (file === undefined) return;
  if (!path.isAbsolute(file) || !outsideWorkspace(root, file) || !outsideWorkspace(root, configDir())) invalid();
  if (macDirectory && !outsideWorkspace(root, macDirectory)) invalid();
  if (process.env.MODKH_POLICY_DIR && !outsideWorkspace(root, process.env.MODKH_POLICY_DIR)) invalid();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = ['expires','tokens','costMicros','microsPerToken','maxChildren'];
  const sockets = ['auditSocket','brokerSocket','traceSocket'];
  const validEndpoint = (value: unknown) => {
    if (typeof value !== 'string') return false;
    if (path.isAbsolute(value)) return true;
    const endpoint = URL.parse(value);
    return endpoint?.protocol === 'https:' && endpoint.origin === value &&
      ['MODKH_MTLS_CA','MODKH_MTLS_CERT','MODKH_MTLS_KEY'].every(k => {
        const file = process.env[k];
        return file && path.isAbsolute(file) && outsideWorkspace(root, file);
      });
  };
  if (!raw || Object.keys(raw).some(k => ![...keys, ...sockets, 'rules'].includes(k)) ||
      keys.some(k => !Number.isSafeInteger(raw[k]) || raw[k] < 1) ||
      sockets.some(k => raw[k] !== undefined && !validEndpoint(raw[k])) ||
      !Array.isArray(raw.rules)) invalid();
  for (const rule of raw.rules) {
    if (!rule || Object.keys(rule).some(k => !['action','effect','resource','role'].includes(k)) ||
        !actions.includes(rule.action) || !['allow','deny','ask'].includes(rule.effect) ||
        typeof rule.resource !== 'string' || !rule.resource ||
        (rule.role !== undefined && (typeof rule.role !== 'string' || !rule.role))) invalid();
  }
  return raw;
}

export function operation(call: ToolCall, root: string): Operation {
  const args = call.args;
  switch (call.name) {
    case 'read_file': case 'list_files': case 'search_files': case 'view_image': case 'create_file': case 'edit_file': {
      const base = fs.realpathSync(root);
      const target = resolveInRoot(base, (['list_files','search_files'].includes(call.name) && !args.path) ? '.' : args.path);
      const resource = path.relative(base, target) || '.';
      let current = base;
      for (const part of resource.split(path.sep)) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (stat && fs.realpathSync.native(current) !== current) invalid();
        if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink !== 1)) invalid();
      }
      return { action: call.name === 'create_file' || call.name === 'edit_file' ? 'file.write' : 'file.read', resource };
    }
    case 'run_command': {
      const command = prepareCommand(args, root);
      if (args.run_in_background || fs.realpathSync(command.cwd) !== command.cwd) invalid();
      return { action: 'process.exec', resource: JSON.stringify([command.shell ?? 'default', command.cwdRel, command.command]) };
    }
    case 'fetch_url': return { action: 'network.connect', resource: new URL(String(args.url)).origin };
    case 'run_subagent': case 'start_subagent':
      if (typeof args.pluginId !== 'string') invalid();
      return { action: 'agent.spawn', resource: args.pluginId };
    case 'list_subagents': case 'list_subagent_runs': case 'subagent_output': case 'job_list': case 'job_output':
      return { action: 'agent.inspect', resource: call.name };
    case 'job_kill': case 'cancel_subagent': return { action: 'agent.stop', resource: call.name };
    default: invalid();
  }
}

export function permission(profile: Profile, op: Operation, role?: string) {
  const matches = profile.rules.filter(r => r.action === op.action && (!r.role || r.role === role) &&
    (r.resource === op.resource || r.resource === '*' || (op.action.startsWith('file.') &&
      r.resource.endsWith('/**') && op.resource.startsWith(r.resource.slice(0, -2)))));
  const denied = matches.some(r => r.effect === 'deny');
  const grant = (scope?: string) => policy().decide('capability', Number(actions.includes(op.action)),
    Number(matches.some(r => r.role === scope && r.effect !== 'deny')), 1, Number(denied));
  return { parent: grant(), child: role ? grant(role) : 1, denied, ask: matches.some(r => r.effect === 'ask') };
}

// A shell or recursive search can observe the entire working tree. An exact
// file grant cannot authorize that wider access, even after confirmation.
export function treeReadable(profile: Profile, role?: string) {
  const rules = profile.rules.filter(r => r.action === 'file.read' && (!r.role || r.role === role));
  return !rules.some(r => r.effect !== 'allow') && rules.some(r => !r.role && r.resource === '*')
    && (!role || rules.some(r => r.role === role && r.resource === '*'));
}

export function operationDigest(call: ToolCall, agent: string, op: Operation) {
  return sha256(JSON.stringify([agent, call.id, call.name, op.action, op.resource, call.args]));
}
