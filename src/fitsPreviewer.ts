import * as vscode from 'vscode';
import { Disposable, disposeAll } from './dispose';
import { getNonce } from './util';
import { isFitsFile, buildCsvHeader, buildCsvRow, buildTableCsv, describeTableTooLarge, isTableFullyLoaded, readTableRowRange, loadImagePreview, loadImageSlicePreview, loadSpectrumPreview, loadTablePreview, readTableRow, readTableRowText, sortTableRowIndices, type FitsManifest, type HduManifest, type ImagePreviewRequest, type SpectrumPreviewRequest, type TablePreviewData, type TableSortRequest, loadHeaderCards, scanFitsManifest } from './fitsParser';

const DEFAULT_TABLE_PAGE_SIZE = 50;
const TABLE_PAGE_SIZES = [50, 100, 200, 500];

type RequestMethod = 'getHeaderCards' | 'getImagePreview' | 'getSpectrumPreview' | 'getTableMeta' | 'getTablePage' | 'exportTableCsv';

interface RequestMessage {
	type: 'request';
	requestId: number;
	method: RequestMethod;
	args?: Record<string, any>;
}

interface InitPayload {
	manifest: FitsManifest;
	config: {
		defaultTablePageSize: number;
		tablePageSizes: number[];
	};
}

class LruCache<K, V> {
	constructor(private readonly limit: number) { }

	private readonly store = new Map<K, V>();

	public get(key: K): V | undefined {
		const value = this.store.get(key);
		if (typeof value === 'undefined') {
			return undefined;
		}
		this.store.delete(key);
		this.store.set(key, value);
		return value;
	}

	public set(key: K, value: V): void {
		if (this.store.has(key)) {
			this.store.delete(key);
		}
		this.store.set(key, value);
		if (this.store.size > this.limit) {
			const oldest = this.store.keys().next().value as K | undefined;
			if (typeof oldest !== 'undefined') {
				this.store.delete(oldest);
			}
		}
	}
}

class FitsDocument extends Disposable implements vscode.CustomDocument {
	public static async create(uri: vscode.Uri, backupId: string | undefined): Promise<FitsDocument> {
		const dataFile = typeof backupId === 'string' ? vscode.Uri.parse(backupId) : uri;
		if (!await isFitsFile(dataFile.fsPath)) {
			return new FitsDocument(uri, emptyManifest(dataFile.fsPath), false);
		}
		const manifest = await scanFitsManifest(dataFile.fsPath);
		return new FitsDocument(uri, manifest, true);
	}

	private readonly headerCardsCache = new LruCache<number, string[]>(24);
	private readonly tablePreviewCache = new LruCache<number, TablePreviewData>(8);
	private readonly tableSearchCache = new Map<number, { term: string; matches: number[] }>();
	private readonly inflightHeaderCards = new Map<number, Promise<string[]>>();
	private readonly inflightTablePreviews = new Map<number, Promise<TablePreviewData>>();

	private constructor(
		private readonly _uri: vscode.Uri,
		private readonly _documentData: FitsManifest,
		private readonly _isFits: boolean
	) {
		super();
	}

	public get uri(): vscode.Uri { return this._uri; }
	public get documentData(): FitsManifest { return this._documentData; }
	public get isFits(): boolean { return this._isFits; }

	private readonly _onDidDispose = this._register(new vscode.EventEmitter<void>());
	public readonly onDidDispose = this._onDidDispose.event;

	public async getHeaderCards(index: number): Promise<string[]> {
		const cached = this.headerCardsCache.get(index);
		if (cached) {
			return cached;
		}

		const existing = this.inflightHeaderCards.get(index);
		if (existing) {
			return existing;
		}

		const hdu = this.getHdu(index);
		const promise = loadHeaderCards(this._documentData.filePath, hdu)
			.then(cards => {
				this.headerCardsCache.set(index, cards);
				this.inflightHeaderCards.delete(index);
				return cards;
			})
			.catch(error => {
				this.inflightHeaderCards.delete(index);
				throw error;
			});

		this.inflightHeaderCards.set(index, promise);
		return promise;
	}

	public async getTableMeta(index: number): Promise<{ columns: TablePreviewData['columns']; totalRows: number }> {
		const table = await this.getTablePreview(index);
		return {
			columns: table.columns,
			totalRows: table.totalRows,
		};
	}

	public async getTablePage(index: number, page: number, pageSize: number, searchTerm: string, sort: TableSortRequest | null): Promise<{
		rows: string[][];
		/** Row number of each returned row within the file, so the view can label them. */
		rowIndices: number[];
		page: number;
		pageSize: number;
		totalRows: number;
		totalMatchedRows: number;
	}> {
		const table = await this.getTablePreview(index);
		const normalizedTerm = searchTerm.trim().toLowerCase();
		const start = Math.max(0, page * pageSize);
		const end = start + pageSize;

		// A table too large to hold cannot be filtered or sorted, but paging it straight from
		// disk costs one read per page regardless of how big it is.
		if (!isTableFullyLoaded(table)) {
			if (normalizedTerm || sort) {
				throw new Error(describeTableTooLarge(table));
			}
			const rows = await readTableRowRange(table, start, pageSize);
			return {
				rows,
				rowIndices: rows.map((_, offset) => start + offset),
				page,
				pageSize,
				totalRows: table.totalRows,
				totalMatchedRows: table.totalRows,
			};
		}

		if (!normalizedTerm) {
			this.tableSearchCache.delete(index);
			const rowIndices = this.orderTableRows(
				table,
				Array.from({ length: table.totalRows }, (_, rowIndex) => rowIndex),
				sort
			);
			const visible = rowIndices.slice(start, end);
			return {
				rows: visible.map(rowIndex => readTableRow(table, rowIndex)),
				rowIndices: visible,
				page,
				pageSize,
				totalRows: table.totalRows,
				totalMatchedRows: table.totalRows,
			};
		}

		const matches = this.getMatchingTableRows(index, table, normalizedTerm);
		const ordered = this.orderTableRows(table, matches, sort);
		const rowIndices = ordered.slice(start, end);
		const rows = rowIndices.map(rowIndex => readTableRow(table, rowIndex));

		return {
			rows,
			rowIndices,
			page,
			pageSize,
			totalRows: table.totalRows,
			totalMatchedRows: matches.length,
		};
	}

	/**
	 * Row indices for a table in the order the user is currently looking at it: the active
	 * filter applied, then the active sort.
	 */
	public async getOrderedRowIndices(index: number, searchTerm: string, sort: TableSortRequest | null): Promise<{
		table: TablePreviewData;
		/** null when the table is paged from disk, i.e. exported in natural row order. */
		rowIndices: number[] | null;
	}> {
		const table = await this.getTablePreview(index);
		if (!isTableFullyLoaded(table)) {
			if (searchTerm.trim() || sort) {
				throw new Error(describeTableTooLarge(table));
			}
			return { table, rowIndices: null };
		}
		const normalizedTerm = searchTerm.trim().toLowerCase();
		const base = normalizedTerm
			? this.getMatchingTableRows(index, table, normalizedTerm)
			: Array.from({ length: table.totalRows }, (_, rowIndex) => rowIndex);
		return { table, rowIndices: this.orderTableRows(table, base, sort) };
	}

	private getHdu(index: number): HduManifest {
		const hdu = this._documentData.hdus[index];
		if (!hdu) {
			throw new Error(`Unable to locate HDU ${index}.`);
		}
		return hdu;
	}

	private async getTablePreview(index: number): Promise<TablePreviewData> {
		const cached = this.tablePreviewCache.get(index);
		if (cached) {
			return cached;
		}
		const existing = this.inflightTablePreviews.get(index);
		if (existing) {
			return existing;
		}

		const hdu = this.getHdu(index);
		const promise = loadTablePreview(this._documentData.filePath, hdu)
			.then((table) => {
				this.tablePreviewCache.set(index, table);
				this.tableSearchCache.delete(index);
				this.inflightTablePreviews.delete(index);
				return table;
			})
			.catch((error) => {
				this.inflightTablePreviews.delete(index);
				throw error;
			});
		this.inflightTablePreviews.set(index, promise);
		return promise;
	}

	/**
	 * Sorting only ever needs one column, so decode that column rather than whole rows. The
	 * resulting order is cached because paging through a sorted table would otherwise re-sort
	 * every row on each page turn.
	 */
	private orderTableRows(table: TablePreviewData, rowIndices: number[], sort: TableSortRequest | null): number[] {
		return sortTableRowIndices(
			(rowIndex, columnIndex) => readTableRow(table, rowIndex)[columnIndex] ?? '',
			rowIndices,
			sort
		);
	}

	private getMatchingTableRows(index: number, table: TablePreviewData, term: string): number[] {
		const cached = this.tableSearchCache.get(index);
		// Narrowing an existing search only has to scan the rows that already matched.
		const sourceIndices = cached && term.startsWith(cached.term)
			? cached.matches
			: Array.from({ length: table.totalRows }, (_, rowIndex) => rowIndex);

		const matches: number[] = [];
		for (const rowIndex of sourceIndices) {
			if (readTableRowText(table, rowIndex).includes(term)) {
				matches.push(rowIndex);
			}
		}
		this.tableSearchCache.set(index, { term, matches });
		return matches;
	}

	public dispose(): void {
		this._onDidDispose.fire();
		super.dispose();
	}
}

export class FitsEditorProvider implements vscode.CustomReadonlyEditorProvider<FitsDocument> {
	private static readonly viewType = 'astronomy.fits';
	private readonly webviews = new WebviewCollection();
	/**
	 * Panels that have gone away. Requests are answered asynchronously, so a slow read can
	 * finish after the user closed the tab; posting to a disposed webview rejects, and an
	 * unhandled rejection in the extension host is user-visible noise.
	 */
	private readonly disposedPanels = new WeakSet<vscode.WebviewPanel>();

	public static register(context: vscode.ExtensionContext): vscode.Disposable {
		return vscode.window.registerCustomEditorProvider(
			FitsEditorProvider.viewType,
			new FitsEditorProvider(context),
			{
				webviewOptions: {
					retainContextWhenHidden: true,
				},
				supportsMultipleEditorsPerDocument: false,
			}
		);
	}

	constructor(private readonly context: vscode.ExtensionContext) { }

	public async openCustomDocument(
		uri: vscode.Uri,
		openContext: { backupId?: string },
		_token: vscode.CancellationToken
	): Promise<FitsDocument> {
		const document = await FitsDocument.create(uri, openContext.backupId);
		const listeners: vscode.Disposable[] = [];
		document.onDidDispose(() => disposeAll(listeners));
		return document;
	}

	public async resolveCustomEditor(
		document: FitsDocument,
		webviewPanel: vscode.WebviewPanel,
		_token: vscode.CancellationToken
	): Promise<void> {
		// Extensions such as .cat are claimed by this editor but are usually plain text. Hand
		// those straight back to the built-in text editor rather than showing an empty preview.
		if (!document.isFits) {
			await this.reopenAsText(document, webviewPanel);
			return;
		}

		this.webviews.add(document.uri, webviewPanel);

		webviewPanel.webview.options = {
			enableScripts: true,
			localResourceRoots: [this.context.extensionUri],
		};
		webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);

		const messageSubscription = webviewPanel.webview.onDidReceiveMessage(async (message: unknown) => {
			await this.onMessage(document, webviewPanel, message);
		});
		webviewPanel.onDidDispose(() => {
			this.disposedPanels.add(webviewPanel);
			messageSubscription.dispose();
		});
	}

	/**
	 * Replace this editor with the built-in text editor.
	 *
	 * The explanatory page is rendered first so the tab is never blank, and the panel is only
	 * disposed once the text editor has actually opened -- disposing first leaves nothing behind
	 * if the command fails.
	 */
	private async reopenAsText(document: FitsDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
		webviewPanel.webview.options = { enableScripts: false };
		webviewPanel.webview.html = this.getNotFitsHtml(webviewPanel.webview, document.documentData.fileName);

		try {
			await vscode.commands.executeCommand(
				'vscode.openWith',
				document.uri,
				'default',
				{ viewColumn: webviewPanel.viewColumn ?? vscode.ViewColumn.Active }
			);
			webviewPanel.dispose();
		} catch {
			// Leave the page up: it says what happened and how to open the file.
		}
	}

	private getNotFitsHtml(webview: vscode.Webview, fileName: string): string {
		const styleResetUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'reset.css'));
		const styleVSCodeUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vscode.css'));
		return /* html */`
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource};">
				<link href="${styleResetUri}" rel="stylesheet" />
				<link href="${styleVSCodeUri}" rel="stylesheet" />
				<title>Not a FITS file</title>
			</head>
			<body>
				<p><strong>${escapeHtml(fileName)}</strong> is not a FITS file, so there is nothing to preview.</p>
				<p>Opening it in the text editor instead. If that does not happen, use
				<em>Open With&hellip;</em> from the file's context menu and pick <em>Text Editor</em>.</p>
			</body>
			</html>`;
	}

	private async onMessage(document: FitsDocument, panel: vscode.WebviewPanel, message: unknown): Promise<void> {
		const payload = message as { type?: string };
		switch (payload?.type) {
			case 'ready':
				this.postMessage<InitPayload>(panel, 'init', {
					manifest: document.documentData,
					config: {
						defaultTablePageSize: DEFAULT_TABLE_PAGE_SIZE,
						tablePageSizes: TABLE_PAGE_SIZES,
					},
				});
				return;
			case 'request':
				await this.handleRequest(document, panel, message as RequestMessage);
				return;
			default:
				return;
		}
	}

	private async handleRequest(document: FitsDocument, panel: vscode.WebviewPanel, message: RequestMessage): Promise<void> {
		const requestId = message.requestId;
		if (this.disposedPanels.has(panel)) {
			return;
		}
		try {
			let result: unknown;
			switch (message.method) {
				case 'getHeaderCards': {
					const hduIndex = readHduIndex(message.args);
					result = await document.getHeaderCards(hduIndex);
					break;
				}
				case 'getImagePreview': {
						const hduIndex = readHduIndex(message.args);
						const hdu = readHdu(document, hduIndex);
						let preview;
						try {
							const imageRequest = readImagePreviewRequest(message.args);
							preview = hdu.dimensions.length >= 2
								? await loadImageSlicePreview(document.documentData.filePath, hdu, imageRequest)
								: await loadImagePreview(document.documentData.filePath, hdu);
						} catch (error) {
							throw rewriteImagePreviewError(error, hdu);
						}
						result = {
							width: preview.width,
							height: preview.height,
							pixels: toArrayBuffer(new Uint8Array(preview.pixels.buffer, preview.pixels.byteOffset, preview.pixels.byteLength)),
							scaleModes: preview.scaleModes,
							defaultScaleMode: preview.defaultScaleMode,
							defaultStretch: preview.defaultStretch,
							wcs: preview.wcs,
							bunit: preview.bunit,
							bayer: preview.bayer ?? null,
							downsample: preview.downsample ?? 1,
							displayAxes: preview.displayAxes,
							sliceAxes: preview.sliceAxes,
							collapse: preview.collapse,
						};
						break;
				}
				case 'getSpectrumPreview': {
					const hduIndex = readHduIndex(message.args);
					const hdu = readHdu(document, hduIndex);
					const spectrum = await loadSpectrumPreview(
						document.documentData.filePath,
						hdu,
						readSpectrumPreviewRequest(message.args)
					);
					result = {
						axis: spectrum.axis,
						axisMeta: spectrum.axisMeta,
						axisValues: toArrayBuffer(new Uint8Array(spectrum.axisValues.buffer, spectrum.axisValues.byteOffset, spectrum.axisValues.byteLength)),
						values: toArrayBuffer(new Uint8Array(spectrum.values.buffer, spectrum.values.byteOffset, spectrum.values.byteLength)),
						x: spectrum.x,
						y: spectrum.y,
						mode: spectrum.mode,
						radius: spectrum.radius,
						sampleCount: spectrum.sampleCount,
					};
					break;
				}
				case 'getTableMeta': {
					const hduIndex = readHduIndex(message.args);
					result = await document.getTableMeta(hduIndex);
					break;
				}
				case 'getTablePage': {
					const hduIndex = readHduIndex(message.args);
					const page = readPage(message.args);
					const pageSize = readPageSize(message.args);
					const searchTerm = typeof message.args?.searchTerm === 'string' ? message.args.searchTerm : '';
					const sort = readTableSort(message.args);
					result = await document.getTablePage(hduIndex, page, pageSize, searchTerm, sort);
					break;
				}
				case 'exportTableCsv': {
					const hduIndex = readHduIndex(message.args);
					const searchTerm = typeof message.args?.searchTerm === 'string' ? message.args.searchTerm : '';
					const sort = readTableSort(message.args);
					result = await this.exportTableCsv(document, hduIndex, searchTerm, sort);
					break;
				}
				default:
					throw new Error(`Unsupported request method: ${message.method}`);
			}

			this.postMessage(panel, 'response', {
				requestId,
				result,
			});
		} catch (error: unknown) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.postMessage(panel, 'response', {
				requestId,
				error: errorMessage,
			});
		}
	}

	/**
	 * Write the table out as CSV, exactly as the user currently has it filtered and sorted.
	 * The destination comes from the standard save dialog, so nothing is written anywhere the
	 * user has not chosen.
	 */
	private async exportTableCsv(
		document: FitsDocument,
		hduIndex: number,
		searchTerm: string,
		sort: TableSortRequest | null
	): Promise<{ saved: boolean; path?: string; rowCount?: number }> {
		const { table, rowIndices } = await document.getOrderedRowIndices(hduIndex, searchTerm, sort);
		if (!table.columns.length) {
			throw new Error(`HDU ${hduIndex} has no table columns to export.`);
		}

		const hdu = readHdu(document, hduIndex);
		const baseName = document.documentData.fileName.replace(/\.[^.]+$/, '');
		const suggestedName = `${baseName}_hdu${hduIndex}${hdu.extName ? `_${sanitizeFileNamePart(hdu.extName)}` : ''}.csv`;
		const target = await vscode.window.showSaveDialog({
			defaultUri: vscode.Uri.joinPath(getDefaultExportDirectory(document.uri), suggestedName),
			// eslint-disable-next-line @typescript-eslint/naming-convention -- the key is the UI label
			filters: { 'CSV files': ['csv'] },
			saveLabel: 'Export CSV',
			title: `Export HDU ${hduIndex} to CSV`,
		});
		if (!target) {
			return { saved: false };
		}

		if (rowIndices) {
			const csv = buildTableCsv(table, rowIndices);
			await vscode.workspace.fs.writeFile(target, Buffer.from(csv, 'utf8'));
			return { saved: true, path: target.fsPath, rowCount: rowIndices.length };
		}

		// Paged table: stream it out a chunk at a time rather than building one huge string.
		const chunkRows = 20000;
		const parts: string[] = [`${buildCsvHeader(table)}\r\n`];
		let written = 0;
		for (let start = 0; start < table.totalRows; start += chunkRows) {
			const rows = await readTableRowRange(table, start, chunkRows);
			if (!rows.length) {
				break;
			}
			parts.push(`${rows.map(buildCsvRow).join('\r\n')}\r\n`);
			written += rows.length;
		}
		await vscode.workspace.fs.writeFile(target, Buffer.from(parts.join(''), 'utf8'));
		return { saved: true, path: target.fsPath, rowCount: written };
	}

	private getHtmlForWebview(webview: vscode.Webview): string {
		const nonce = getNonce();
		const extensionUri = this.context.extensionUri;

		const controlsScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'controls.js'));
		const fitsScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'fitsFile.js'));
		const imagePreviewScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'simpleFitsImagePreview.js'));
		const styleResetUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'reset.css'));
		const styleVSCodeUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'vscode.css'));
		const styleMainUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'fitsFile.css'));

		return /* html */`
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta
					http-equiv="Content-Security-Policy"
					content="default-src 'none'; img-src ${webview.cspSource} blob: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource} data:;"
				>
				<meta name="viewport" content="width=device-width, initial-scale=1.0">

				<link href="${styleResetUri}" rel="stylesheet" />
				<link href="${styleVSCodeUri}" rel="stylesheet" />
				<link href="${styleMainUri}" rel="stylesheet" />

				<title>MyFits</title>
			</head>
			<body>
				<div class="fits-container">
					<header class="header">
						<div class="title"></div>
					</header>

					<div class="top-container">
						<div class="left-container"></div>
						<div class="divider-vertical" id="divider-vertical"></div>
						<div class="right-container">
							<div class="placeholder header-placeholder">Select an HDU to inspect its header.</div>
						</div>
					</div>

					<div class="divider-horizontal" id="divider-horizontal"></div>

						<div class="bottom-container">
							<div class="data-meta"></div>
							<div class="data-stack">
								<div class="placeholder data-placeholder">Select an HDU to preview image or table data.</div>
								<div class="image-pane hidden"></div>
								<div class="table-pane"></div>
							</div>
						</div>

							<footer>MyFits @ AstroMy Project | Designed by&nbsp;<a href="https://lmytime.com">Mingyu Li</a></footer>
						</div>
				<script nonce="${nonce}" src="${controlsScriptUri}"></script>
				<script nonce="${nonce}" src="${imagePreviewScriptUri}"></script>
				<script nonce="${nonce}" src="${fitsScriptUri}"></script>
			</body>
			</html>`;
	}

	private postMessage<T>(panel: vscode.WebviewPanel, type: string, body: T): void {
		if (this.disposedPanels.has(panel)) {
			return;
		}
		// The panel can also be disposed between the check and the post, so swallow the
		// resulting rejection rather than letting it surface as an extension-host error.
		void Promise.resolve(panel.webview.postMessage({ type, body })).then(undefined, () => undefined);
	}
}

class WebviewCollection {
	private readonly webviews = new Set<{ resource: string; webviewPanel: vscode.WebviewPanel }>();

	public add(uri: vscode.Uri, webviewPanel: vscode.WebviewPanel): void {
		const entry = { resource: uri.toString(), webviewPanel };
		this.webviews.add(entry);
		webviewPanel.onDidDispose(() => {
			this.webviews.delete(entry);
		});
	}
}

function readHdu(document: FitsDocument, hduIndex: number): HduManifest {
	const hdu = document.documentData.hdus[hduIndex];
	if (!hdu) {
		throw new Error(`Unable to locate HDU ${hduIndex}.`);
	}
	return hdu;
}

function readHduIndex(args: Record<string, any> | undefined): number {
	const hduIndex = args?.hduIndex;
	if (typeof hduIndex !== 'number' || !Number.isInteger(hduIndex) || hduIndex < 0) {
		throw new Error('A valid HDU index is required.');
	}
	return hduIndex;
}

function readImagePreviewRequest(args: Record<string, any> | undefined): ImagePreviewRequest {
	const request: ImagePreviewRequest = {};
	if (typeof args?.xAxis !== 'undefined') {
		request.xAxis = readOptionalAxis(args.xAxis, 'xAxis');
	}
	if (typeof args?.yAxis !== 'undefined') {
		request.yAxis = readOptionalAxis(args.yAxis, 'yAxis');
	}
	if (args?.slices && typeof args.slices === 'object') {
		const slices: Record<number, number> = {};
		for (const [axisKey, value] of Object.entries(args.slices)) {
			const axis = Number(axisKey);
			if (!Number.isInteger(axis) || axis < 0 || typeof value !== 'number' || !Number.isInteger(value)) {
				throw new Error('Image slice indexes must be integer values keyed by axis.');
			}
			slices[axis] = value;
		}
		request.slices = slices;
	}
	if (typeof args?.collapse !== 'undefined' && args.collapse !== null) {
		const collapse = args.collapse;
		if (
			typeof collapse !== 'object' ||
			typeof collapse.axis !== 'number' ||
			typeof collapse.start !== 'number' ||
			typeof collapse.end !== 'number' ||
			(collapse.method !== 'sum' && collapse.method !== 'mean' && collapse.method !== 'median')
		) {
			throw new Error('A valid image collapse request is required.');
		}
		request.collapse = {
			axis: collapse.axis,
			start: collapse.start,
			end: collapse.end,
			method: collapse.method,
		};
	}
	return request;
}

function readSpectrumPreviewRequest(args: Record<string, any> | undefined): SpectrumPreviewRequest {
	const x = args?.x;
	const y = args?.y;
	if (typeof x !== 'number' || !Number.isInteger(x) || typeof y !== 'number' || !Number.isInteger(y)) {
		throw new Error('Valid spectrum pixel coordinates are required.');
	}
	const request: SpectrumPreviewRequest = {
		x,
		y,
	};
	if (typeof args?.xAxis !== 'undefined') {
		request.xAxis = readOptionalAxis(args.xAxis, 'xAxis');
	}
	if (typeof args?.yAxis !== 'undefined') {
		request.yAxis = readOptionalAxis(args.yAxis, 'yAxis');
	}
	if (typeof args?.spectralAxis !== 'undefined') {
		request.spectralAxis = readOptionalAxis(args.spectralAxis, 'spectralAxis');
	}
	if (args?.mode === 'single' || args?.mode === 'circular') {
		request.mode = args.mode;
	}
	if (typeof args?.radius !== 'undefined') {
		if (typeof args.radius !== 'number' || !Number.isFinite(args.radius)) {
			throw new Error('A valid spectrum radius is required.');
		}
		request.radius = args.radius;
	}
	if (args?.slices && typeof args.slices === 'object') {
		const slices: Record<number, number> = {};
		for (const [axisKey, value] of Object.entries(args.slices)) {
			const axis = Number(axisKey);
			if (!Number.isInteger(axis) || axis < 0 || typeof value !== 'number' || !Number.isInteger(value)) {
				throw new Error('Spectrum slice indexes must be integer values keyed by axis.');
			}
			slices[axis] = value;
		}
		request.slices = slices;
	}
	return request;
}

function readOptionalAxis(value: unknown, label: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
		throw new Error(`A valid ${label} is required.`);
	}
	return value;
}

function readPage(args: Record<string, any> | undefined): number {
	const page = args?.page;
	if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) {
		throw new Error('A valid page is required.');
	}
	return page;
}

function readPageSize(args: Record<string, any> | undefined): number {
	const pageSize = args?.pageSize;
	if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize <= 0 || pageSize > 5000) {
		throw new Error('A valid page size is required.');
	}
	return pageSize;
}

function readTableSort(args: Record<string, any> | undefined): TableSortRequest | null {
	const sort = args?.sort;
	if (typeof sort === 'undefined' || sort === null) {
		return null;
	}
	if (
		typeof sort !== 'object' ||
		typeof sort.columnIndex !== 'number' ||
		!Number.isInteger(sort.columnIndex) ||
		sort.columnIndex < 0 ||
		(sort.direction !== 'asc' && sort.direction !== 'desc')
	) {
		throw new Error('A valid table sort request is required.');
	}
	return {
		columnIndex: sort.columnIndex,
		direction: sort.direction,
	};
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function emptyManifest(filePath: string): FitsManifest {
	return {
		filePath,
		fileName: filePath.replace(/^.*[\\/]/, ''),
		fileSize: 0,
		hduCount: 0,
		hdus: [],
	};
}

function getDefaultExportDirectory(uri: vscode.Uri): vscode.Uri {
	return vscode.Uri.joinPath(uri, '..');
}

function sanitizeFileNamePart(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function rewriteImagePreviewError(error: unknown, hdu: HduManifest): Error {
	const message = error instanceof Error ? error.message : String(error);
	if (/Array buffer allocation failed|Invalid typed array length|Cannot create a Buffer larger than/i.test(message)) {
		const dimensionsLabel = hdu.dimensions.length ? hdu.dimensions.join('x') : 'unknown size';
		const sizeLabel = humanFileSize(hdu.dataByteLength);
		return new Error(
			`This image HDU is too large for the built-in preview (${dimensionsLabel}, ${sizeLabel} raw data). ` +
			`Try another HDU or use a downsampled FITS file.`
		);
	}
	return error instanceof Error ? error : new Error(message);
}

function humanFileSize(bytes: number): string {
	if (!bytes) {
		return '0 B';
	}
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	const value = bytes / Math.pow(1024, exponent);
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[exponent]}`;
}
