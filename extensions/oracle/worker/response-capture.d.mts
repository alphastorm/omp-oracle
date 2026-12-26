export type OracleCollectionStatus = "complete" | "partial" | "failed";
export type OracleCaptureFidelity = "native_markdown" | "exact_code" | "derived_markdown" | "text_only";
export type OracleArtifactInspectionState = "inspected" | "not_performed" | "failed";
export type OracleArtifactState = "discovered" | "downloaded" | "validated" | "failed";

export interface OracleCollectionBinding {
  conversationId?: string;
  responseIndex?: number;
  messageId?: string;
  turnSha256?: string;
  frameId?: string;
  report?: boolean;
}

export interface OracleCapturedSource {
  id: string;
  kind: "citation" | "artifact";
  label: string;
  url?: string;
  unresolved?: boolean;
}

export interface OracleCapturedBlock {
  index: number;
  language: string;
  text: string;
}

export interface OracleArtifactCandidate {
  candidateId: string;
  label: string;
  selector: string;
  fileName?: string;
  nativeMarkdown: boolean;
}

export interface OracleScopedCapture {
  messageId?: string;
  title?: string;
  rawText: string;
  rawHtml: string;
  markdown: string;
  codeBlocks: OracleCapturedBlock[];
  sources: OracleCapturedSource[];
  candidates: OracleArtifactCandidate[];
  frames: Array<{ selector: string; src: string }>;
  /** The turn's reasoning-time control, e.g. "Worked for 15m 7s"; absent when the page shows none. */
  durationLabel?: string;
  /** Report mode: the source numbers of citation pills rendered as visible markers. */
  citationPills: string[];
  /** Rendered diagrams whose source the page did not expose. */
  diagramsWithoutSource: number;
}

export interface OracleCaptureOptions extends Pick<OracleCollectionBinding, "responseIndex" | "messageId" | "report" | "conversationId"> {
  /** Find the turn through the user turn showing this job's archive file name (recollection without a message ID). */
  anchorFileName?: string;
}

export interface OracleConversationObservation {
  href: string;
  conversationId?: string;
  /** False when the page shows another conversation than the expected one; then no turns are read. */
  onConversation: boolean;
  stopPresent?: boolean;
  archiveTurnCount?: number;
  messages: Array<{ text: string }>;
}

export interface OracleResearchReference {
  matchedText: string;
  type: string;
  sources: Array<{ title: string; url: string }>;
  safeUrls: string[];
}

export interface OracleResearchReportState {
  messageId?: string;
  complete: boolean;
  markdown: string;
  references: OracleResearchReference[];
}

export interface OracleResolvedCitations {
  markdown: string;
  sources: OracleCapturedSource[];
  tokens: number;
  unresolved: string[];
}

export interface OracleDownloadedBytes {
  bytesBase64: string;
  contentType: string;
  fileName: string;
  expectedSize?: number;
}

export interface OracleNativeDownloadEvidence {
  guid: string;
  frameId: string;
  source: "blob" | "data";
  totalBytes: number;
  activation: unknown;
}

export interface OracleNativeDownload extends OracleDownloadedBytes {
  native: OracleNativeDownloadEvidence;
}

export interface OracleNativeDownloadCdp {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>;
  on(method: string, listener: (event: { method: string; sessionId?: string; params: Record<string, any> }) => void): () => void;
  evaluate(sessionId: string, expression: string): Promise<unknown>;
}

export interface OracleArtifactOutcome {
  candidateId?: string;
  displayName?: string;
  state?: OracleArtifactState;
  required?: boolean;
}

export interface OracleCollectionOutcome {
  collectionStatus: OracleCollectionStatus;
  collectionRequiredMissing: string[];
  collectionOptionalMissing: string[];
}

/** Browser-side: the user-turn elements showing the file name (DOM nodes, typed loosely because the worker has no DOM lib). */
export declare function archiveTurns(fileName: string): unknown[];
/** Browser-side: whether a reply is one of the progress messages that stay beside the answer of their exchange. */
export declare function isProgressMessage(node: any): boolean;
export declare function captureScopedResponse(options?: OracleCaptureOptions, archiveTurnsOf?: typeof archiveTurns, isProgress?: typeof isProgressMessage): OracleScopedCapture;
export declare function captureExpression(options?: OracleCaptureOptions, frameDocument?: boolean): string;
export declare function observeConversationTurns(options?: { conversationId?: string; stopSelector?: string; archiveFileName?: string }, archiveTurnsOf?: typeof archiveTurns, isProgress?: typeof isProgressMessage): OracleConversationObservation;
export declare function observeConversationExpression(options?: { conversationId?: string; stopSelector?: string; archiveFileName?: string }): string;
export declare function readResearchReportState(): OracleResearchReportState | undefined;
export declare function resolveResearchCitations(markdown: string, references?: OracleResearchReference[]): OracleResolvedCitations;
export declare function composeResearchResponse(input: {
  capture: Pick<OracleScopedCapture, "markdown" | "sources" | "citationPills" | "diagramsWithoutSource">;
  nativeMarkdown?: string;
  reportState?: OracleResearchReportState;
}): {
  markdown: string;
  method: "native_report_download" | "report_widget_state" | "scoped_dom";
  fidelity: OracleCaptureFidelity;
  sources: OracleCapturedSource[];
  requiredMissing: string[];
  citations?: { tokens: number; sources: number; unresolved: string[] };
};
export declare function captureDownload(selector: string): Promise<OracleDownloadedBytes>;
export declare function activateDownloadControl(selector: string, report?: boolean): Promise<{ activated: true; menuOption?: string }>;
export declare function armDownloadRegistry(): number;
export declare function disarmDownloadRegistry(): void;
export declare function readRegisteredDownload(url: string): Promise<string>;
export declare function decodeDataUrl(url: string): Buffer;
export declare function collectNativeDownload(input: {
  cdp: OracleNativeDownloadCdp;
  pageSessionId: string;
  frameSessionId?: string;
  activate: () => Promise<unknown>;
  timeoutMs?: number;
  onWait?: () => void;
}): Promise<OracleNativeDownload>;
export declare function redactTransportSecrets(text: unknown): string;
export declare function turnContentSha256(rawText: unknown): string;
export declare function durationLabelSeconds(label: unknown): number | undefined;
export declare function validateArtifactBytes(bytes: Buffer, options?: { fileName?: string; contentType?: string; expectedSize?: number }): { size: number; sha256: string; detectedType: string };
export declare function collectionOutcome(input: {
  hasResponse: boolean;
  fidelity: OracleCaptureFidelity;
  inspection: OracleArtifactInspectionState;
  artifacts?: OracleArtifactOutcome[];
  requiredMissing?: string[];
  optionalMissing?: string[];
}): OracleCollectionOutcome;
