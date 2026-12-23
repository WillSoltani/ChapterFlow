"use client";

import { useRef, useState } from "react";
import { LogOut, Trash2, X, Loader2 } from "lucide-react";
import { Button } from "@/app/book/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { AccountDeleteRefusedError } from "../lib/account-delete-core";

type DangerZoneProps = {
  onDeactivate: () => Promise<void>;
  onDelete: () => Promise<void>;
  /** Retained for call-site compatibility; Dialog owns motion now. */
  reducedMotion?: boolean;
  /** Settings search matches; "deactivate" / "delete-account" highlight a row. */
  highlightedIds?: ReadonlySet<string> | undefined;
};

const MATCH_CLASS = " ring-1 ring-(--cf-accent-border) bg-(--cf-accent-muted)";

export function DangerZone({ onDeactivate, onDelete, highlightedIds }: DangerZoneProps) {
  const deactivateMatch = highlightedIds?.has("deactivate") === true;
  const deleteMatch = highlightedIds?.has("delete-account") === true;
  const [deleteModal, setDeleteModal] = useState(false);
  const [deactivateModal, setDeactivateModal] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [deleteStep, setDeleteStep] = useState<1 | 2>(1);
  const [loading, setLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Once an attempt ended without a clear answer, a later refusal no longer
  // proves that the account is still active.
  const deleteUnconfirmed = useRef(false);
  const [deactivateError, setDeactivateError] = useState<string | null>(null);

  function handleStartDelete() {
    setDeleteModal(true);
    setDeleteStep(1);
    setConfirmText("");
    setDeleteError(null);
  }

  async function handleConfirmDelete() {
    if (deleteStep === 1) {
      setDeleteStep(2);
    } else if (confirmText === "DELETE") {
      setLoading(true);
      setDeleteError(null);
      try {
        await onDelete();
        // On success onDelete redirects to /auth/logout (page unloads). If it
        // returns without redirecting, fall through and reset state.
        setDeleteModal(false);
        setConfirmText("");
      } catch (error) {
        // Keep the modal open with an inline error, and claim only what the
        // reply proves.
        if (!(error instanceof AccountDeleteRefusedError)) deleteUnconfirmed.current = true;
        setDeleteError(
          deleteUnconfirmed.current
            ? "We couldn't confirm that your account was deleted. Please try again."
            : "We couldn't delete your account. Your account is still active — please try again.",
        );
      } finally {
        setLoading(false);
      }
    }
  }

  async function handleConfirmDeactivate() {
    setLoading(true);
    setDeactivateError(null);
    try {
      await onDeactivate();
      // On success onDeactivate redirects to /auth/logout (page unloads).
      setDeactivateModal(false);
    } catch {
      // Backend failure: keep the modal open with an inline error.
      setDeactivateError(
        "We couldn't deactivate your account. Your account is still active — please try again.",
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <div className="mt-4 rounded-2xl border border-(--cf-danger-border) bg-(--cf-danger-bg) p-4">
        <p className="text-xs font-bold uppercase tracking-wider text-(--cf-danger-text)">
          Danger zone
        </p>
        <div className="mt-3 space-y-2">
          <button
            id="deactivate"
            type="button"
            data-highlighted={deactivateMatch || undefined}
            onClick={() => {
              setDeactivateError(null);
              setDeactivateModal(true);
            }}
            className={`cf-pressable flex w-full items-center gap-2.5 rounded-xl border border-(--cf-danger-border) px-4 py-3 text-left text-sm font-medium text-(--cf-text-2) transition-colors hover:bg-(--cf-danger-bg) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--cf-danger-border)${deactivateMatch ? MATCH_CLASS : ""}`}
          >
            <LogOut className="h-4 w-4 text-(--cf-danger-text)" />
            <div>
              <span className="text-(--cf-text-1)">Deactivate account</span>
              <p className="text-xs text-(--cf-text-3)">
                Temporarily disable your account. Your data will be preserved.
              </p>
            </div>
          </button>
          <button
            id="delete-account"
            type="button"
            data-highlighted={deleteMatch || undefined}
            onClick={handleStartDelete}
            className={`cf-pressable flex w-full items-center gap-2.5 rounded-xl border border-(--cf-danger-border) px-4 py-3 text-left text-sm font-medium text-(--cf-text-2) transition-colors hover:bg-(--cf-danger-bg) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--cf-danger-border)${deleteMatch ? MATCH_CLASS : ""}`}
          >
            <Trash2 className="h-4 w-4 text-(--cf-danger-text)" />
            <div>
              <span className="text-(--cf-danger-text)">Delete account</span>
              <p className="text-xs text-(--cf-text-3)">
                Permanently deletes your account and your data. This can&apos;t be undone.
              </p>
            </div>
          </button>
        </div>
      </div>

      {/* Deactivate Modal */}
      <Dialog
        open={deactivateModal}
        onClose={() => !loading && setDeactivateModal(false)}
        labelledBy="deactivate-title"
        closeOnEscape={!loading}
        closeOnBackdrop={!loading}
      >
        <div className="p-6">
          <h2 id="deactivate-title" className="text-lg font-bold text-(--cf-text-1)">
            Deactivate your account?
          </h2>
          <p className="mt-2 text-sm text-(--cf-text-3)">
            Your reading history, streaks, and progress will be saved. You can
            reactivate anytime by signing back in.
          </p>
          <p className="mt-2 text-sm text-(--cf-text-3)">
            If you subscribe on the web, your subscription will stop renewing;
            you keep Pro until the end of the period you&apos;ve paid for.
          </p>
          {deactivateError && (
            <p
              role="alert"
              className="mt-4 rounded-xl border border-(--cf-danger-border) bg-(--cf-danger-bg) px-3 py-2 text-sm text-(--cf-danger-text)"
            >
              {deactivateError}
            </p>
          )}
          <div className="mt-5 flex gap-2.5">
            <Button
              variant="secondary"
              className="flex-1"
              disabled={loading}
              onClick={() => setDeactivateModal(false)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              disabled={loading}
              onClick={handleConfirmDeactivate}
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Deactivate"}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Delete Modal (two-step) */}
      <Dialog
        open={deleteModal}
        onClose={() => !loading && setDeleteModal(false)}
        labelledBy="delete-title"
        closeOnEscape={!loading}
        closeOnBackdrop={!loading}
      >
        <div className="relative p-6">
          <button
            type="button"
            onClick={() => !loading && setDeleteModal(false)}
            aria-label="Close"
            className="cf-pressable absolute top-4 right-4 flex h-8 w-8 items-center justify-center rounded-full hover:bg-(--cf-surface-muted) text-(--cf-text-soft)"
          >
            <X className="h-4 w-4" />
          </button>

          {deleteStep === 1 ? (
            <>
              <h2 id="delete-title" className="text-lg font-bold text-(--cf-text-1)">Are you sure?</h2>
              <p className="mt-2 text-sm text-(--cf-text-3)">
                Your account will be permanently closed and you won&apos;t be able to sign
                back in. You&apos;ll immediately lose access to:
              </p>
              <ul className="mt-2 space-y-1 text-sm text-(--cf-text-2)">
                <li>&bull; All your reading history and progress</li>
                <li>&bull; Quiz results and highlights</li>
                <li>&bull; Streaks and badges</li>
                <li>&bull; Account settings and preferences</li>
              </ul>
              <p className="mt-3 text-sm text-(--cf-text-2)">
                Billing: a Pro subscription bought on this website is cancelled right away,
                with no refund for the rest of the period. If you subscribed in the iPhone
                app, cancel it in the App Store too; deleting your account doesn&apos;t stop
                App Store billing.
              </p>
              <p className="mt-3 text-xs text-(--cf-text-3)">
                Your data is deleted right away and can&apos;t be recovered, including scenarios
                you published. A few records stay, such as records of refunds; our Privacy
                Policy lists them.
              </p>
              <div className="mt-5 flex gap-2.5">
                <Button
                  variant="secondary"
                  className="flex-1"
                  onClick={() => setDeleteModal(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  className="flex-1"
                  onClick={handleConfirmDelete}
                >
                  Continue
                </Button>
              </div>
            </>
          ) : (
            <>
              <h2 id="delete-title" className="text-lg font-bold text-(--cf-danger-text)">
                Final confirmation
              </h2>
              <p className="mt-2 text-sm text-(--cf-text-3)">
                Type <strong className="text-(--cf-text-1)">DELETE</strong> to
                permanently close your account.
              </p>
              <input
                type="text"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value.toUpperCase())}
                placeholder="Type DELETE"
                disabled={loading}
                className="cf-input mt-3 w-full rounded-xl px-3 py-2 text-sm font-mono uppercase tracking-widest"
                autoFocus
              />
              {deleteError && (
                <p
                  role="alert"
                  className="mt-4 rounded-xl border border-(--cf-danger-border) bg-(--cf-danger-bg) px-3 py-2 text-sm text-(--cf-danger-text)"
                >
                  {deleteError}
                </p>
              )}
              <div className="mt-5 flex gap-2.5">
                <Button
                  variant="secondary"
                  className="flex-1"
                  disabled={loading}
                  onClick={() => setDeleteModal(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  className="flex-1"
                  disabled={confirmText !== "DELETE" || loading}
                  onClick={handleConfirmDelete}
                >
                  {loading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    "Permanently delete"
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      </Dialog>
    </>
  );
}
