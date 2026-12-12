/**
 * The family's redaction policy, re-exported under the names the bridge has always called: the implementation is the copy
 * in `contract/redact/redact.ts` (`redactContract`), and every caller keeps its import.
 */
export { maskKnown, redactText, redactText as redact, redactValue } from "../../../../contract/redact/redact.ts";
