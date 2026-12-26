import { useRef } from "react";
import { useAppDialog, type ConfirmationOptions } from "@/components/AppDialog";
import { useSettingsDraft } from "./settings-drafts";

const discardConfirmation = {
  title: "舍弃未保存的修改？",
  description: "关闭后将丢失本次修改。",
  confirmLabel: "舍弃",
};

/** One dismissal path for Escape, scrim, close and cancel in draft editors. */
export function useUnsavedClose({
  dirty,
  busy = false,
  onClose,
  scopeKey,
  confirmation = discardConfirmation,
}: {
  dirty: boolean;
  busy?: boolean;
  onClose: () => void;
  scopeKey?: string | number;
  confirmation?: Pick<ConfirmationOptions, "title" | "description" | "confirmLabel">;
}) {
  useSettingsDraft({ dirty, busy });
  const { requestConfirmation, dialog } = useAppDialog(scopeKey);
  const current = useRef({ dirty, busy, onClose, confirmation });
  current.current = { dirty, busy, onClose, confirmation };

  const requestClose = () => {
    if (current.current.busy) return;
    if (!current.current.dirty) {
      current.current.onClose();
      return;
    }
    requestConfirmation({
      ...current.current.confirmation,
      cancelLabel: "继续编辑",
      danger: true,
      action: () => {
        if (!current.current.busy) current.current.onClose();
      },
    });
  };

  return { requestClose, closeDialog: dialog };
}
