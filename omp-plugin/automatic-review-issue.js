// Only use diagnostics assembled from verifier-owned text and captured project paths.
export class AutomaticReviewIssue extends Error {
  constructor(message, status = "ERROR") {
    super(message);
    this.status = status;
  }
}

export function captureReadFailure(path, record) {
  if (record.captureFailed) return new AutomaticReviewIssue(`Could not read captured project source: ${path}.`);
}
