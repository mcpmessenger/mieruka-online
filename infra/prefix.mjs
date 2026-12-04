/**
 * prefix.mjs — the name of the backend the infra scripts work on.
 *
 * Everything this repo deploys is named from one prefix: stacks <prefix>-foundation, -compute, -api; the
 * Project tag; the local secrets directory %USERPROFILE%/.<prefix>/. Set MIERUKA_PREFIX to choose another
 * copy of the backend (e.g. mieruka-online-test). "mieruka" itself is refused: that is the submitted,
 * frozen backend, and nothing in this repo deploys to it.
 */
import os from 'os';
import path from 'path';

export const PREFIX_PATTERN = /^mieruka-online(-[a-z0-9]+)?$/;   // the same pattern as the templates' Prefix parameter

export function resolvePrefix(value = process.env.MIERUKA_PREFIX) {
  const p = value === undefined || value === '' ? 'mieruka-online' : value;
  if (!PREFIX_PATTERN.test(p)) throw new Error(`MIERUKA_PREFIX "${p}" refused: it must match ${PREFIX_PATTERN} (the "mieruka" backend is frozen)`);
  return p;
}

export const PREFIX = resolvePrefix();
export const stackName = part => `${PREFIX}-${part}`;
export const localDir = () => path.join(os.homedir(), `.${PREFIX}`);
