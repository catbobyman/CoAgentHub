/**
 * 主视图路由（SPEC §12.2）：视图形态由选中对象自动决定，无模式切换。
 *
 * - Task / Conversation / 团队频道 → A 时间流（../room 的 TimelineRoom，契约
 *   props {target, api, hub}）；
 * - Workspace / Project / Agent / Repo → B 形态与资源页（../dashboard，17 号票）；
 * - Inbox → C 分屏（../inbox，18 号票）；
 * - 资源库：Teams 最小清单在本文件（团队频道时间流的唯一可达入口，broken 必须
 *   可见——16-api-surface.md §6 硬约束第 6 条）；Agents / Repos 清单在 ../dashboard
 *   （Agent/Repo 详情页的入口）；Skills / MCP / 设置 → 占位。
 */
import { useEffect, useState } from 'react';
import type { ApiClient, ApiErrorShape, TimelineHub } from '../api/contract.js';
import { toErrorShape } from '../api/client.js';
import { TimelineRoom } from '../room/index.js';
import {
  AgentDetail,
  AgentsLibrary,
  ProjectDashboard,
  RepoDetail,
  ReposLibrary,
  WorkspaceDashboard,
} from '../dashboard/index.js';
import { InboxView } from '../inbox/index.js';
import { NewWorkPage } from '../create/index.js';
import { TaskDiffView, TaskFileView } from '../diff/index.js';
import { SpaceDetail, SpacesLibrary } from '../spaces/index.js';
import { useT, type MessageKey } from '../i18n/index.js';
import type { LibrarySection, SelectedObject } from './routing.js';
import styles from './shell.module.css';

function Placeholder(props: { title: string; bodyKey: MessageKey; bodyParams?: Record<string, string | number> }) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{props.title}</h2>
      <p className={styles.placeholderBody}>{t(props.bodyKey, props.bodyParams)}</p>
    </div>
  );
}

interface TeamListItem {
  name: string;
}

interface BrokenTeamItem {
  name: string;
  code: string;
  message: string;
}

/** Teams 资源入口的最小清单：列出团队，点击进入频道时间流；broken 如实展示。 */
function TeamsLibrary(props: { api: ApiClient; onSelect: (selected: SelectedObject) => void }) {
  const t = useT();
  const [teams, setTeams] = useState<TeamListItem[] | null>(null);
  const [broken, setBroken] = useState<BrokenTeamItem[]>([]);
  const [error, setError] = useState<ApiErrorShape | null>(null);

  useEffect(() => {
    let cancelled = false;
    void props.api
      .get<{ teams: TeamListItem[]; broken: BrokenTeamItem[] }>('/api/teams')
      .then((r) => {
        if (cancelled) return;
        setTeams(r.teams);
        setBroken(r.broken);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toErrorShape(e));
      });
    return () => {
      cancelled = true;
    };
  }, [props.api]);

  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.library.teams')}</h2>
      <p className={styles.placeholderBody}>{t('shell.teams.hint')}</p>
      {error !== null ? (
        <p className={styles.treeError}>{t('shell.teams.loadError', { message: error.message })}</p>
      ) : null}
      {teams !== null ? (
        <div className={styles.teamsList}>
          {teams.length === 0 ? (
            <span className={styles.navEmpty}>{t('shell.teams.empty')}</span>
          ) : (
            teams.map((team) => (
              <button
                key={team.name}
                type="button"
                className={styles.teamItem}
                onClick={() => props.onSelect({ kind: 'team', name: team.name })}
              >
                <span className={styles.navItemText}>{team.name}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
      {broken.length > 0 ? (
        <div className={styles.brokenBlock}>
          <span className={styles.brokenTitle}>
            {t('shell.teams.brokenTitle', { count: broken.length })}
          </span>
          {broken.map((item) => (
            <span key={item.name}>
              {t('shell.teams.brokenItem', {
                name: item.name,
                code: item.code,
                message: item.message,
              })}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const LIBRARY_LABEL_KEYS: Record<LibrarySection, MessageKey> = {
  skills: 'shell.library.skills',
  mcp: 'shell.library.mcp',
  agents: 'shell.library.agents',
  teams: 'shell.library.teams',
  repos: 'shell.library.repos',
  spaces: 'shell.library.spaces',
};

export interface MainViewProps {
  selected: SelectedObject;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function MainView(props: MainViewProps) {
  const t = useT();
  const { selected } = props;
  switch (selected.kind) {
    case 'workspace':
      return <WorkspaceDashboard api={props.api} hub={props.hub} onSelect={props.onSelect} />;
    case 'project':
      return (
        <ProjectDashboard
          key={`project:${selected.id}`}
          projectRef={selected.id}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'inbox':
      return <InboxView api={props.api} hub={props.hub} onSelect={props.onSelect} />;
    case 'new-work':
      return <NewWorkPage api={props.api} onSelect={props.onSelect} />;
    case 'agent':
      return (
        <AgentDetail
          key={`agent:${selected.id}`}
          agentRef={selected.id}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'repo':
      return (
        <RepoDetail
          key={`repo:${selected.name}`}
          repoName={selected.name}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'space':
      return (
        <SpaceDetail
          key={`space:${selected.id}`}
          spaceRef={selected.id}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'settings':
      return <Placeholder title={t('shell.settings')} bodyKey="shell.main.settingsPlaceholder" />;
    case 'library':
      if (selected.section === 'teams') {
        return <TeamsLibrary api={props.api} onSelect={props.onSelect} />;
      }
      if (selected.section === 'agents') {
        return <AgentsLibrary api={props.api} hub={props.hub} onSelect={props.onSelect} />;
      }
      if (selected.section === 'repos') {
        return <ReposLibrary api={props.api} hub={props.hub} onSelect={props.onSelect} />;
      }
      if (selected.section === 'spaces') {
        return <SpacesLibrary api={props.api} hub={props.hub} onSelect={props.onSelect} />;
      }
      return (
        <Placeholder
          title={t(LIBRARY_LABEL_KEYS[selected.section])}
          bodyKey="shell.main.libraryPlaceholder"
          bodyParams={{ section: t(LIBRARY_LABEL_KEYS[selected.section]) }}
        />
      );
    case 'task':
      return (
        <TimelineRoom
          key={`task:${selected.id}`}
          target={{ kind: 'task', id: selected.id }}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'task-diff':
      return (
        <TaskDiffView
          // key 不含 file：同一现场内切文件不重挂，保住已拉取的变更清单
          key={`task-diff:${selected.id}:${selected.repo}`}
          taskId={selected.id}
          repo={selected.repo}
          file={selected.file}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'task-file':
      return (
        <TaskFileView
          key={`task-file:${selected.id}:${selected.path}`}
          taskId={selected.id}
          path={selected.path}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'conversation':
      return (
        <TimelineRoom
          key={`conversation:${selected.id}`}
          target={{ kind: 'conversation', id: selected.id }}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
    case 'team':
      return (
        <TimelineRoom
          key={`team:${selected.name}`}
          target={{ kind: 'team', name: selected.name }}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      );
  }
}
