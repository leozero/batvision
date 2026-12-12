import { CircleAlert, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { dismissToast, useToasts } from "../lib/toast";

/** Where `showToast` messages appear, above the page. */
export function Toaster() {
  const { t } = useTranslation();
  const toasts = useToasts();
  return (
    <div
      aria-live="assertive"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex flex-col items-center gap-2 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => (
          <motion.div
            key={toast.id}
            role="alert"
            layout
            initial={{ opacity: 0, y: 16, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ type: "spring", duration: 0.35, bounce: 0.15 }}
            className="pointer-events-auto flex max-w-md items-start gap-3 rounded-xl border border-danger/30 bg-surface-2/95 py-2.5 pl-3.5 pr-2 text-sm shadow-2xl backdrop-blur-xl"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" />
            <p className="min-w-0 flex-1 py-px">{toast.message}</p>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={() => dismissToast(toast.id)}
              className="-my-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted transition hover:bg-white/10 hover:text-fg"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
