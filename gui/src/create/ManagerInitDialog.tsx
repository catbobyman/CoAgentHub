/**
 * 初始化 Manager 弹窗（28 号票三档 3B；shell/Dialog 原语承载）。
 *
 * ## 为什么是「表单 + 人确认」而不是一键盲建
 *
 * Manager 是 Workspace 单例，而 `POST /api/manager` 是**幂等**的：已存在就原样
 * 返回既有记录（200 + `created:false`），传不同的 vendor/cwd 既不生效也不报错
 * （schemas.ts:411-416）。也就是说建完再想换厂商或工作目录，这条端点帮不上忙——
 * 换它们等于换会话作用域，之前的对话历史会看不见（SPEC §2 约束 4）。
 * 一键盲建把这个"定了就改不了"的决定替人做了，所以这里必须让人看一眼再按。
 *
 * ## 预填来自 404
 *
 * `GET /api/manager` 在 Manager 不在位时返 **404**，并把 `details.defaults`
 * （name / vendor / cwd）一起带回来——这里 404 是预期路径，不是故障。
 *
 * ## cwd 自己再严一层
 *
 * schema 用 `path.isAbsolute`，在 Windows 上 `\foo` 能过；见 create-logic.ts 的
 * {@link isAbsoluteWorkdir}。
 */
import { useEffect, useState } from 'react';
import { toErrorShape } from '../api/client.js';
import type { ApiErrorShape } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import { Dialog } from '../shell/Dialog.js';
import {
  DEFAULT_MANAGER_VENDOR,
  MANAGER_CWD_MAX,
  MANAGER_NAME_MAX,
  VENDOR_IDS,
  buildManagerPayload,
  isAbsoluteWorkdir,
  managerDefaultsOf,
  managerInitSubmittable,
  type ManagerEnsureResponse,
  type VendorId,
} from './create-logic.js';
import { ErrorShapeBox } from './bits.js';
import type { ManagerInitDialogProps } from './types.js';
import styles from './create.module.css';

export function ManagerInitDialog(props: ManagerInitDialogProps) {
  const t = useT();
  const { api, open, onClose, onDone } = props;

  const [name, setName] = useState('');
  const [vendor, setVendor] = useState<VendorId>(DEFAULT_MANAGER_VENDOR);
  const [cwd, setCwd] = useState('');
  const [autoStart, setAutoStart] = useState(true);
  const [defaultsLoading, setDefaultsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kernelError, setKernelError] = useState<ApiErrorShape | null>(null);

  // 打开时取预填值。404（Manager 不在位）是预期路径——defaults 就埋在它的
  // details 里；万一 200（并发下别处刚建好）则拿既有记录当预填，形状同为
  // {name, vendor, cwd}，所以能过同一个提取器。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setDefaultsLoading(true);
    const apply = (defaults: { name: string; vendor: VendorId; cwd: string }): void => {
      setName(defaults.name);
      setVendor(defaults.vendor);
      setCwd(defaults.cwd);
      setDefaultsLoading(false);
    };
    void api.get<Record<string, unknown>>('/api/manager').then(
      (record) => {
        if (cancelled) return;
        apply(managerDefaultsOf({ defaults: record }));
      },
      (error: unknown) => {
        if (cancelled) return;
        apply(managerDefaultsOf(toErrorShape(error).details));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, open]);

  const submittable = managerInitSubmittable({ cwd });
  /** 已经打了字但还不是完整绝对路径时才提示，别一打开就红 */
  const cwdInvalid = cwd.trim() !== '' && !isAbsoluteWorkdir(cwd);

  async function submit(): Promise<void> {
    if (busy || !submittable) return;
    setBusy(true);
    setKernelError(null);
    try {
      const result = await api.post<ManagerEnsureResponse>(
        '/api/manager',
        buildManagerPayload({ name, vendor, cwd, autoStart }),
      );
      // 不做乐观更新：Manager 在不在位由 /api/status 重拉说了算（调用方负责）
      onDone(result.created);
      onClose();
    } catch (error: unknown) {
      setKernelError(toErrorShape(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title={t('create.manager.initTitle')} onClose={onClose}>
      <form
        className={styles.dialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {/* 单例 + 定了改不了：这句必须在按下去之前就看得见 */}
        <p className={styles.managerMissing}>{t('create.manager.singletonNote')}</p>

        {defaultsLoading ? <p className={styles.loading}>{t('create.manager.defaultsLoading')}</p> : null}

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="manager-init-name">
            {t('create.manager.nameLabel')}
          </label>
          <input
            id="manager-init-name"
            className={styles.textInput}
            value={name}
            maxLength={MANAGER_NAME_MAX}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="manager-init-vendor">
            {t('create.manager.vendorLabel')}
          </label>
          <select
            id="manager-init-vendor"
            className={styles.textInput}
            value={vendor}
            disabled={busy}
            onChange={(event) => setVendor(event.target.value as VendorId)}
          >
            {VENDOR_IDS.map((id) => (
              // 厂商 id 是产品名词，原样展示
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="manager-init-cwd">
            {t('create.manager.cwdLabel')}
          </label>
          <input
            id="manager-init-cwd"
            className={styles.textInput}
            value={cwd}
            maxLength={MANAGER_CWD_MAX}
            disabled={busy}
            required
            onChange={(event) => setCwd(event.target.value)}
          />
          <p className={styles.fieldHint}>{t('create.manager.cwdHint')}</p>
          {cwdInvalid ? (
            <p className={styles.blockerNote}>{t('create.manager.cwdAbsolute')}</p>
          ) : null}
        </div>

        <label className={styles.radioRow}>
          <input
            type="checkbox"
            checked={autoStart}
            disabled={busy}
            onChange={(event) => setAutoStart(event.target.checked)}
          />
          <span>{t('create.manager.autoStart')}</span>
        </label>

        {kernelError !== null ? (
          <ErrorShapeBox titleKey="create.error.title" shape={kernelError} />
        ) : null}

        <div className={styles.actionRow}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || !submittable}
          >
            {busy ? t('create.manager.pending') : t('create.manager.initSubmit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={onClose}>
            {t('create.manager.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
