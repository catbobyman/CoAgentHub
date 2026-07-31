import { VENDOR_IDS, type VendorId } from '../kernel/adapters/types.js';
import { AGENT_ROLES, AGENT_STATES, type AgentRole, type AgentState } from '../kernel/agents/types.js';
import {
  PROJECT_STATUSES,
  type ProjectStatus,
} from '../kernel/projects/state-machine.js';
import { SPACE_KINDS, SPACE_STATUSES, type SpaceKind, type SpaceStatus } from '../kernel/spaces/state-machine.js';
import { TASK_STATUSES, type TaskStatus } from '../kernel/tasks/state-machine.js';
import { TEAM_MEMBER_ROLES, type TeamMemberRole } from '../kernel/teams/types.js';
import { CoagentError } from '../shared/errors.js';

const TASK_ORDERS = ['asc', 'desc'] as const;
export type TaskOrder = (typeof TASK_ORDERS)[number];

function assertOptionValue<const Values extends readonly string[]>(
  flag: string,
  raw: unknown,
  values: Values,
): Values[number] | undefined {
  if (raw === undefined) return undefined;
  const value = String(raw);
  if ((values as readonly string[]).includes(value)) return value as Values[number];
  throw new CoagentError(
    'invalid_request',
    `${flag} 只能是 ${values.join(' / ')}，实得 "${value}"。`,
    { details: { flag, value, allowed: [...values] } },
  );
}

export const assertVendorOption = (raw: unknown): VendorId | undefined =>
  assertOptionValue('--vendor', raw, VENDOR_IDS);

export const assertAgentRoleOption = (raw: unknown): AgentRole | undefined =>
  assertOptionValue('--role', raw, AGENT_ROLES);

export const assertTeamMemberRoleOption = (raw: unknown): TeamMemberRole | undefined =>
  assertOptionValue('--role', raw, TEAM_MEMBER_ROLES);

export const assertAgentStateOption = (raw: unknown): AgentState | undefined =>
  assertOptionValue('--state', raw, AGENT_STATES);

export const assertProjectStatusOption = (raw: unknown): ProjectStatus | undefined =>
  assertOptionValue('--status', raw, PROJECT_STATUSES);

export const assertTaskStatusOption = (raw: unknown): TaskStatus | undefined =>
  assertOptionValue('--status', raw, TASK_STATUSES);

export const assertTaskOrderOption = (raw: unknown): TaskOrder | undefined =>
  assertOptionValue('--order', raw, TASK_ORDERS);

export const assertSpaceKindOption = (raw: unknown): SpaceKind | undefined =>
  assertOptionValue('--kind', raw, SPACE_KINDS);

export const assertSpaceStatusOption = (raw: unknown): SpaceStatus | undefined =>
  assertOptionValue('--status', raw, SPACE_STATUSES);
