/** 占位实现：3B 由 impl-3b-inspector 落地。分发契约见 ./Inspector.tsx。 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';

export interface ConversationInspectorProps {
  conversationId: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function ConversationInspector(_props: ConversationInspectorProps) {
  const t = useT();
  return <p>{t('inspector.conversation.loading')}</p>;
}
