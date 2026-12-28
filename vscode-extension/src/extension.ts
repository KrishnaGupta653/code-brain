import * as vscode from 'vscode';

let serverUrl = 'http://localhost:3000';
let statusBarItem: vscode.StatusBarItem;

// Decoration types
const deadCodeDecoration = vscode.window.createTextEditorDecorationType({
  opacity: '0.45',
  fontStyle: 'italic',
  after: {
    contentText: ' ← dead code',
    color: new vscode.ThemeColor('codeBrain.deadCode'),
    margin: '0 0 0 1em'
  }
});

const bridgeDecoration = vscode.window.createTextEditorDecorationType({
  border: '1px solid',
  borderColor: new vscode.ThemeColor('codeBrain.bridgeNode'),
  borderRadius: '3px',
  after: {
    contentText: ' ⚠ bridge',
    color: new vscode.ThemeColor('codeBrain.bridgeNode'),
    margin: '0 0 0 1em'
  }
});

interface NodeData {
  id: string;
  name: string;
  type: string;
  fullName?: string;
  importance?: number;
  rank?: { score: number };
  location?: {
    file: string;
    startLine: number;
    endLine: number;
  };
  metadata?: {
    isDead?: boolean;
    callCountIn?: number;
  };
}

interface ImpactAnalysis {
  target: { id: string; name: string };
  blastRadius: number;
  explanation: string;
  directImpact: NodeData[];
  transitiveImpact: NodeData[];
  affectedTests: NodeData[];
  affectedFiles: string[];
}

interface Violation {
  ruleId: string;
  nodeName: string;
  message: string;
}

/** Asks the server. An error answer becomes an exception, so it is never mistaken for a result. */
async function getJson<T>(path: string, timeoutMs?: number): Promise<T> {
  const res = await fetch(`${serverUrl}${path}`, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined);
  const body = await res.json() as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `the server answered ${res.status}`);
  return body;
}

/** Lets the user choose a node and opens its code. */
async function pickNode(nodes: NodeData[], placeHolder: string, icon = ''): Promise<void> {
  const items = nodes.map(node => ({
    label: icon + node.name,
    description: node.type,
    detail: node.location?.file,
    node
  }));
  const location = (await vscode.window.showQuickPick(items, { placeHolder }))?.node.location;
  if (!location) return;
  const position = new vscode.Position(location.startLine - 1, 0);
  await vscode.window.showTextDocument(vscode.Uri.file(location.file), {
    selection: new vscode.Range(position, position)
  });
}

const samePath = (a: string, b: string) => a.replace(/\\/g, '/') === b.replace(/\\/g, '/');

/**
 * Code lens provider: shows "⚡ importance: 87% | 23 callers" above each function
 */
class ImportanceLensProvider implements vscode.CodeLensProvider {
  private _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

  public refresh(): void {
    this._onDidChangeCodeLenses.fire();
  }

  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    const config = vscode.workspace.getConfiguration('codeBrain');
    if (!config.get('showImportanceLens')) {
      return [];
    }

    try {
      const nodes = await getJson<NodeData[]>(`/api/search?file=${encodeURIComponent(document.uri.fsPath)}`, 2000);

      return nodes
        .filter(n => 
          n.location?.startLine && 
          ['function', 'method', 'class', 'interface'].includes(n.type)
        )
        .map(n => {
          const line = (n.location!.startLine ?? 1) - 1;
          const range = new vscode.Range(line, 0, line, 0);
          const imp = ((n.rank?.score ?? n.importance ?? 0) * 100).toFixed(0);
          const callers = n.metadata?.callCountIn ?? 0;
          const isDead = n.metadata?.isDead;
          
          let label: string;
          let command: string;
          
          if (isDead) {
            label = `🪦 dead code — 0 callers`;
            command = 'codeBrain.showDeadCode';
          } else {
            label = `⚡ importance: ${imp}% · ${callers} caller${callers !== 1 ? 's' : ''}`;
            command = 'codeBrain.analyzeImpact';
          }
          
          return new vscode.CodeLens(range, {
            title: label,
            command: command,
            arguments: [n.name, n.id],
          });
        });
    } catch (error) {
      // Silently fail if server is not running
      return [];
    }
  }
}

/**
 * Hover provider: shows detailed info when hovering a symbol
 */
class ImpactHoverProvider implements vscode.HoverProvider {
  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Hover | null> {
    const wordRange = document.getWordRangeAtPosition(
      position,
      /[a-zA-Z_$][a-zA-Z0-9_$]*/
    );
    
    if (!wordRange) return null;
    
    const word = document.getText(wordRange);
    if (word.length < 3) return null;

    try {
      const data = await getJson<ImpactAnalysis>(`/api/query/impact-full?target=${encodeURIComponent(word)}&depth=2`, 1500);

      const md = new vscode.MarkdownString();
      md.isTrusted = true;
      md.supportHtml = true;
      
      md.appendMarkdown(`### 🧠 code-brain: \`${word}\`\n\n`);
      
      // Blast radius with color coding
      const blastPercent = (data.blastRadius * 100).toFixed(0);
      const blastEmoji = data.blastRadius > 0.7 ? '🔴' : data.blastRadius > 0.4 ? '🟡' : '🟢';
      md.appendMarkdown(`${blastEmoji} **Blast radius:** ${blastPercent}%\n\n`);
      
      md.appendMarkdown(`- **Direct dependents:** ${data.directImpact?.length ?? 0}\n`);
      md.appendMarkdown(`- **Total affected:** ${data.transitiveImpact?.length ?? 0}\n`);
      md.appendMarkdown(`- **Affected tests:** ${data.affectedTests?.length ?? 0}\n`);
      
      if (data.explanation) {
        md.appendMarkdown(`\n*${data.explanation}*\n`);
      }
      
      md.appendMarkdown(`\n[Analyze Full Impact](command:codeBrain.analyzeImpact?${encodeURIComponent(JSON.stringify([word]))})`);
      
      return new vscode.Hover(md, wordRange);
    } catch (error) {
      return null;
    }
  }
}

/**
 * Activate the extension
 */
export function activate(context: vscode.ExtensionContext) {
  console.log('code-brain extension activated');

  // Get configuration
  const config = vscode.workspace.getConfiguration('codeBrain');
  serverUrl = config.get('serverUrl') ?? serverUrl;

  // Create status bar item
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.text = '$(graph) code-brain';
  statusBarItem.tooltip = 'Click to open code-brain dashboard';
  statusBarItem.command = 'codeBrain.openDashboard';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Check server health
  checkServerHealth();

  // Register code lens provider
  const lensProvider = new ImportanceLensProvider();
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      { scheme: 'file' },
      lensProvider
    )
  );

  // Register hover provider
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(
      { scheme: 'file' },
      new ImpactHoverProvider()
    )
  );

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'codeBrain.analyzeImpact',
      async (name?: string, id?: string) => {
        const symbolName = name ?? await vscode.window.showInputBox({
          prompt: 'Symbol name to analyze',
          placeHolder: 'e.g., UserService, handleRequest'
        });
        
        if (!symbolName) return;

        try {
          const data = await getJson<ImpactAnalysis>(`/api/query/impact-full?target=${encodeURIComponent(symbolName)}`);

          const blastPercent = (data.blastRadius * 100).toFixed(0);
          const message = `**${symbolName}**\n\n` +
            `Blast radius: ${blastPercent}%\n` +
            `Affected nodes: ${data.transitiveImpact?.length ?? 0}\n` +
            `Affected tests: ${data.affectedTests?.length ?? 0}\n\n` +
            `${data.explanation}`;

          const action = await vscode.window.showInformationMessage(
            message,
            'Open Dashboard',
            'Show Affected Files'
          );

          if (action === 'Open Dashboard') {
            vscode.commands.executeCommand('codeBrain.openDashboard');
          } else if (action === 'Show Affected Files') {
            const files = data.affectedFiles.slice(0, 10);
            const selected = await vscode.window.showQuickPick(files, {
              placeHolder: `${data.affectedFiles.length} affected files`
            });
            if (selected) {
              const uri = vscode.Uri.file(selected);
              vscode.window.showTextDocument(uri);
            }
          }
        } catch (error) {
          vscode.window.showErrorMessage(
            `Failed to analyze impact: ${error}`
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codeBrain.findCallers', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const selection = editor.selection;
      const word = editor.document.getText(
        editor.document.getWordRangeAtPosition(selection.active)
      );

      if (!word) {
        vscode.window.showWarningMessage('No symbol selected');
        return;
      }

      try {
        const data = await getJson<{ count: number; callers: NodeData[] }>(`/api/query/callers?symbol=${encodeURIComponent(word)}`);

        if (data.count === 0) {
          vscode.window.showInformationMessage(`No callers found for ${word}`);
          return;
        }

        await pickNode(data.callers, `${data.count} callers of ${word}`);
      } catch (error) {
        vscode.window.showErrorMessage(`Failed to find callers: ${error}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codeBrain.showDeadCode', async () => {
      try {
        const data = await getJson<{ total: number; nodes: NodeData[] }>('/api/analyze/dead-code');

        if (data.total === 0) {
          vscode.window.showInformationMessage('No dead code found! 🎉');
          return;
        }

        await pickNode(data.nodes.slice(0, 50), `${data.total} dead code nodes found`, '$(trash) ');
      } catch (error) {
        vscode.window.showErrorMessage(`Failed to fetch dead code: ${error}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codeBrain.checkInvariants', async () => {
      try {
        const data = await getJson<{ errors: Violation[]; warnings: Violation[] }>('/api/analyze/invariants');

        const errors = data.errors.length;
        const warnings = data.warnings.length;

        if (errors === 0 && warnings === 0) {
          vscode.window.showInformationMessage(
            '✅ All architecture invariants pass!'
          );
          return;
        }

        const message = errors > 0
          ? `⚠️ ${errors} invariant violation${errors > 1 ? 's' : ''} found`
          : `⚠️ ${warnings} warning${warnings > 1 ? 's' : ''} found`;

        const action = await vscode.window.showWarningMessage(
          message,
          'Show Details',
          'Open Dashboard'
        );

        if (action === 'Show Details') {
          const items = [
            ...data.errors.map(e => ({
              label: `$(error) ${e.message}`,
              description: e.nodeName,
              detail: e.ruleId
            })),
            ...data.warnings.map(w => ({
              label: `$(warning) ${w.message}`,
              description: w.nodeName,
              detail: w.ruleId
            }))
          ];

          vscode.window.showQuickPick(items, {
            placeHolder: 'Architecture invariant violations'
          });
        } else if (action === 'Open Dashboard') {
          vscode.commands.executeCommand('codeBrain.openDashboard');
        }
      } catch (error) {
        vscode.window.showErrorMessage(
          `Failed to check invariants: ${error}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codeBrain.patternQuery', async () => {
      const query = await vscode.window.showInputBox({
        prompt: 'Pattern query',
        placeHolder: 'type:route no-edge:TESTS:incoming',
        value: 'type:route no-edge:TESTS:incoming'
      });

      if (!query) return;

      try {
        const params = new URLSearchParams({ limit: '20' });
        
        // Parse query string
        const parts = query.trim().split(/\s+/);
        for (const part of parts) {
          if (part.startsWith('type:')) {
            params.set('types', part.slice(5));
          } else if (part.startsWith('no-edge:')) {
            const [, t, d] = part.split(':');
            params.set('not_edge', t);
            if (d) params.set('not_edge_dir', d);
          } else if (part.startsWith('has-edge:')) {
            const [, t, d] = part.split(':');
            params.set('has_edge', t);
            if (d) params.set('has_edge_dir', d);
          } else if (part === 'dead') {
            params.set('is_dead', 'true');
          } else if (part === 'bridge') {
            params.set('is_bridge', 'true');
          } else if (part.startsWith('name:')) {
            params.set('name', part.slice(5));
          }
        }

        const data = await getJson<{ total: number; results: NodeData[] }>(`/api/query/pattern?${params}`);

        if (data.results.length === 0) {
          vscode.window.showInformationMessage('No matches found');
          return;
        }

        await pickNode(data.results, `${data.total} results`);
      } catch (error) {
        vscode.window.showErrorMessage(`Pattern query failed: ${error}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codeBrain.openDashboard', () => {
      vscode.env.openExternal(vscode.Uri.parse(serverUrl));
    })
  );

  // Mark the nodes an analysis lists in the editor's file
  const highlight = async (editor: vscode.TextEditor, setting: string, path: string, decoration: vscode.TextEditorDecorationType) => {
    if (!vscode.workspace.getConfiguration('codeBrain').get(setting)) return;

    try {
      const { nodes } = await getJson<{ nodes: NodeData[] }>(path, 2000);
      const ranges = nodes.flatMap(({ location }) =>
        location && samePath(location.file, editor.document.uri.fsPath)
          ? [new vscode.Range(location.startLine - 1, 0, location.endLine - 1, 999)]
          : []
      );
      editor.setDecorations(decoration, ranges);
    } catch {
      // Silently fail if server is not running
    }
  };
  const highlightDeadCode = (editor: vscode.TextEditor) => highlight(editor, 'highlightDeadCode', '/api/analyze/dead-code', deadCodeDecoration);
  const highlightBridges = (editor: vscode.TextEditor) => highlight(editor, 'showBridgeWarnings', '/api/analyze/bridges', bridgeDecoration);

  // Apply decorations on editor change
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor) {
        highlightDeadCode(editor);
        highlightBridges(editor);
      }
    })
  );

  // Apply decorations to current editor
  if (vscode.window.activeTextEditor) {
    highlightDeadCode(vscode.window.activeTextEditor);
    highlightBridges(vscode.window.activeTextEditor);
  }

  // Refresh code lenses when configuration changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('codeBrain')) {
        const config = vscode.workspace.getConfiguration('codeBrain');
        serverUrl = config.get('serverUrl') ?? serverUrl;
        lensProvider.refresh();
        checkServerHealth();
      }
    })
  );
}

/**
 * Check if code-brain server is running
 */
async function checkServerHealth() {
  try {
    const data = await getJson<{ nodeCount: number; edgeCount: number }>('/api/stats', 2000);
    statusBarItem.text = `$(graph) code-brain (${data.nodeCount} nodes)`;
    statusBarItem.backgroundColor = undefined;
    statusBarItem.tooltip = `code-brain server running\n${data.nodeCount} nodes, ${data.edgeCount} edges`;
  } catch (error) {
    statusBarItem.text = '$(graph) code-brain (offline)';
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      'statusBarItem.warningBackground'
    );
    statusBarItem.tooltip = 'code-brain server not running\nRun: code-brain graph';
  }
}

export function deactivate() {
  console.log('code-brain extension deactivated');
}
