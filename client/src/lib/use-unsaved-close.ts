import { useRef } from "react";
import { useAppDialog } from "@/components/AppDialog";
import { useSettingsDraft } from "./settings-drafts";

/** One dismissal path for Escape, scrim, close and cancel in draft editors. */
export function useUnsavedClose({
  dirty,
  busy = false,
  onClose,
  scopeKey,
}: {
  dirty: boolean;
  busy?: boolean;
  onClose: () => void;
  scopeKey?: string | number;
}) {
  useSettingsDraft({ dirty, busy });
  const { requestConfirmation, dialog } = useAppDialog(scopeKey);
  const current = useRef({ dirty, busy, onClose });
  current.current = { dirty, busy, onClose };

  const requestClose = () => {
    if (current.current.busy) return;
    if (!current.current.dirty) {
      current.current.onClose();
      return;
    }
    requestConfirmation({
      title: "舍弃未保存的修改？",
      description: "关闭后将丢失本次修改。",
      cancelLabel: "继续编辑",
      confirmLabel: "舍弃",
      danger: true,
      action: () => {
        if (!current.current.busy) current.current.onClose();
      },
    });
  };

  return { requestClose, closeDialog: dialog };
}
