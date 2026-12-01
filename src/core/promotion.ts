import { canonicalizeJson, computeLogicHash } from "./canonical";
import { logicDocumentBudgetError } from "./logicDocumentBudget";
import type { LogicPromotionBundle, PromotionSigner } from "./ports";
import { sha256Hex } from "./sha256";
import type { LogicDocument } from "./types";

function bundleContents(document: LogicDocument) {
  const logicHash = computeLogicHash(document.logic);
  if (logicHash !== document.contract.logicHash) {
    throw new Error(
      "Promotion document logic hash does not match its contract.",
    );
  }
  return {
    schemaVersion: 1 as const,
    document,
    logicHash,
    factCatalogVersion: document.factCatalogVersion,
    conformanceVectors: document.contract.conformanceVectors,
  };
}

export async function signLogicPromotionBundle(
  document: LogicDocument,
  signer: PromotionSigner,
): Promise<LogicPromotionBundle> {
  const budgetError = logicDocumentBudgetError(document);
  if (budgetError) throw new RangeError(budgetError);
  const contents = bundleContents(document);
  const contentsBudgetError = logicDocumentBudgetError({
    ...contents,
    integrityHash: "",
    signature: "",
  });
  if (contentsBudgetError) throw new RangeError(contentsBudgetError);
  const integrityHash = `sha256:${sha256Hex(canonicalizeJson(contents))}`;
  const signature = await signer.sign(integrityHash);
  if (!signature.trim())
    throw new Error("Promotion signer returned an empty signature.");
  return { ...contents, integrityHash, signature };
}

export async function verifyLogicPromotionBundle(
  bundle: LogicPromotionBundle,
  signer: PromotionSigner,
): Promise<void> {
  const budgetError = logicDocumentBudgetError(bundle);
  if (budgetError) throw new RangeError(budgetError);
  const contents = bundleContents(bundle.document);
  const integrityHash = `sha256:${sha256Hex(canonicalizeJson(contents))}`;
  if (
    bundle.schemaVersion !== contents.schemaVersion ||
    bundle.logicHash !== contents.logicHash ||
    bundle.factCatalogVersion !== contents.factCatalogVersion ||
    canonicalizeJson(bundle.conformanceVectors) !==
      canonicalizeJson(contents.conformanceVectors) ||
    bundle.integrityHash !== integrityHash ||
    typeof bundle.signature !== "string" ||
    !bundle.signature.trim() ||
    !(await signer.verify(integrityHash, bundle.signature))
  ) {
    throw new Error(
      "Promotion bundle failed integrity or signature verification.",
    );
  }
}
