export class SemanticCaptureError extends Error {}

export function requireSourceCapture(result, source) {
  if (result.captureFailed) throw new SemanticCaptureError(`Could not capture ${source}`);
  return result;
}
