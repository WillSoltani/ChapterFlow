import { SUPPORT_EMAIL } from "@/lib/legal-entity";

/**
 * Shown directly under the effective date on the Terms, Privacy, Code of Conduct
 * and Refund pages, the four pages that print `LEGAL_TERMS_VERSION`.
 *
 * The effective date can be in the future: the Terms promise notice before a
 * material change takes effect, so new text is published ahead of its date. This
 * sentence says which version covers which accounts until then.
 *
 * Owner-approved legal copy. `tests/legal-copy.contract.test.ts` pins it word
 * for word; change it only with a new approval (`docs/legal/README.md`).
 */
export function LegalVersionNotice() {
  return (
    <p className="text-cf-body-sm mb-10" style={{ color: "var(--text-muted)" }}>
      This version applies from sign-up to accounts created after it was published. For accounts created
      earlier, the previous version applies until the effective date above. Email{" "}
      <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>{" "}
      for a copy of the previous version.
    </p>
  );
}
