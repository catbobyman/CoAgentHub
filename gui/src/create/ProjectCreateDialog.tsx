/**
 * 新建项目弹窗（28 号票一档；shell/Dialog 原语承载，裁决 5）。
 *
 * 字段只有名称（必填 ≤200）+ 目标（可选，裁决 4）——原型里的「仓库目录」
 * 「执行策略」在内核 createProjectSchema 里无对应物，属原型虚构，弃。
 *
 * 提交 POST /api/projects {name, goal?, activate:true}；内核的 POST 处理器把
 * ProjectRecord 摊平在顶层返回（project-routes.ts：res.status(201).json(project)），
 * 这里只取 id。成功后 onSelect({kind:'project', id}) + onClose 并清空表单；
 * 失败原样展示错误体，表单内容保留。取消/Esc/backdrop 由 Dialog 原语负责。
 */
import { useState } from 'react';
import { toErrorShape } from '../api/client.js';
import type { ApiErrorShape } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import { Dialog } from '../shell/Dialog.js';
import { PROJECT_NAME_MAX, buildProjectPayload, projectNameValid } from './create-logic.js';
import { ErrorShapeBox } from './bits.js';
import type { ProjectCreateDialogProps } from './types.js';
import styles from './create.module.css';

/** POST /api/projects 响应（ProjectRecord 摊平在顶层）的最小投影。 */
interface ProjectCreatedProjection {
  id: string;
}

export function ProjectCreateDialog(props: ProjectCreateDialogProps) {
  const t = useT();
  const { api, open, onClose, onSelect } = props;

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [kernelError, setKernelError] = useState<ApiErrorShape | null>(null);

  const submittable = projectNameValid(name);

  async function submit(): Promise<void> {
    if (busy || !submittable) return;
    setBusy(true);
    setKernelError(null);
    try {
      const project = await api.post<ProjectCreatedProjection>(
        '/api/projects',
        buildProjectPayload({ name, goal }),
      );
      // 成功即清空表单再收弹窗——下次打开是一张白纸；失败分支不清，内容保留
      setName('');
      setGoal('');
      onSelect({ kind: 'project', id: project.id });
      onClose();
    } catch (error: unknown) {
      setKernelError(toErrorShape(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title={t('create.project.title')} onClose={onClose}>
      <form
        className={styles.dialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="create-project-name">
            {t('create.project.nameLabel')}
          </label>
          <input
            id="create-project-name"
            className={styles.textInput}
            value={name}
            maxLength={PROJECT_NAME_MAX}
            placeholder={t('create.project.namePlaceholder')}
            disabled={busy}
            required
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="create-project-goal">
            {t('create.project.goalLabel')}
          </label>
          <textarea
            id="create-project-goal"
            className={styles.goalInput}
            value={goal}
            placeholder={t('create.project.goalPlaceholder')}
            disabled={busy}
            onChange={(event) => setGoal(event.target.value)}
          />
        </div>

        {kernelError !== null ? (
          <ErrorShapeBox titleKey="create.project.errorTitle" shape={kernelError} />
        ) : null}

        <div className={styles.actionRow}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || !submittable}
          >
            {busy ? t('create.project.submitting') : t('create.project.submit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={onClose}>
            {t('create.project.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
