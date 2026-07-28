/**
 * Core types for the Markdown Review extension
 */

/** Surrounding context for fuzzy re-anchoring */
export interface TextContext {
  /** ~40 characters before the selected text */
  prefix: string;
  /** ~40 characters after the selected text */
  suffix: string;
}

/** Byte-offset range into raw markdown source */
export interface MarkdownRange {
  /** Start offset (inclusive) */
  startOffset: number;
  /** End offset (exclusive) */
  endOffset: number;
}

/** Anchor information for locating a comment within a document */
export interface CommentAnchor {
  /** The exact text the user selected, as it appears in the raw markdown
   * source (may include inline markdown delimiters such as `**`). Used by
   * re-anchoring logic when the document is edited. */
  selectedText: string;
  /** The text the user selected as it was rendered in the preview WebView
   * (markdown delimiters stripped, block boundaries collapsed). Used to
   * locate and highlight the selection in the rendered DOM. Optional for
   * backward compatibility with anchors created before this field existed. */
  displayText?: string;
  /** Surrounding context for fuzzy re-anchoring when offsets drift */
  textContext: TextContext;
  /** Character offsets into the raw markdown source */
  markdownRange: MarkdownRange;
}

/** A single comment entry within a thread */
export interface CommentEntry {
  /** Unique identifier (UUID) */
  id: string;
  /** Author email (from git config) */
  author: string;
  /** Comment body text (markdown supported) */
  body: string;
  /** ISO-8601 timestamp when created */
  created: string;
  /** ISO-8601 timestamp when last edited, or null */
  edited: string | null;
  /** Thumbs-up reactions — array of author names who reacted */
  reactions?: string[];
}

/** Lifecycle status of a comment thread */
export type ThreadStatus = 'open' | 'resolved';

/** Health of the thread's text anchor within the current document */
export type AnchorStatus = 'current' | 'stale';

/** A comment thread anchored to selected text in a document */
export interface CommentThread {
  /** Unique identifier (UUID) */
  id: string;
  /** Anchor information for locating this thread */
  anchor: CommentAnchor;
  /** Whether the discussion is active or resolved */
  status: ThreadStatus;
  /** Whether the selected text can still be located. Defaults to current for older sidecars. */
  anchorStatus?: AnchorStatus;
  /** Git user name that resolved the thread */
  resolvedBy?: string;
  /** ISO-8601 timestamp when the thread was resolved */
  resolvedAt?: string;
  /** All comments in this thread */
  thread: CommentEntry[];
  /** Highlight color for the selected text (hex, e.g. "#FFD700") */
  color?: string;
}

/** The sidecar file schema for storing comments */
export interface SidecarFile {
  /** Name of the markdown document this file is for */
  doc: string;
  /** Schema version for future compatibility */
  version: '2.0';
  /** All comment threads for this document */
  comments: CommentThread[];
}

/** A parsed markdown section */
export interface MarkdownSection {
  /** The heading text */
  heading: string;
  /** Slug derived from heading */
  slug: string;
  /** Heading level (1-6) */
  level: number;
  /** Line number where section starts (0-indexed) */
  startLine: number;
  /** Line number where section ends (0-indexed, exclusive) */
  endLine: number;
  /** Content of the section (excluding heading) */
  content: string;
  /** Hash of first 200 chars of content */
  contentHash: string;
}
