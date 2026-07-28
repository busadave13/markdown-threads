import * as vscode from 'vscode';
import * as path from 'path';
import { sidecarManager } from './sidecarManager';
import type { SidecarChangeEvent } from './sidecarManager';
import { anchorEngine } from './anchorEngine';
import { gitService } from './gitService';
import type { CommentThread as AppCommentThread } from './models/types';
import { v4 as uuidv4 } from 'uuid';
import { findSelectionInRawMarkdown } from './utils/markdown';
import { resolveInternalDocLink } from './utils/docLinks';

/**
 * Manages a WebView panel that renders the markdown document
 * with inline comment threads visible — a "preview with comments" mode.
 */
export class PreviewPanel implements vscode.Disposable {
  public static readonly viewType = 'markdownReview.preview';

  private static instance: PreviewPanel | undefined;
  private static extensionUri: vscode.Uri | undefined;

  private readonly panel: vscode.WebviewPanel;
  private document: vscode.TextDocument;
  private readonly disposables: vscode.Disposable[] = [];
  private updateTimeout: ReturnType<typeof setTimeout> | undefined;
  private _isUpdating = false;
  /** Temporarily suppress follow-active-editor after internal doc navigation */
  private _suppressFollowEditor = false;
  private _suppressFollowTimeout: ReturnType<typeof setTimeout> | undefined;
  /** Navigation history stack for back-button support */
  private _navHistory: vscode.Uri[] = [];
  /** Whether the comment sidebar is visible (session-level state) */
  private _sidebarVisible = true;
  private readonly styleUri: vscode.Uri;
  private readonly markdownItUri: vscode.Uri;
  private readonly docDirUri: () => vscode.Uri;

  // ───────────────── public API ─────────────────

  /** Set the extension URI (call once during activation). */
  public static setExtensionUri(uri: vscode.Uri): void {
    PreviewPanel.extensionUri = uri;
  }

  /** Create a new preview panel or reveal an existing one. */
  public static async show(document: vscode.TextDocument): Promise<void> {
    // Open the preview as a tab in the active editor group so it takes the
    // full editor area instead of forcing a split. The webview takes focus
    // on first creation so its renderer activates reliably.
    const viewColumn = vscode.ViewColumn.Active;
    const preserveFocus = false;

    if (PreviewPanel.instance) {
      PreviewPanel.instance.document = document;
      // Reveal in the panel's existing column so a user-moved tab stays put.
      PreviewPanel.instance.panel.reveal(
        PreviewPanel.instance.panel.viewColumn,
        true,
      );
      await PreviewPanel.instance.update();
      return;
    }

    if (!PreviewPanel.extensionUri) {
      vscode.window.showErrorMessage('PreviewPanel.extensionUri not set');
      return;
    }

    const localResourceRoots = [
      ...(vscode.workspace.workspaceFolders?.map(f => f.uri) ?? []),
      vscode.Uri.joinPath(PreviewPanel.extensionUri, 'media'),
    ];

    const panel = vscode.window.createWebviewPanel(
      PreviewPanel.viewType,
      `Preview: ${path.basename(document.uri.fsPath)}`,
      { viewColumn, preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots,
      },
    );

    PreviewPanel.instance = new PreviewPanel(panel, document);
    await PreviewPanel.instance.update();
  }

  // ───────────────── constructor ─────────────────

  private constructor(panel: vscode.WebviewPanel, document: vscode.TextDocument) {
    this.panel = panel;
    this.document = document;
    this.styleUri = panel.webview.asWebviewUri(
      vscode.Uri.joinPath(PreviewPanel.extensionUri!, 'media', 'preview-styles.css')
    );
    this.markdownItUri = panel.webview.asWebviewUri(
      vscode.Uri.joinPath(PreviewPanel.extensionUri!, 'media', 'markdown-it.min.js')
    );
    this.docDirUri = () => {
      const dirUri = vscode.Uri.file(path.dirname(this.document.uri.fsPath));
      return panel.webview.asWebviewUri(dirUri);
    };

    // Dispose cleanup
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    // Re-render on document save (not on every keystroke edit,
    // which would disrupt the comment widget by refreshing the webview)
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (doc.uri.toString() === this.document.uri.toString()) {
          this.scheduleUpdate();
        }
      }),
    );

    // Re-render when sidecar data changes (from any origin except preview itself)
    this.disposables.push(
      sidecarManager.onDidChange((e: SidecarChangeEvent) => {
        if (e.origin === 'preview') {
          // We wrote this ourselves — no need to reload (we already called this.update())
          return;
        }
        // Only refresh if the change is for the document we're currently previewing
        if (e.docPath === this.document.uri.fsPath) {
          this.scheduleUpdate();
        }
      }),
    );

    // Follow the active editor when switching to another markdown file.
    // Ignore VS Code's virtual comment-input documents (scheme !== 'file'
    // or path containing 'commentinput-') to prevent the preview from
    // switching away when the user clicks a comment widget.
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (this._suppressFollowEditor) { return; }
        if (
          editor &&
          editor.document.languageId === 'markdown' &&
          editor.document.uri.scheme === 'file' &&
          !editor.document.uri.path.includes('commentinput-') &&
          editor.document.uri.toString() !== this.document.uri.toString()
        ) {
          this.document = editor.document;
          this.scheduleUpdate();
        }
      }),
    );

    // Handle messages from the WebView
    this.panel.webview.onDidReceiveMessage(
      msg => this.handleWebViewMessage(msg),
      null,
      this.disposables,
    );
  }

  // ───────────────── Document refresh helper ─────────────────

  /**
   * Ensure this.document is a fresh reference.
   * Needed when the editor tab was closed but the preview panel remains open.
   */
  private async ensureDocumentFresh(): Promise<void> {
    this.document = await vscode.workspace.openTextDocument(this.document.uri);
  }

  /**
   * Replace the entire document content via WorkspaceEdit (updates VS Code's
   * in-memory model), save to disk, then refresh the preview.
   */
  private async replaceDocumentContent(newContent: string): Promise<void> {
    const doc = this.document;
    const fullRange = new vscode.Range(
      doc.positionAt(0),
      doc.positionAt(doc.getText().length),
    );
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, fullRange, newContent);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
    this.document = doc;
    await this.update();
  }

  // ───────────────── WebView message handler ─────────────────

  private async handleWebViewMessage(msg: { command: string; [key: string]: unknown }): Promise<void> {
    switch (msg.command) {
      case 'refresh': {
        await this.update();
        break;
      }

      case 'addComment': {
        await this.ensureDocumentFresh();
        const selectedText = msg.selectedText as string;
        const body = (msg.body as string || '').trim();
        const contentOffset = (msg.contentOffset as number) || 0;
        if (!selectedText || !body) { return; }

        const author = await gitService.getUserName();
        const rawMarkdown = this.document.getText().replace(/\r\n/g, '\n');

        const match = findSelectionInRawMarkdown(selectedText, rawMarkdown, contentOffset);
        if (!match) {
          const preview = selectedText.length > 80 ? selectedText.slice(0, 80) + '…' : selectedText;
          console.warn(`[MarkdownReview] addComment: could not anchor selection: "${preview}"`);
          // Restore the form in the WebView so the user does not lose their typed body.
          this.panel.webview.postMessage({
            command: 'restoreNewCommentForm',
            selectedText,
            contentOffset,
            body,
          });
          vscode.window.showWarningMessage(
            'Could not anchor your comment to the selected text. ' +
            'Try selecting the text again (your draft has been preserved in the sidebar).',
          );
          return;
        }

        const endOffset = match.start + match.text.length;
        const anchor = anchorEngine.createAnchor(
          match.text, match.start, endOffset, rawMarkdown, selectedText,
        );

        let sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
        if (!sidecar) {
          sidecar = sidecarManager.createEmptySidecar(path.basename(this.document.uri.fsPath));
        }

        const now = new Date().toISOString();
        sidecarManager.addThread(sidecar, {
          anchor,
          status: 'open',
          thread: [{ id: uuidv4(), author, body, created: now, edited: null }],
        });

        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'preview');
        await this.update();
        break;
      }

      case 'replyComment': {
        const threadId = msg.threadId as string;
        const body = (msg.body as string || '').trim();
        if (!body || !threadId) { return; }

        const author = await gitService.getUserName();
        const sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
        if (!sidecar) { return; }

        sidecarManager.addReply(sidecar, threadId, {
          author,
          body,
          created: new Date().toISOString(),
          edited: null,
        });

        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'preview');
        await this.update();
        break;
      }

      case 'deleteThread': {
        const threadId = msg.threadId as string;
        if (!threadId) { return; }
        const currentUser = await gitService.getUserName();
        const sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
        if (!sidecar) { return; }
        const thread = sidecar.comments.find(t => t.id === threadId);
        if (!thread) { return; }
        // Only the thread creator (first comment author) may delete the thread
        if (thread.thread[0]?.author !== currentUser) {
          vscode.window.showWarningMessage('You can only delete threads you created.');
          return;
        }
        sidecarManager.deleteThread(sidecar, threadId);
        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'preview');
        await this.update();
        break;
      }

      case 'deleteComment': {
        const threadId = msg.threadId as string;
        const commentId = msg.commentId as string;
        if (!threadId || !commentId) { return; }
        const currentUser = await gitService.getUserName();
        const sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
        if (!sidecar) { return; }
        const thread = sidecar.comments.find(t => t.id === threadId);
        if (!thread) { return; }
        const entry = thread.thread.find(c => c.id === commentId);
        if (!entry) { return; }
        // Only the comment author may delete their own comment
        if (entry.author !== currentUser) {
          vscode.window.showWarningMessage('You can only delete your own comments.');
          return;
        }
        sidecarManager.deleteCommentById(sidecar, threadId, commentId);
        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'preview');
        await this.update();
        break;
      }

      case 'editComment': {
        const threadId = msg.threadId as string;
        const commentId = msg.commentId as string;
        const body = (msg.body as string || '').trim();
        if (!threadId || !commentId || !body) { return; }
        const currentUser = await gitService.getUserName();
        const sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
        if (!sidecar) { return; }
        const editThread = sidecar.comments.find(t => t.id === threadId);
        if (!editThread) { return; }
        // Verify ownership
        const editEntry = editThread.thread.find(c => c.id === commentId);
        if (!editEntry || editEntry.author !== currentUser) {
          vscode.window.showWarningMessage('You can only edit your own comments.');
          return;
        }
        sidecarManager.editComment(sidecar, threadId, commentId, body);
        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'preview');
        await this.update();
        break;
      }

      case 'openExternal': {
        const url = msg.url as string;
        if (url && /^https?:\/\//i.test(url)) {
          vscode.commands.executeCommand('simpleBrowser.show', url);
        }
        break;
      }

      case 'openInternalDoc': {
        const relativePath = msg.relativePath as string;
        if (!relativePath) { return; }

        const workspaceFolder = vscode.workspace.getWorkspaceFolder(this.document.uri);
        if (!workspaceFolder) {
          vscode.window.showWarningMessage('Cannot navigate: document is not in a workspace.');
          return;
        }

        const resolved = resolveInternalDocLink(
          this.document.uri.fsPath,
          relativePath,
          workspaceFolder.uri.fsPath,
        );
        if (!resolved) {
          vscode.window.showWarningMessage('Cannot open link: target is not a valid markdown file within the workspace.');
          return;
        }

        try {
          const targetUri = vscode.Uri.file(resolved.filePath);
          const targetDoc = await vscode.workspace.openTextDocument(targetUri);

          // Push current document onto navigation history before switching
          this._navHistory.push(this.document.uri);

          // Suppress follow-editor briefly so the preview doesn't snap back
          this._suppressFollowEditor = true;
          if (this._suppressFollowTimeout) { clearTimeout(this._suppressFollowTimeout); }
          this._suppressFollowTimeout = setTimeout(() => { this._suppressFollowEditor = false; }, 2000);

          this.document = targetDoc;
          this.panel.title = `Preview: ${path.basename(targetDoc.uri.fsPath)}`;
          await this.update();

          // Scroll to fragment if present
          if (resolved.fragment) {
            this.panel.webview.postMessage({ command: 'scrollToFragment', fragment: resolved.fragment });
          }
        } catch {
          vscode.window.showWarningMessage(`Cannot open document: file not found.`);
        }
        break;
      }

      case 'navigateBack': {
        if (this._navHistory.length === 0) { return; }
        const previousUri = this._navHistory.pop()!;
        try {
          const previousDoc = await vscode.workspace.openTextDocument(previousUri);

          this._suppressFollowEditor = true;
          if (this._suppressFollowTimeout) { clearTimeout(this._suppressFollowTimeout); }
          this._suppressFollowTimeout = setTimeout(() => { this._suppressFollowEditor = false; }, 2000);

          this.document = previousDoc;
          this.panel.title = `Preview: ${path.basename(previousDoc.uri.fsPath)}`;
          await this.update();
        } catch {
          vscode.window.showWarningMessage('Cannot navigate back: previous document is no longer available.');
        }
        break;
      }

      case 'toggleSidebar': {
        this._sidebarVisible = !this._sidebarVisible;
        break;
      }

    }
  }

  // ───────────────── update / render ─────────────────

  private scheduleUpdate(): void {
    if (this.updateTimeout) {
      clearTimeout(this.updateTimeout);
    }
    // Only refresh when the panel is actually visible to the user
    if (!this.panel.visible) {
      return;
    }
    this.updateTimeout = setTimeout(() => this.update(), 300);
  }

  private async update(): Promise<void> {
    if (this._isUpdating) { return; }
    this._isUpdating = true;
    try {
    // Ensure document reference is fresh (in case editor tab was closed)
    await this.ensureDocumentFresh();

    const rawMarkdown = this.document.getText().replace(/\r\n/g, '\n');

    // Load comments and run stale detection
    const sidecar = await sidecarManager.readSidecar(this.document.uri.fsPath);
    let threads: AppCommentThread[] = [];

    if (sidecar) {
      // Stale detection updates anchors in-place when text moves
      const { updates: staleUpdates, anchorsMoved } = anchorEngine.detectStaleThreads(rawMarkdown, sidecar.comments);
      for (const { thread, newStatus } of staleUpdates) {
        thread.status = newStatus;
      }
      threads = sidecar.comments;
      // Persist any anchor/status updates (including drift)
      if (staleUpdates.length > 0 || anchorsMoved) {
        await sidecarManager.writeSidecar(this.document.uri.fsPath, sidecar, 'internal');
      }
    }

    // Sort threads by document position
    threads.sort((a, b) => a.anchor.markdownRange.startOffset - b.anchor.markdownRange.startOffset);

    // Build WebView data with occurrence indices for highlight disambiguation
    const threadsData = threads.map(t => {
      const sameTextBefore = threads.filter(
        other => other.anchor.selectedText === t.anchor.selectedText &&
                 other.anchor.markdownRange.startOffset < t.anchor.markdownRange.startOffset,
      ).length;
      return {
        id: t.id,
        selectedText: t.anchor.selectedText,
        displayText: t.anchor.displayText ?? t.anchor.selectedText,
        occurrenceIndex: sameTextBefore,
        status: t.status,
        color: t.color,
        thread: t.thread,
        startOffset: t.anchor.markdownRange.startOffset,
      };
    });

    const currentUser = await gitService.getUserName();

    this.panel.title = `Preview: ${path.basename(this.document.uri.fsPath)}`;
    this.panel.webview.html = this.buildHtml(rawMarkdown, threadsData, currentUser, this._sidebarVisible);
    } finally {
      this._isUpdating = false;
    }
  }

  // ───────────────── HTML template ─────────────────

  private buildHtml(
    rawMarkdown: string,
    threads: Array<{
      id: string;
      selectedText: string;
      displayText: string;
      occurrenceIndex: number;
      status: string;
      color?: string;
      thread: Array<{ id: string; author: string; body: string; created: string; edited: string | null }>;
      startOffset: number;
    }>,
    currentUser: string,
    sidebarVisible: boolean,
  ): string {
    const nonce = getNonce();
    const cspSource = this.panel.webview.cspSource;
    const threadsJson = JSON.stringify(threads).replace(/</g, '\\u003c');
    const userJson = JSON.stringify(currentUser).replace(/</g, '\\u003c');
    const docTitle = path.basename(this.document.uri.fsPath);
    const docDirBase = this.docDirUri().toString();

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline' https://cdn.jsdelivr.net 'nonce-${nonce}' 'unsafe-eval'; img-src ${cspSource} https: data:; font-src ${cspSource};">
  <link href="${this.styleUri}" rel="stylesheet">
  <title>${escapeHtml(docTitle)}</title>
</head>
<body>
  <div id="layout"${sidebarVisible ? '' : ' class="sidebar-hidden"'}>
    <div id="content-scroll">
      <div class="doc-header">
        <div class="doc-header-row">
          <h1>${escapeHtml(docTitle)}</h1>
          <div class="doc-header-actions">
            <button class="back-btn" id="backBtn" title="Go back to previous document" style="display:${this._navHistory.length > 0 ? 'inline-flex' : 'none'}">&#x2190; Back</button>
            <button class="toggle-sidebar-btn" id="toggleSidebarBtn" title="${sidebarVisible ? 'Hide comments sidebar' : 'Show comments sidebar'}">${sidebarVisible ? '&#x2630; Hide Comments' : '&#x2630; Show Comments'}</button>
            <button class="refresh-btn" id="refreshBtn" title="Refresh document">&#x21bb; Refresh</button>
          </div>
        </div>
        <div class="outline-navigator" id="outlineNavigator">
          <button
            class="outline-toggle"
            id="outlineToggle"
            type="button"
            aria-haspopup="true"
            aria-expanded="false"
            aria-controls="outlineMenu"
          >
            <span class="outline-toggle-prefix">Section</span>
            <span class="outline-current-section" id="outlineCurrentSection">Top of document</span>
            <span class="outline-chevron" aria-hidden="true">&#x2304;</span>
          </button>
          <div class="outline-menu" id="outlineMenu">
            <div class="outline-menu-header">Document outline</div>
            <nav class="outline-list" id="outlineList" aria-label="Document outline"></nav>
          </div>
        </div>
      </div>
      <div class="find-bar" id="findBar">
        <input type="text" id="findInput" placeholder="Find in document\u2026" autocomplete="off" />
        <span class="find-info" id="findInfo"></span>
        <button id="findPrev" title="Previous match (Shift+Enter)" disabled>&#x25B2;</button>
        <button id="findNext" title="Next match (Enter)" disabled>&#x25BC;</button>
        <button id="findClose" title="Close (Escape)">&#x2715;</button>
      </div>
      <div class="doc-content" id="content"></div>
    </div>
    <div id="resize-handle" title="Drag to resize sidebar"></div>
    <div id="sidebar">
      <div class="sidebar-header">
        <span>Comments <span id="thread-count-badge" class="thread-count-badge"></span></span>
      </div>
      <div id="sidebar-content"></div>
    </div>
  </div>
  <div id="comment-toolbar">
    <button id="toolbar-comment-btn">\uD83D\uDCAC Comment</button>
  </div>
  <script src="${this.markdownItUri}"></script>
  <script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
  <script nonce="${nonce}">
    const threads = ${threadsJson};
    const currentUser = ${userJson};
    const rawMarkdown = ${JSON.stringify(rawMarkdown)};
    const docDirBase = ${JSON.stringify(docDirBase)};
${PREVIEW_JS}
  </script>
</body>
</html>`;
  }

  // ───────────────── dispose ─────────────────

  dispose(): void {
    PreviewPanel.instance = undefined;
    if (this.updateTimeout) {
      clearTimeout(this.updateTimeout);
    }
    this.panel.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

// ───────────────── helpers ─────────────────

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ───────────────── JS (runs inside the WebView) ─────────────────

const PREVIEW_JS = /* js */ `
(function () {
  const vscode = acquireVsCodeApi();
  const contentEl = document.getElementById('content');
  const contentScroll = document.getElementById('content-scroll');
  const sidebarContent = document.getElementById('sidebar-content');
  const toolbar = document.getElementById('comment-toolbar');
  const toolbarBtn = document.getElementById('toolbar-comment-btn');
  const docHeader = document.querySelector('.doc-header');
  const outlineNavigator = document.getElementById('outlineNavigator');
  const outlineToggle = document.getElementById('outlineToggle');
  const outlineMenu = document.getElementById('outlineMenu');
  const outlineList = document.getElementById('outlineList');
  const outlineCurrentSection = document.getElementById('outlineCurrentSection');
  var outlineHeadings = [];
  var outlineItems = [];
  var activeOutlineIndex = -2;
  var outlineUpdateFrame;

  // ── client-side markdown rendering ─────────
  function renderMarkdown() {
    if (typeof window.markdownit !== 'function') {
      // markdown-it not yet loaded — retry after window load
      window.addEventListener('load', function() {
        renderMarkdown();
      }, { once: true });
      return;
    }
    const md = window.markdownit({
      html: true,
      linkify: true,
      typographer: true,
      breaks: false,
    });

    // Mermaid fence renderer
    var diagramCounter = 0;
    const defaultFenceRenderer = md.renderer.rules.fence;
    md.renderer.rules.fence = function(tokens, idx, options, env, self) {
      const token = tokens[idx];
      if (token.info.trim() === 'mermaid') {
        var dId = 'diagram-' + (diagramCounter++);
        return '<div class="mermaid-frame" data-diagram-id="' + dId + '">'
          + '<div class="mermaid-frame-toolbar">'
          + '<span class="diagram-label">&#x1F4CA; Diagram</span>'
          + '<button data-zoom-diagram="' + dId + '" data-zoom-dir="-1" title="Zoom out">&#x2796;</button>'
          + '<span class="zoom-level" id="zoom-label-' + dId + '">100%</span>'
          + '<button data-zoom-diagram="' + dId + '" data-zoom-dir="1" title="Zoom in">&#x2795;</button>'
          + '<button data-reset-diagram="' + dId + '" title="Reset view">Reset</button>'
          + '</div>'
          + '<div class="mermaid-frame-viewport" id="viewport-' + dId + '">'
          + '<div class="mermaid-frame-content" id="content-' + dId + '">'
          + '<div class="mermaid">' + md.utils.escapeHtml(token.content) + '</div>'
          + '</div></div></div>';
      }
      if (defaultFenceRenderer) {
        return defaultFenceRenderer(tokens, idx, options, env, self);
      }
      return '<pre><code>' + md.utils.escapeHtml(token.content) + '</code></pre>';
    };

    // Heading slug renderer
    const defaultHeadingOpen = md.renderer.rules.heading_open;
    md.renderer.rules.heading_open = function(tokens, idx, options, env, self) {
      var token = tokens[idx];
      var nextToken = tokens[idx + 1];
      if (nextToken && nextToken.type === 'inline' && nextToken.content) {
        var slug = nextToken.content
          .toLowerCase()
          .replace(/[^a-z0-9\\s-]/g, '')
          .trim()
          .replace(/\\s+/g, '-')
          .replace(/-+/g, '-');
        token.attrSet('id', slug);
        token.attrSet('data-slug', slug);
        token.attrJoin('class', 'section-heading');
      }
      if (defaultHeadingOpen) {
        return defaultHeadingOpen(tokens, idx, options, env, self);
      }
      return self.renderToken(tokens, idx, options);
    };

    const rendered = md.render(rawMarkdown);
    contentEl.innerHTML = rendered;

    // Checkbox post-processing
    document.querySelectorAll('#content li').forEach(function(li) {
      var text = li.innerHTML;
      if (text.startsWith('[ ] ')) {
        li.innerHTML = '<input type="checkbox" disabled> ' + text.slice(4);
      } else if (text.startsWith('[x] ') || text.startsWith('[X] ')) {
        li.innerHTML = '<input type="checkbox" checked disabled> ' + text.slice(4);
      }
    });

    // Fix relative image paths using the document directory base URI
    document.querySelectorAll('#content img[src]').forEach(function(img) {
      var src = img.getAttribute('src');
      if (src && !/^https?:\\/\\//i.test(src) && !/^data:/i.test(src) && !/^vscode-/i.test(src)) {
        img.setAttribute('src', docDirBase + '/' + src);
      }
    });

    // Rewrite external links to data attributes to avoid VS Code interception
    document.querySelectorAll('#content a[href]').forEach(function(a) {
      var href = a.getAttribute('href');
      if (href && /^https?:\\/\\//i.test(href)) {
        a.setAttribute('data-external-url', href);
        a.setAttribute('href', '#');
      }
    });

    // Mark relative .md links as internal document links for in-preview navigation
    document.querySelectorAll('#content a[href]').forEach(function(a) {
      var href = a.getAttribute('href');
      if (!href || href === '#') { return; }
      // Skip already-handled external links, anchors, and special protocols
      if (a.hasAttribute('data-external-url')) { return; }
      if (/^(?:https?|data|vscode-|mailto):/i.test(href)) { return; }
      if (href.charAt(0) === '#') { return; }
      // Check if the link targets a .md file (with optional #fragment)
      var filePart = href.split('#')[0];
      if (filePart && /\\.md$/i.test(filePart)) {
        a.setAttribute('data-internal-doc', href);
        a.setAttribute('href', '#');
        a.classList.add('internal-doc-link');
      }
    });

    // Initialize mermaid
    if (typeof mermaid !== 'undefined') {
      var isDark = document.body.classList.contains('vscode-dark') ||
                   document.body.classList.contains('vscode-high-contrast');
      mermaid.initialize({
        startOnLoad: true,
        theme: isDark ? 'dark' : 'default',
        securityLevel: 'strict',
      });
    }

    initializeOutline();
  }
  renderMarkdown();

  // ── document outline ──────────────────────
  function setOutlineMenuOpen(open) {
    if (!outlineMenu || !outlineToggle || outlineToggle.disabled) { return; }
    outlineMenu.classList.toggle('visible', open);
    outlineToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      scrollActiveOutlineItemIntoView();
    }
  }

  function scrollActiveOutlineItemIntoView() {
    if (!outlineMenu || !outlineMenu.classList.contains('visible')) { return; }
    if (!outlineList || activeOutlineIndex < 0) { return; }
    var item = outlineItems[activeOutlineIndex];
    if (!item) { return; }

    var itemTop = item.offsetTop;
    var itemBottom = itemTop + item.offsetHeight;
    var visibleTop = outlineList.scrollTop;
    var visibleBottom = visibleTop + outlineList.clientHeight;
    if (itemTop < visibleTop) {
      outlineList.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      outlineList.scrollTop = itemBottom - outlineList.clientHeight;
    }
  }

  function setActiveOutlineIndex(index) {
    if (index === activeOutlineIndex) { return; }
    activeOutlineIndex = index;

    var heading = index >= 0 ? outlineHeadings[index] : null;
    var title = heading && heading.textContent
      ? heading.textContent.trim()
      : 'Top of document';
    outlineCurrentSection.textContent = title;
    outlineCurrentSection.title = title;

    outlineItems.forEach(function(item, itemIndex) {
      var isActive = itemIndex === index;
      item.classList.toggle('active', isActive);
      if (isActive) {
        item.setAttribute('aria-current', 'location');
      } else {
        item.removeAttribute('aria-current');
      }
    });
    scrollActiveOutlineItemIntoView();
  }

  function updateOutlineActiveSection() {
    outlineUpdateFrame = undefined;
    if (outlineHeadings.length === 0) {
      return;
    }
    if (!docHeader) {
      setActiveOutlineIndex(-1);
      return;
    }

    var threshold = docHeader.getBoundingClientRect().bottom + 24;
    var activeIndex = -1;
    for (var i = 0; i < outlineHeadings.length; i++) {
      if (outlineHeadings[i].getBoundingClientRect().top <= threshold) {
        activeIndex = i;
      } else {
        break;
      }
    }
    setActiveOutlineIndex(activeIndex);
  }

  function scheduleOutlineActiveUpdate() {
    if (outlineUpdateFrame !== undefined) { return; }
    outlineUpdateFrame = requestAnimationFrame(updateOutlineActiveSection);
  }

  function initializeOutline() {
    if (!outlineList || !outlineToggle || !outlineCurrentSection) { return; }

    outlineHeadings = Array.from(contentEl.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    outlineItems = [];
    activeOutlineIndex = -2;
    outlineList.replaceChildren();

    if (outlineHeadings.length === 0) {
      outlineToggle.disabled = true;
      outlineToggle.setAttribute('aria-expanded', 'false');
      outlineMenu.classList.remove('visible');
      outlineCurrentSection.textContent = 'No sections';
      outlineCurrentSection.title = '';
      return;
    }

    outlineToggle.disabled = false;
    var minLevel = Math.min.apply(null, outlineHeadings.map(function(heading) {
      return Number(heading.tagName.substring(1)) || 1;
    }));

    outlineHeadings.forEach(function(heading, index) {
      var level = Number(heading.tagName.substring(1)) || minLevel;
      var title = heading.textContent ? heading.textContent.trim() : '';
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'outline-item';
      item.textContent = title || 'Untitled section';
      item.title = title || 'Untitled section';
      item.style.paddingLeft = (9 + Math.max(0, level - minLevel) * 14) + 'px';
      item.addEventListener('click', function() {
        setOutlineMenuOpen(false);
        heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActiveOutlineIndex(index);
      });
      outlineItems.push(item);
      outlineList.appendChild(item);
    });

    scheduleOutlineActiveUpdate();
  }

  contentScroll.addEventListener('scroll', scheduleOutlineActiveUpdate);

  if (outlineToggle) {
    outlineToggle.addEventListener('click', function() {
      setOutlineMenuOpen(!outlineMenu.classList.contains('visible'));
    });
  }

  document.addEventListener('mousedown', function(event) {
    if (outlineMenu && outlineMenu.classList.contains('visible') &&
        outlineNavigator && !outlineNavigator.contains(event.target)) {
      setOutlineMenuOpen(false);
    }
  });

  document.addEventListener('keydown', function(event) {
    if (event.key === 'Escape' && outlineMenu && outlineMenu.classList.contains('visible')) {
      event.preventDefault();
      setOutlineMenuOpen(false);
      outlineToggle.focus();
    }
  });

  // ── handle messages from extension host (e.g., scrollToFragment) ──
  window.addEventListener('message', function(event) {
    var msg = event.data;
    if (msg && msg.command === 'scrollToFragment' && msg.fragment) {
      var target = document.getElementById(msg.fragment);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
    if (msg && msg.command === 'restoreNewCommentForm') {
      openNewCommentForm(
        { text: msg.selectedText, contentOffset: msg.contentOffset || 0 },
        msg.body || '',
      );
    }
  });

  // ── refresh button ─────────────────────────
  document.getElementById('refreshBtn').addEventListener('click', function() {
    vscode.postMessage({ command: 'refresh' });
  });

  // ── back button ───────────────────────────
  var backBtn = document.getElementById('backBtn');
  if (backBtn) {
    backBtn.addEventListener('click', function() {
      vscode.postMessage({ command: 'navigateBack' });
    });
  }

  // ── toggle sidebar button ─────────────────
  var toggleSidebarBtn = document.getElementById('toggleSidebarBtn');
  var layout = document.getElementById('layout');
  if (toggleSidebarBtn && layout) {
    toggleSidebarBtn.addEventListener('click', function() {
      var isHidden = layout.classList.toggle('sidebar-hidden');
      toggleSidebarBtn.innerHTML = isHidden ? '&#x2630; Show Comments' : '&#x2630; Hide Comments';
      toggleSidebarBtn.title = isHidden ? 'Show comments sidebar' : 'Hide comments sidebar';
      vscode.postMessage({ command: 'toggleSidebar' });
    });
  }

  // ── highlight color palette ────────────────
  const HIGHLIGHT_COLORS = [
    'rgba(255, 235, 59, 0.35)',
    'rgba(129, 199, 132, 0.35)',
    'rgba(100, 181, 246, 0.35)',
    'rgba(255, 183, 77, 0.35)',
    'rgba(186, 104, 200, 0.35)',
    'rgba(77, 208, 225, 0.35)',
    'rgba(229, 115, 115, 0.35)',
    'rgba(240, 98, 146, 0.35)',
  ];
  function getThreadColor(index) {
    return HIGHLIGHT_COLORS[index % HIGHLIGHT_COLORS.length];
  }

  // ── link handling (external + internal docs) ─────────────────
  contentEl.addEventListener('click', function(e) {
    var anchor = e.target.closest('a');
    if (!anchor) { return; }
    // Internal document link — navigate preview to linked .md file
    var internalDoc = anchor.getAttribute('data-internal-doc');
    if (internalDoc) {
      e.preventDefault();
      vscode.postMessage({ command: 'openInternalDoc', relativePath: internalDoc });
      return;
    }
    // External URL — open in simple browser
    var externalUrl = anchor.getAttribute('data-external-url');
    if (externalUrl) {
      e.preventDefault();
      vscode.postMessage({ command: 'openExternal', url: externalUrl });
    }
  });

  // ── mermaid diagram zoom & pan ─────────────
  var diagramStates = {};

  function getDiagramState(dId) {
    if (!diagramStates[dId]) {
      diagramStates[dId] = { scale: 1, translateX: 0, translateY: 0 };
    }
    return diagramStates[dId];
  }

  function applyTransform(dId) {
    var s = getDiagramState(dId);
    var el = document.getElementById('content-' + dId);
    if (el) {
      var svg = el.querySelector('svg');
      if (svg) {
        if (!s.origWidth) {
          var vb = svg.getAttribute('viewBox');
          if (vb) {
            var parts = vb.split(/[\\s,]+/);
            s.origWidth = parseFloat(parts[2]) || 0;
            s.origHeight = parseFloat(parts[3]) || 0;
          }
          if (!s.origWidth || !s.origHeight) {
            var rect = svg.getBoundingClientRect();
            s.origWidth = s.origWidth || rect.width || 400;
            s.origHeight = s.origHeight || rect.height || 300;
          }
        }
        var newW = s.origWidth * s.scale;
        var newH = s.origHeight * s.scale;
        svg.setAttribute('width', newW + 'px');
        svg.setAttribute('height', newH + 'px');
        svg.style.width = newW + 'px';
        svg.style.height = newH + 'px';
        svg.style.maxWidth = 'none';
      }
      el.style.transform = 'translate(' + s.translateX + 'px, ' + s.translateY + 'px)';
    }
    var label = document.getElementById('zoom-label-' + dId);
    if (label) {
      label.textContent = Math.round(s.scale * 100) + '%';
    }
  }

  function zoomDiagram(dId, direction) {
    var s = getDiagramState(dId);
    var newScale = s.scale + direction * 0.15;
    newScale = Math.max(0.25, Math.min(4, newScale));
    s.scale = Math.round(newScale * 100) / 100;
    applyTransform(dId);
  }

  function resetDiagram(dId) {
    var s = getDiagramState(dId);
    s.scale = 1;
    s.translateX = 0;
    s.translateY = 0;
    applyTransform(dId);
  }

  // Delegated click handler for mermaid toolbar buttons (CSP blocks inline onclick)
  document.addEventListener('click', function(e) {
    var btn = e.target.closest('[data-zoom-diagram], [data-reset-diagram]');
    if (!btn) { return; }
    var zoomId = btn.getAttribute('data-zoom-diagram');
    if (zoomId) {
      var dir = parseInt(btn.getAttribute('data-zoom-dir'), 10) || 1;
      zoomDiagram(zoomId, dir);
      return;
    }
    var resetId = btn.getAttribute('data-reset-diagram');
    if (resetId) {
      resetDiagram(resetId);
    }
  });

  // Attach wheel + drag handlers to all diagram viewports
  (function() {
    function setupViewport(vp) {
      var dId = vp.id.replace('viewport-', '');
      var dragging = false;
      var lastX = 0, lastY = 0;

      vp.addEventListener('mousedown', function(e) {
        if (e.button !== 0) { return; }
        dragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
        vp.classList.add('panning');
        e.preventDefault();
      });

      document.addEventListener('mousemove', function(e) {
        if (!dragging) { return; }
        var s = getDiagramState(dId);
        s.translateX += e.clientX - lastX;
        s.translateY += e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        applyTransform(dId);
      });

      document.addEventListener('mouseup', function() {
        if (dragging) {
          dragging = false;
          vp.classList.remove('panning');
        }
      });

      // Double-click to reset
      vp.addEventListener('dblclick', function() {
        resetDiagram(dId);
      });
    }

    // Wait for Mermaid to finish rendering SVGs
    setTimeout(function() {
      document.querySelectorAll('.mermaid-frame-viewport').forEach(setupViewport);
    }, 500);
  })();

  // ── sidebar resize logic ───────────────────
  (function initResize() {
    const handle = document.getElementById('resize-handle');
    const sidebar = document.getElementById('sidebar');
    if (!handle || !sidebar) { return; }
    let startX = 0;
    let startWidth = 0;

    function onMouseDown(e) {
      e.preventDefault();
      startX = e.clientX;
      startWidth = sidebar.getBoundingClientRect().width;
      handle.classList.add('active');
      document.body.classList.add('resizing');
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    }

    function onMouseMove(e) {
      const delta = startX - e.clientX;
      const newWidth = Math.min(Math.max(startWidth + delta, 200), window.innerWidth * 0.7);
      sidebar.style.width = newWidth + 'px';
    }

    function onMouseUp() {
      handle.classList.remove('active');
      document.body.classList.remove('resizing');
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    }

    handle.addEventListener('mousedown', onMouseDown);
  })();

  // ── helper: create a comment form ──────────
  function createCommentForm(opts) {
    const form = document.createElement('div');
    form.className = 'comment-form';

    const textarea = document.createElement('textarea');
    textarea.placeholder = opts.placeholder || 'Write a comment...';
    form.appendChild(textarea);

    const actions = document.createElement('div');
    actions.className = 'comment-form-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => form.remove());
    actions.appendChild(cancelBtn);

    const submitBtn = document.createElement('button');
    submitBtn.className = 'btn-submit';
    submitBtn.textContent = opts.submitLabel || 'Comment';
    submitBtn.addEventListener('click', () => {
      const text = textarea.value.trim();
      if (!text) { textarea.focus(); return; }
      opts.onSubmit(text);
      form.remove();
    });
    actions.appendChild(submitBtn);

    form.appendChild(actions);

    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submitBtn.click();
      }
    });

    return { form, textarea };
  }

  // ── helper: expand/collapse thread ─────────
  function expandThread(block) {
    block.classList.add('focused');
    var divider = block.querySelector('.collapsed-divider');
    if (divider) { divider.style.display = 'none'; }
    block.querySelectorAll('.collapsed-entry').forEach(function(el) {
      el.style.display = '';
      el.classList.remove('collapsed-entry');
    });
  }

  function collapseThread(block) {
    if (!block.dataset.collapsible) { return; }
    block.classList.remove('focused');
    var entries = block.querySelectorAll('.comment-entry');
    if (entries.length <= 2) { return; }
    var divider = block.querySelector('.collapsed-divider');
    if (divider) {
      divider.style.display = '';
      var moreCount = entries.length - 2;
      divider.textContent = moreCount + ' more ' + (moreCount === 1 ? 'reply' : 'replies');
    }
    for (var i = 1; i < entries.length - 1; i++) {
      entries[i].style.display = 'none';
      entries[i].classList.add('collapsed-entry');
    }
  }

  // ── auto-collapse on outside click ─────────
  document.addEventListener('click', function(e) {
    document.querySelectorAll('.comment-thread-block.focused').forEach(function(block) {
      if (!block.contains(e.target)) {
        collapseThread(block);
      }
    });
  });

  // ── text selection → floating toolbar ──────
  let pendingSelection = null;

  function getContentTextOffset() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { return 0; }
    const range = sel.getRangeAt(0);
    const preRange = document.createRange();
    preRange.selectNodeContents(contentEl);
    preRange.setEnd(range.startContainer, range.startOffset);
    return preRange.toString().length;
  }

  contentEl.addEventListener('mouseup', function(e) {
    setTimeout(function() {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        toolbar.style.display = 'none';
        pendingSelection = null;
        return;
      }
      // Ensure selection is within #content
      const range = sel.getRangeAt(0);
      if (!contentEl.contains(range.commonAncestorContainer)) {
        toolbar.style.display = 'none';
        return;
      }
      // Don't show toolbar if selection is inside an existing comment-highlight
      if (range.commonAncestorContainer.parentElement &&
          range.commonAncestorContainer.parentElement.closest('.comment-highlight')) {
        toolbar.style.display = 'none';
        return;
      }
      pendingSelection = {
        text: sel.toString(),
        contentOffset: getContentTextOffset(),
      };
      // Position toolbar near the selection
      const rect = range.getBoundingClientRect();
      toolbar.style.display = 'block';
      toolbar.style.left = Math.max(4, rect.left + rect.width / 2 - 50) + 'px';
      toolbar.style.top = Math.max(4, rect.top - 40) + 'px';
    }, 10);
  });

  // Hide toolbar on scroll or click outside
  contentScroll.addEventListener('scroll', function() { toolbar.style.display = 'none'; });
  document.addEventListener('mousedown', function(e) {
    if (!toolbar.contains(e.target) && e.target !== toolbar) {
      toolbar.style.display = 'none';
    }
  });

  // Toolbar "Comment" button → open form in sidebar
  function openNewCommentForm(selData, initialBody) {
    // Create inline form at the top of sidebar
    const existing = sidebarContent.querySelector('.new-comment-form');
    if (existing) { existing.remove(); }

    const wrapper = document.createElement('div');
    wrapper.className = 'new-comment-form';
    wrapper.style.padding = '12px 16px';
    wrapper.style.borderBottom = '1px solid var(--vscode-widget-border, rgba(127,127,127,.12))';

    const excerpt = document.createElement('div');
    excerpt.className = 'thread-excerpt';
    excerpt.style.borderLeftColor = 'var(--vscode-textLink-foreground)';
    var excerptText = selData.text.length > 60 ? selData.text.substring(0, 60) + '\\u2026' : selData.text;
    excerpt.textContent = '\\u201C' + excerptText + '\\u201D';
    wrapper.appendChild(excerpt);

    const { form, textarea } = createCommentForm({
      placeholder: 'Comment on selected text...',
      submitLabel: 'Add Comment',
      onSubmit: function(text) {
        vscode.postMessage({
          command: 'addComment',
          selectedText: selData.text,
          contentOffset: selData.contentOffset,
          body: text,
        });
        wrapper.remove();
      }
    });
    // Augment cancel to also remove wrapper
    var cancelBtn = form.querySelector('.btn-cancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function() { wrapper.remove(); });
    }
    wrapper.appendChild(form);
    sidebarContent.insertBefore(wrapper, sidebarContent.firstChild);
    if (initialBody) { textarea.value = initialBody; }
    textarea.focus();
    if (initialBody) {
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  }

  toolbarBtn.addEventListener('click', function() {
    if (!pendingSelection) { return; }
    const selData = pendingSelection;
    toolbar.style.display = 'none';
    openNewCommentForm(selData, '');
  });

  // ── highlight rendering ────────────────────
  function applyHighlights() {
    // Remove existing highlights
    contentEl.querySelectorAll('.comment-highlight').forEach(function(mark) {
      var parent = mark.parentNode;
      while (mark.firstChild) { parent.insertBefore(mark.firstChild, mark); }
      parent.removeChild(mark);
      parent.normalize();
    });

    // Apply highlights for each thread
    threads.forEach(function(thread, threadIndex) {
      var color = thread.color || getThreadColor(threadIndex);
      // Prefer displayText (rendered selection captured at comment time)
      // because the raw selectedText may include markdown delimiters that
      // are not present in the rendered DOM.
      var search = thread.displayText || thread.selectedText;
      findAndWrapText(search, thread.occurrenceIndex, color, thread.id);
    });
  }

  // Collapse runs of whitespace in 's' to a single space, returning the
  // collapsed string plus a parallel index map back to the original.
  // mapStart[i] = first original index represented by collapsed char i;
  // mapEnd[i]   = original index AFTER the last char represented by i.
  function collapseWs(s) {
    var out = '';
    var mapStart = [];
    var mapEnd = [];
    var i = 0;
    while (i < s.length) {
      var ch = s.charAt(i);
      if (/\\s/.test(ch)) {
        var j = i;
        while (j < s.length && /\\s/.test(s.charAt(j))) { j++; }
        out += ' ';
        mapStart.push(i);
        mapEnd.push(j);
        i = j;
      } else {
        out += ch;
        mapStart.push(i);
        mapEnd.push(i + 1);
        i++;
      }
    }
    return { norm: out, mapStart: mapStart, mapEnd: mapEnd };
  }

  function findAndWrapText(searchText, occurrenceIndex, color, threadId) {
    if (!contentEl || !searchText) { return; }

    // Build flat text map from DOM text nodes
    var walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT, {
      acceptNode: function(node) {
        var parent = node.parentNode;
        while (parent && parent !== contentEl) {
          var tag = parent.nodeName.toLowerCase();
          if (tag === 'script' || tag === 'style') { return NodeFilter.FILTER_REJECT; }
          parent = parent.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    var fullText = '';
    var nodes = [];
    var current;
    while ((current = walker.nextNode())) {
      nodes.push({ node: current, offset: fullText.length });
      fullText += current.textContent;
    }

    // ── Pass 1: exact indexOf on the raw concatenated DOM text ──
    var matchStart = -1;
    var matchEnd = -1;
    var found = 0;
    var pos = 0;
    while (pos <= fullText.length - searchText.length) {
      var idx = fullText.indexOf(searchText, pos);
      if (idx === -1) { break; }
      if (found === occurrenceIndex) {
        matchStart = idx;
        matchEnd = idx + searchText.length;
        break;
      }
      found++;
      pos = idx + 1;
    }

    // ── Pass 2: whitespace-tolerant search ──
    // The DOM concatenation may have different whitespace between block
    // elements than the captured displayText (e.g., paragraph boundaries
    // serialize differently). Collapse whitespace runs in both and search
    // there, then map offsets back to the original DOM string.
    if (matchStart === -1) {
      var fullN = collapseWs(fullText);
      var searchN = searchText.replace(/\\s+/g, ' ').replace(/^ | $/g, '');
      if (!searchN) { return; }
      var fnd = 0;
      var p = 0;
      while (p <= fullN.norm.length - searchN.length) {
        var nIdx = fullN.norm.indexOf(searchN, p);
        if (nIdx === -1) { break; }
        if (fnd === occurrenceIndex) {
          matchStart = fullN.mapStart[nIdx];
          matchEnd = fullN.mapEnd[nIdx + searchN.length - 1];
          break;
        }
        fnd++;
        p = nIdx + 1;
      }
    }

    if (matchStart === -1) { return; }

    // Find affected text nodes and wrap them
    var affected = [];
    for (var i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      var nodeEnd = nd.offset + nd.node.textContent.length;
      if (nodeEnd <= matchStart || nd.offset >= matchEnd) { continue; }
      affected.push(nd);
    }

    // Process in reverse to avoid offset shifts
    for (var j = affected.length - 1; j >= 0; j--) {
      var nd = affected[j];
      var nodeLen = nd.node.textContent.length;
      var wrapStart = Math.max(0, matchStart - nd.offset);
      var wrapEnd = Math.min(nodeLen, matchEnd - nd.offset);

      var text = nd.node.textContent;
      var before = text.substring(0, wrapStart);
      var middle = text.substring(wrapStart, wrapEnd);
      var after = text.substring(wrapEnd);

      var parent = nd.node.parentNode;
      var mark = document.createElement('mark');
      mark.className = 'comment-highlight';
      mark.dataset.threadId = threadId;
      mark.style.backgroundColor = color;
      mark.textContent = middle;

      if (after) {
        parent.insertBefore(document.createTextNode(after), nd.node.nextSibling);
      }
      parent.insertBefore(mark, nd.node.nextSibling);
      if (before) {
        nd.node.textContent = before;
      } else {
        parent.removeChild(nd.node);
      }
    }
  }

  // Apply highlights on load
  applyHighlights();

  // ── click highlight → scroll to sidebar thread ──
  contentEl.addEventListener('click', function(e) {
    var mark = e.target.closest('.comment-highlight');
    if (!mark) { return; }
    var threadId = mark.dataset.threadId;
    var threadBlock = document.querySelector('.comment-thread-block[data-thread-id="' + threadId + '"]');
    if (threadBlock) {
      threadBlock.scrollIntoView({ behavior: 'smooth', block: 'center' });
      threadBlock.classList.add('focused');
      if (threadBlock.dataset.collapsible === 'true') { expandThread(threadBlock); }
      // Remove active from other highlights
      contentEl.querySelectorAll('.comment-highlight.active').forEach(function(m) { m.classList.remove('active'); });
      contentEl.querySelectorAll('.comment-highlight[data-thread-id="' + threadId + '"]').forEach(function(m) { m.classList.add('active'); });
    }
  });

  // ── build sidebar thread list ──────────────
  var emptyState = document.createElement('div');
  emptyState.className = 'sidebar-empty';
  emptyState.textContent = 'Select text in the document and click Comment to start a discussion.';

  if (threads.length === 0) {
    sidebarContent.appendChild(emptyState);
  }

  threads.forEach(function(thread, threadIndex) {
    var status = thread.status;
    var color = thread.color || getThreadColor(threadIndex);

    var block = document.createElement('div');
    block.className = 'comment-thread-block ' + status;
    block.dataset.threadId = thread.id;

    // Status label (only shown for stale threads)
    var statusLabel = document.createElement('div');
    statusLabel.className = 'thread-status-label ' + status;
    if (status === 'stale') {
      var statusText = document.createElement('span');
      statusText.textContent = '\\u26A0 Text Changed';
      statusLabel.appendChild(statusText);
    }
    // statusLabel is appended after the entries (below) so the
    // author + timestamp header sits at the very top of the card.

    // Comment entries
    var entryElements = [];
    thread.thread.forEach(function(entry) {
      var entryEl = document.createElement('div');
      entryEl.className = 'comment-entry';

      var header = document.createElement('div');
      header.className = 'comment-header';

      var authorSpan = document.createElement('span');
      authorSpan.className = 'comment-author';
      authorSpan.textContent = entry.author;
      header.appendChild(authorSpan);

      var time = document.createElement('span');
      time.className = 'comment-time';
      try { time.textContent = new Date(entry.created).toLocaleString(); }
      catch (_) { time.textContent = entry.created; }
      header.appendChild(time);

      entryEl.appendChild(header);

      var body = document.createElement('div');
      body.className = 'comment-body';
      body.textContent = entry.body;
      entryEl.appendChild(body);

      // Per-comment action links (only for the comment author)
      if (entry.author === currentUser) {
        var commentActions = document.createElement('div');
        commentActions.className = 'comment-actions';

        var editLink = document.createElement('button');
        editLink.className = 'action-link';
        editLink.textContent = 'Edit';
        editLink.addEventListener('click', function(e) {
          e.stopPropagation();
          var existing = entryEl.querySelector('.comment-form');
          if (existing) { existing.remove(); body.style.display = ''; return; }
          body.style.display = 'none';
          var result = createCommentForm({
            placeholder: 'Edit your comment...',
            submitLabel: 'Save',
            onSubmit: function(text) {
              vscode.postMessage({ command: 'editComment', threadId: thread.id, commentId: entry.id, body: text });
            }
          });
          result.textarea.value = entry.body;
          var formCancelBtn = result.form.querySelector('.btn-cancel');
          if (formCancelBtn) {
            formCancelBtn.addEventListener('click', function() { body.style.display = ''; });
          }
          entryEl.insertBefore(result.form, commentActions);
          result.textarea.focus();
        });
        commentActions.appendChild(editLink);

        var deleteLink = document.createElement('button');
        deleteLink.className = 'action-link';
        deleteLink.textContent = 'Delete';
        deleteLink.addEventListener('click', function(e) {
          e.stopPropagation();
          vscode.postMessage({ command: 'deleteComment', threadId: thread.id, commentId: entry.id });
        });
        commentActions.appendChild(deleteLink);

        entryEl.appendChild(commentActions);
      }

      entryElements.push(entryEl);
    });

    // Collapse/expand logic: show first & last, hide middle
    if (entryElements.length > 2) {
      block.appendChild(entryElements[0]);

      var divider = document.createElement('div');
      divider.className = 'collapsed-divider';
      var moreCount = entryElements.length - 2;
      divider.textContent = moreCount + ' more ' + (moreCount === 1 ? 'reply' : 'replies');
      divider.addEventListener('click', function(e) {
        e.stopPropagation();
        expandThread(block);
      });
      block.appendChild(divider);

      for (var i = 1; i < entryElements.length - 1; i++) {
        entryElements[i].classList.add('collapsed-entry');
        entryElements[i].style.display = 'none';
        block.appendChild(entryElements[i]);
      }

      block.appendChild(entryElements[entryElements.length - 1]);
      block.dataset.collapsible = 'true';
    } else {
      entryElements.forEach(function(el) { block.appendChild(el); });
    }

    // Card click → scroll reading pane to the corresponding highlight.
    // Ignore clicks that originate inside interactive children so action
    // buttons, reply/edit forms, reactions, etc. keep working.
    block.addEventListener('click', function(e) {
      var target = e.target;
      if (target && target.closest && (
        target.closest('button') ||
        target.closest('a') ||
        target.closest('textarea') ||
        target.closest('input') ||
        target.closest('.comment-form') ||
        target.closest('.collapsed-divider')
      )) {
        return;
      }
      var marks = contentEl.querySelectorAll('.comment-highlight[data-thread-id="' + thread.id + '"]');
      if (marks.length > 0) {
        marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        contentEl.querySelectorAll('.comment-highlight.active').forEach(function(m) { m.classList.remove('active'); });
        marks.forEach(function(m) { m.classList.add('active'); });
        setTimeout(function() { marks.forEach(function(m) { m.classList.remove('active'); }); }, 2000);
      }
    });

    // Thread-level actions bar
    var actionsBar = document.createElement('div');
    actionsBar.className = 'thread-actions';

    var replyBtn = document.createElement('button');
    replyBtn.className = 'action-link';
    replyBtn.textContent = '\\u21A9 Reply';
    replyBtn.addEventListener('click', function() {
      var existing = block.querySelector('.comment-form');
      if (existing) { existing.remove(); return; }
      var result = createCommentForm({
        placeholder: 'Write a reply...',
        submitLabel: 'Reply',
        onSubmit: function(text) {
          vscode.postMessage({ command: 'replyComment', threadId: thread.id, body: text });
        }
      });
      block.appendChild(result.form);
      result.textarea.focus();
    });
    actionsBar.appendChild(replyBtn);

    // Delete Thread link — only for the thread creator
    if (thread.thread.length > 0 && thread.thread[0].author === currentUser) {
      var deleteThreadLink = document.createElement('button');
      deleteThreadLink.className = 'action-link';
      deleteThreadLink.textContent = '\\u2715 Delete Thread';
      deleteThreadLink.addEventListener('click', function() {
        vscode.postMessage({ command: 'deleteThread', threadId: thread.id });
      });
      actionsBar.appendChild(deleteThreadLink);
    }

    block.appendChild(statusLabel);
    block.appendChild(actionsBar);
    sidebarContent.appendChild(block);
  });

  // ── thread count badge ─────────────────────
  (function updateThreadCount() {
    var badge = document.getElementById('thread-count-badge');
    if (!badge) { return; }
    badge.textContent = String(threads.length);
    if (threads.length === 0) { badge.style.display = 'none'; }
  })();

  // ── Find / Search feature ──────────────────
  (function() {
    var findBar = document.getElementById('findBar');
    var findInput = document.getElementById('findInput');
    var findInfo = document.getElementById('findInfo');
    var findPrevBtn = document.getElementById('findPrev');
    var findNextBtn = document.getElementById('findNext');
    var findCloseBtn = document.getElementById('findClose');

    var matches = [];
    var currentMatch = -1;
    var originalContentHTML = '';

    function openFindBar() {
      originalContentHTML = originalContentHTML || contentEl.innerHTML;
      findBar.classList.add('visible');
      findInput.focus();
      findInput.select();
    }

    function closeFindBar() {
      findBar.classList.remove('visible');
      clearHighlights();
      findInput.value = '';
      findInfo.textContent = '';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
    }

    function clearHighlights() {
      if (originalContentHTML) {
        contentEl.innerHTML = originalContentHTML;
        initializeOutline();
      }
      matches = [];
      currentMatch = -1;
    }

    function escapeRegex(str) {
      return str.replace(/[.*+?^$\\{\\}()|[\\]\\\\]/g, '\\\\$&');
    }

    function highlightMatches(query) {
      clearHighlights();
      if (!query) {
        findInfo.textContent = '';
        findPrevBtn.disabled = true;
        findNextBtn.disabled = true;
        return;
      }

      var escaped = escapeRegex(query);
      var regex = new RegExp('(' + escaped + ')', 'gi');

      var walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT, null);
      var textNodes = [];
      while (walker.nextNode()) { textNodes.push(walker.currentNode); }

      var matchIdx = 0;
      textNodes.forEach(function(node) {
        var parent = node.parentNode;
        if (!parent || parent.closest('.find-bar') || parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE') { return; }

        var text = node.nodeValue;
        if (!regex.test(text)) { return; }
        regex.lastIndex = 0;

        var fragment = document.createDocumentFragment();
        var lastIdx = 0;
        var m;
        while ((m = regex.exec(text)) !== null) {
          if (m.index > lastIdx) {
            fragment.appendChild(document.createTextNode(text.slice(lastIdx, m.index)));
          }
          var mk = document.createElement('mark');
          mk.className = 'search-highlight';
          mk.dataset.matchIndex = String(matchIdx++);
          mk.textContent = m[0];
          fragment.appendChild(mk);
          lastIdx = regex.lastIndex;
        }
        if (lastIdx < text.length) {
          fragment.appendChild(document.createTextNode(text.slice(lastIdx)));
        }
        parent.replaceChild(fragment, node);
      });

      matches = contentEl.querySelectorAll('.search-highlight');
      if (matches.length > 0) {
        currentMatch = 0;
        setActiveMatch(0);
        findPrevBtn.disabled = false;
        findNextBtn.disabled = false;
      } else {
        findInfo.textContent = 'No results';
        findPrevBtn.disabled = true;
        findNextBtn.disabled = true;
      }
    }

    function setActiveMatch(idx) {
      matches.forEach(function(m) { m.classList.remove('active'); });
      if (matches.length === 0) { return; }
      currentMatch = idx;
      var el = matches[currentMatch];
      el.classList.add('active');
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      findInfo.textContent = (currentMatch + 1) + ' of ' + matches.length;
    }

    function goNext() {
      if (matches.length === 0) { return; }
      setActiveMatch((currentMatch + 1) % matches.length);
    }

    function goPrev() {
      if (matches.length === 0) { return; }
      setActiveMatch((currentMatch - 1 + matches.length) % matches.length);
    }

    var debounceTimer;
    findInput.addEventListener('input', function() {
      clearTimeout(debounceTimer);
      if (originalContentHTML) {
        contentEl.innerHTML = originalContentHTML;
        initializeOutline();
      }
      debounceTimer = setTimeout(function() {
        originalContentHTML = contentEl.innerHTML;
        highlightMatches(findInput.value);
      }, 200);
    });

    findInput.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); goNext(); }
      if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); goPrev(); }
      if (e.key === 'Escape') { e.preventDefault(); closeFindBar(); }
    });

    findPrevBtn.addEventListener('click', goPrev);
    findNextBtn.addEventListener('click', goNext);
    findCloseBtn.addEventListener('click', closeFindBar);

    document.addEventListener('keydown', function(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        openFindBar();
      }
      if (e.key === 'Escape' && findBar.classList.contains('visible')) {
        closeFindBar();
      }
    });
  })();

})();
`;
