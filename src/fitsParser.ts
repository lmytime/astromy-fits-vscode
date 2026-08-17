import { open, stat } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';
import {
	CompressedTileReader,
	isSupportedCompression,
	readCompressedImageLayout,
	tileShapeAt,
	type CompressedImageLayout,
} from './fitsCompression';

const BLOCK_SIZE = 2880;
const CARD_SIZE = 80;
const MAX_PREVIEW_PIXELS = 32_000_000;
const MAX_COLLAPSE_VALUES = 64_000_000;

export type HduType = 'PRIMARY' | 'IMAGE' | 'BINTABLE' | 'TABLE' | 'UNKNOWN';
export type HduKind = 'image' | 'table' | 'other';
export type CollapseMethod = 'sum' | 'mean' | 'median';

export interface FitsAxis {
	index: number;
	fitsIndex: number;
	size: number;
	ctype?: string;
	cunit?: string;
	label: string;
}

export interface HduManifest {
	index: number;
	type: HduType;
	kind: HduKind;
	extName?: string;
	dimensions: number[];
	axes: FitsAxis[];
	bitpix?: number;
	hasData: boolean;
	headerOffset: number;
	headerByteLength: number;
	dataOffset: number;
	dataByteLength: number;
	dataByteLengthPadded: number;
	isAsciiTable: boolean;
	tableRowLength?: number;
	tableRowCount?: number;
	/** Present when the HDU is a tile-compressed image stored inside a BINTABLE (ZIMAGE = T). */
	compressedImage?: CompressedImageInfo;
}

export interface CompressedImageInfo {
	dimensions: number[];
	bitpix?: number;
	algorithm?: string;
	/** False when the compression algorithm has no decoder here (currently HCOMPRESS_1). */
	supported: boolean;
}

export interface FitsManifest {
	filePath: string;
	fileName: string;
	fileSize: number;
	hduCount: number;
	hdus: HduManifest[];
}

/**
 * Whether the file actually begins with a FITS primary header.
 *
 * Several extensions this editor claims -- .cat above all, but also .img and .lc -- are usually
 * plain text. Opening one in a binary previewer shows nothing useful and, worse, hides the
 * content behind an editor that cannot display it.
 */
export async function isFitsFile(filePath: string): Promise<boolean> {
	const fileHandle = await open(filePath, 'r');
	try {
		const buffer = Buffer.alloc(CARD_SIZE);
		const { bytesRead } = await fileHandle.read(buffer, 0, CARD_SIZE, 0);
		if (bytesRead < 30) {
			return false;
		}
		// The standard requires the first card of a FITS file to be SIMPLE = T. A conforming
		// extension-only file starts with XTENSION, which some tools also emit.
		const card = buffer.toString('ascii', 0, bytesRead);
		return /^SIMPLE\s*=\s*T/.test(card) || /^XTENSION\s*=\s*'/.test(card);
	} finally {
		await fileHandle.close();
	}
}

export type BayerPattern = 'RGGB' | 'BGGR' | 'GRBG' | 'GBRG';

/**
 * A colour-filter-array frame from a one-shot-colour camera: a single mono plane where each
 * pixel sits under a red, green or blue filter according to a repeating 2x2 pattern.
 */
export interface BayerInfo {
	pattern: BayerPattern;
	/** XBAYROFF/YBAYROFF: where the pattern starts relative to the first stored pixel. */
	xOffset: number;
	yOffset: number;
}

export interface ImagePreviewData {
	width: number;
	height: number;
	pixels: Float32Array;
	scaleModes: Record<string, [number, number]>;
	defaultScaleMode: 'zscale';
	defaultStretch: 'linear';
	wcs: LinearCelestialWcs | null;
	bunit?: string;
	/** Set when the HDU is a Bayer-mosaiced colour frame and the view can be demosaiced. */
	bayer?: BayerInfo | null;
	/** >1 when the slice was decimated to fit the preview budget: every Nth pixel was taken. */
	downsample?: number;
	displayAxes?: { x: number; y: number };
	sliceAxes?: ImageSliceAxis[];
	collapse?: ImageCollapseSummary | null;
}

export interface ImageSliceAxis {
	axis: number;
	index: number;
	size: number;
}

export interface ImageCollapseSummary {
	axis: number;
	start: number;
	end: number;
	method: CollapseMethod;
}

export interface ImagePreviewRequest {
	xAxis?: number;
	yAxis?: number;
	slices?: Record<number, number>;
	collapse?: ImageCollapseSummary | null;
}

export type SpectrumSampleMode = 'single' | 'circular';

export interface SpectrumPreviewRequest {
	xAxis?: number;
	yAxis?: number;
	spectralAxis?: number;
	x: number;
	y: number;
	mode?: SpectrumSampleMode;
	radius?: number;
	slices?: Record<number, number>;
}

export interface SpectrumPreviewData {
	axis: number;
	axisMeta: SpectrumAxisMeta;
	axisValues: Float64Array;
	values: Float32Array;
	x: number;
	y: number;
	mode: SpectrumSampleMode;
	radius: number;
	sampleCount: number;
}

export interface SpectrumAxisMeta {
	index: number;
	size: number;
	label: string;
	ctype?: string;
	cunit?: string;
}

export interface LinearCelestialWcs {
	/** Reference frame claimed by the header (RADESYS/RADECSYS/EQUINOX), e.g. ICRS or FK5. */
	frame: string;
	unit: 'deg';
	/** Three-letter CTYPE projection code (TAN, SIN, ARC, ...) or 'LINEAR' when absent. */
	projection: string;
	crpix: [number, number];
	crval: [number, number];
	cd: [[number, number], [number, number]];
	/** Forward SIP distortion polynomials, when CTYPE carries the -SIP suffix. */
	sip?: SipDistortion | null;
}

/**
 * Simple Imaging Polynomial distortion. The forward transform adds f(u, v) and g(u, v) to the
 * pixel offsets from the reference pixel before the CD matrix is applied, where u and v are
 * those offsets and the coefficients come from A_p_q and B_p_q.
 */
export interface SipDistortion {
	aOrder: number;
	bOrder: number;
	/** a[p][q] and b[p][q]; missing terms are zero. */
	a: number[][];
	b: number[][];
}

export interface TableColumn {
	index: number;
	name: string;
	unit: string;
	format: string;
	dim: string;
	dtype: string;
	byteWidth: number;
	repeat: number;
	typeCode: string;
	/** Explicit 0-based start of the field within a row (ASCII tables with TBCOL). */
	byteOffset?: number;
	/** TSCALn: multiplier applied to the stored value. */
	scale?: number;
	/** TZEROn: offset added after scaling. Also encodes the unsigned-integer convention. */
	zero?: number;
}

/**
 * A loaded table. Rows are decoded on demand -- turning every cell into a string up front cost
 * 5-13x the file size in heap on the catalogues in exampleFiles/ -- and for tables past
 * MAX_TABLE_BYTES the bytes are not held at all: pages are read from disk as the user turns
 * them, so a table of any size can still be browsed.
 */
export interface TablePreviewData {
	columns: TableColumn[];
	totalRows: number;
	rowLength: number;
	isAsciiTable: boolean;
	/** Present only when the whole table fits the in-memory budget. */
	bytes?: Buffer;
	/** Where to read rows from when `bytes` is absent. */
	source?: TableRowSource;
}

export interface TableRowSource {
	filePath: string;
	dataOffset: number;
}

/**
 * Above this, the table is paged from disk rather than held in memory. Whole-table operations
 * (free-text filter, sort) need every row and are refused past this size.
 */
export const MAX_TABLE_BYTES = 512 * 1024 * 1024;

export type TableSortDirection = 'asc' | 'desc';

export interface TableSortRequest {
	columnIndex: number;
	direction: TableSortDirection;
}

interface HeaderBlock {
	header: Record<string, any>;
	rawCards: string[];
	byteLength: number;
}

interface NormalizedImageSliceRequest {
	xAxis: number;
	yAxis: number;
	/** Output dimensions, after any decimation. */
	width: number;
	height: number;
	/** Take every Nth pixel along both display axes; 1 means the full-resolution slice. */
	downsample: number;
	dimensions: number[];
	slices: Map<number, number>;
	sliceAxes: ImageSliceAxis[];
	collapse: ImageCollapseSummary | null;
}

export async function scanFitsManifest(filePath: string): Promise<FitsManifest> {
	const stats = await stat(filePath);
	const fileSize = stats.size;
	const fileHandle = await open(filePath, 'r');

	const hdus: HduManifest[] = [];
	let offset = 0;
	let index = 0;

	try {
		while (offset < fileSize) {
			const headerOffset = offset;
			const headerBlock = await readHeaderBlock(fileHandle, fileSize, headerOffset);
			if (!headerBlock) {
				break;
			}

			const { header, byteLength } = headerBlock;
			offset += byteLength;

			const type = determineHduType(header, index);
			const extName = readExtName(header);
			const compressedImage = readCompressedImageInfo(header);
			// A decodable tile-compressed HDU is an image as far as the rest of the pipeline is
			// concerned: its geometry comes from the Z* keywords, not from the tile table.
			const decodable = Boolean(compressedImage?.supported);
			const kind = decodable ? 'image' : determineHduKind(header, type, index);
			const dimensions = decodable ? compressedImage!.dimensions : readDimensions(header);
			const axes = readAxes(header, dimensions);
			const bitpix = decodable
				? compressedImage!.bitpix
				: (typeof header.BITPIX === 'number' ? header.BITPIX : undefined);
			const dataByteLength = calculateDataBytes(header, type, dimensions, bitpix);
			const dataByteLengthPadded = padToBlock(dataByteLength);
			const dataOffset = offset;
			const hasData = dataByteLength > 0;
			const isAsciiTable = type === 'TABLE';
			const tableRowLength = typeof header.NAXIS1 === 'number' ? header.NAXIS1 : undefined;
			const tableRowCount = typeof header.NAXIS2 === 'number' ? header.NAXIS2 : undefined;

			hdus.push({
				index,
				type,
				kind,
				extName,
				dimensions,
				axes,
				bitpix,
				hasData,
				headerOffset,
				headerByteLength: byteLength,
				dataOffset,
				dataByteLength,
				dataByteLengthPadded,
				isAsciiTable,
				tableRowLength,
				tableRowCount,
				compressedImage,
			});

			offset += dataByteLengthPadded;
			index += 1;
		}
	} finally {
		await fileHandle.close();
	}

	return {
		filePath,
		fileName: path.basename(filePath),
		fileSize,
		hduCount: hdus.length,
		hdus,
	};
}

export async function loadHeaderCards(filePath: string, hdu: HduManifest): Promise<string[]> {
	const fileStats = await stat(filePath);
	const fileHandle = await open(filePath, 'r');
	try {
		const headerBlock = await readHeaderBlock(fileHandle, fileStats.size, hdu.headerOffset);
		if (!headerBlock) {
			throw new Error(`Unable to read header for HDU ${hdu.index}.`);
		}
		return headerBlock.rawCards;
	} finally {
		await fileHandle.close();
	}
}

export async function loadImagePreview(filePath: string, hdu: HduManifest): Promise<ImagePreviewData> {
	if (hdu.kind !== 'image') {
		throw new Error(`HDU ${hdu.index} does not contain image data.`);
	}
	if (typeof hdu.bitpix !== 'number') {
		throw new Error(`HDU ${hdu.index} is missing BITPIX.`);
	}

	const width = Math.max(1, hdu.dimensions[0] ?? 0);
	const height = Math.max(1, hdu.dimensions[1] ?? 1);
	const planePixels = width * height;
	const bytesPerPixel = Math.abs(hdu.bitpix) / 8;
	const planeByteLength = planePixels * bytesPerPixel;

	const fileStats = await stat(filePath);
	const fileHandle = await open(filePath, 'r');
	try {
		const headerBlock = await readHeaderBlock(fileHandle, fileStats.size, hdu.headerOffset);
		if (!headerBlock) {
			throw new Error(`Unable to read header for HDU ${hdu.index}.`);
		}

		const planeBytes = await readBytes(fileHandle, hdu.dataOffset, planeByteLength);
		if (planeBytes.byteLength < planeByteLength) {
			throw new Error(`Unexpected end of file while reading HDU ${hdu.index} image data.`);
		}

			const pixels = decodeImagePixels(planeBytes, hdu.bitpix, headerBlock.header, planePixels);
			return {
				width,
				height,
				pixels,
				scaleModes: computeScaleModes(pixels, width),
				defaultScaleMode: 'zscale',
				defaultStretch: 'linear',
				wcs: extractCelestialWcs(headerBlock.header),
				bunit: cleanHeaderString(headerBlock.header.BUNIT),
				bayer: readBayerInfo(headerBlock.header),
			};
		} finally {
			await fileHandle.close();
		}
	}

export async function loadTablePreview(filePath: string, hdu: HduManifest): Promise<TablePreviewData> {
	if (hdu.kind !== 'table') {
		throw new Error(`HDU ${hdu.index} does not contain table data.`);
	}

	const fileStats = await stat(filePath);
	const fileHandle = await open(filePath, 'r');
	try {
		const headerBlock = await readHeaderBlock(fileHandle, fileStats.size, hdu.headerOffset);
		if (!headerBlock) {
			throw new Error(`Unable to read header for HDU ${hdu.index}.`);
		}

		const header = headerBlock.header;
		const rowLength = typeof header.NAXIS1 === 'number' ? header.NAXIS1 : 0;
		const rowCount = typeof header.NAXIS2 === 'number' ? header.NAXIS2 : 0;
		const fieldCount = typeof header.TFIELDS === 'number' ? header.TFIELDS : 0;
		if (rowLength <= 0 || rowCount <= 0 || fieldCount <= 0) {
			return {
				columns: [],
				totalRows: rowCount,
				rowLength,
				isAsciiTable: hdu.isAsciiTable,
				bytes: Buffer.alloc(0),
			};
		}

		// Only the fixed-length rows are needed; PCOUNT covers the variable-length heap, which
		// this previewer does not display.
		const rowBytesTotal = rowLength * rowCount;
		const columns = buildTableColumns(header, hdu.isAsciiTable);

		if (rowBytesTotal > MAX_TABLE_BYTES) {
			// Too big to hold, but still perfectly browsable a page at a time.
			return {
				columns,
				totalRows: rowCount,
				rowLength,
				isAsciiTable: hdu.isAsciiTable,
				source: { filePath, dataOffset: hdu.dataOffset },
			};
		}

		const tableBytes = await readBytes(fileHandle, hdu.dataOffset, rowBytesTotal);
		if (tableBytes.byteLength < rowBytesTotal) {
			throw new Error(`Unexpected end of file while reading HDU ${hdu.index} table data.`);
		}

		return {
			columns,
			totalRows: rowCount,
			rowLength,
			isAsciiTable: hdu.isAsciiTable,
			bytes: tableBytes,
		};
	} finally {
		await fileHandle.close();
	}
}

/** True when the table is held in memory and so can be filtered and sorted as a whole. */
export function isTableFullyLoaded(table: TablePreviewData): boolean {
	return Boolean(table.bytes);
}

export function describeTableTooLarge(table: TablePreviewData): string {
	return `This table is too large to search or sort in the preview `
		+ `(${table.totalRows.toLocaleString()} rows, ${humanByteSize(table.totalRows * table.rowLength)}; `
		+ `the limit is ${humanByteSize(MAX_TABLE_BYTES)}). You can still page through it and export it.`;
}

/** Decode a single row into its display strings. Requires an in-memory table. */
export function readTableRow(table: TablePreviewData, rowIndex: number): string[] {
	if (!table.bytes || rowIndex < 0 || rowIndex >= table.totalRows || !table.rowLength) {
		return [];
	}
	const start = rowIndex * table.rowLength;
	return parseTableRow(
		table.bytes.subarray(start, start + table.rowLength),
		table.columns,
		table.isAsciiTable
	);
}

/**
 * Read a contiguous run of rows, from memory when the table is loaded and straight from the file
 * otherwise. One sequential read per page, so page size rather than table size sets the cost.
 */
export async function readTableRowRange(
	table: TablePreviewData,
	start: number,
	count: number
): Promise<string[][]> {
	const first = Math.max(0, Math.min(start, table.totalRows));
	const last = Math.max(first, Math.min(first + count, table.totalRows));
	if (last === first || !table.rowLength) {
		return [];
	}

	if (table.bytes) {
		const rows: string[][] = [];
		for (let rowIndex = first; rowIndex < last; rowIndex += 1) {
			rows.push(readTableRow(table, rowIndex));
		}
		return rows;
	}
	if (!table.source) {
		return [];
	}

	const fileHandle = await open(table.source.filePath, 'r');
	try {
		const byteLength = (last - first) * table.rowLength;
		const bytes = await readBytes(fileHandle, table.source.dataOffset + first * table.rowLength, byteLength);
		const rows: string[][] = [];
		for (let rowIndex = 0; rowIndex + first < last; rowIndex += 1) {
			const offset = rowIndex * table.rowLength;
			if (offset + table.rowLength > bytes.byteLength) {
				break;
			}
			rows.push(parseTableRow(
				bytes.subarray(offset, offset + table.rowLength),
				table.columns,
				table.isAsciiTable
			));
		}
		return rows;
	} finally {
		await fileHandle.close();
	}
}

/** Lowercased text of a row, used for the free-text row filter. */
export function readTableRowText(table: TablePreviewData, rowIndex: number): string {
	return readTableRow(table, rowIndex).join(' \u241f ').toLowerCase();
}

export function sortTableRowIndices(
	getCell: (rowIndex: number, columnIndex: number) => string,
	rowIndices: number[],
	sort: TableSortRequest | null | undefined
): number[] {
	if (!sort || !Number.isInteger(sort.columnIndex) || sort.columnIndex < 0) {
		return rowIndices.slice();
	}

	const directionMultiplier = sort.direction === 'desc' ? -1 : 1;
	// Decode the sort column once per row rather than on every comparison: a comparison sort does
	// O(n log n) comparisons but only needs O(n) cell reads.
	const keys = new Map<number, string>();
	for (const rowIndex of rowIndices) {
		keys.set(rowIndex, getCell(rowIndex, sort.columnIndex) ?? '');
	}

	return rowIndices
		.map((rowIndex, originalIndex) => ({ rowIndex, originalIndex }))
		.sort((left, right) => {
			const result = compareTableCellValues(
				keys.get(left.rowIndex) ?? '',
				keys.get(right.rowIndex) ?? '',
				directionMultiplier
			);
			if (result !== 0) {
				return result;
			}
			return left.originalIndex - right.originalIndex;
		})
		.map(entry => entry.rowIndex);
}

/** RFC 4180: quote a field only when it contains a delimiter, a quote, or a newline. */
export function escapeCsvField(value: string): string {
	if (!/[",\r\n]/.test(value)) {
		return value;
	}
	return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Render selected rows as CSV. Column units are folded into the header so the export carries
 * them; multi-element cells keep their `[a, b, c]` form and get quoted, so the row stays one
 * CSV field rather than silently widening the table.
 */
export function buildCsvHeader(table: TablePreviewData): string {
	return table.columns
		.map(column => escapeCsvField(column.unit ? `${column.name} [${column.unit}]` : column.name))
		.join(',');
}

export function buildCsvRow(cells: string[]): string {
	return cells.map(escapeCsvField).join(',');
}

export function buildTableCsv(table: TablePreviewData, rowIndices: number[]): string {
	const lines: string[] = [
		table.columns
			.map(column => escapeCsvField(column.unit ? `${column.name} [${column.unit}]` : column.name))
			.join(','),
	];

	for (const rowIndex of rowIndices) {
		lines.push(readTableRow(table, rowIndex).map(escapeCsvField).join(','));
	}
	// Trailing newline so the file ends cleanly for line-oriented tools.
	return `${lines.join('\r\n')}\r\n`;
}

function humanByteSize(bytes: number): string {
	const units = ['B', 'KB', 'MB', 'GB'];
	const exponent = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
	return `${(bytes / Math.pow(1024, exponent)).toFixed(exponent ? 1 : 0)} ${units[exponent]}`;
}

function compareTableCellValues(left: string, right: string, directionMultiplier: number): number {
	const leftEmpty = !left.trim();
	const rightEmpty = !right.trim();
	if (leftEmpty || rightEmpty) {
		if (leftEmpty && rightEmpty) {
			return 0;
		}
		return leftEmpty ? 1 : -1;
	}

	const leftNumber = parseSortableNumber(left);
	const rightNumber = parseSortableNumber(right);
	if (typeof leftNumber === 'number' || typeof rightNumber === 'number') {
		if (typeof leftNumber !== 'number') {
			return 1;
		}
		if (typeof rightNumber !== 'number') {
			return -1;
		}
		return (leftNumber - rightNumber) * directionMultiplier;
	}

	return left.localeCompare(right, undefined, {
		numeric: true,
		sensitivity: 'base',
	}) * directionMultiplier;
}

function parseSortableNumber(value: string): number | undefined {
	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export interface ImagePreviewOptions {
	/** Pixel budget for one slice; anything larger is decimated to fit. Exposed for tests. */
	maxPreviewPixels?: number;
}

export async function loadImageSlicePreview(
	filePath: string,
	hdu: HduManifest,
	request: ImagePreviewRequest = {},
	options: ImagePreviewOptions = {}
): Promise<ImagePreviewData> {
	if (hdu.kind !== 'image') {
		throw new Error(`HDU ${hdu.index} does not contain image data.`);
	}
	if (typeof hdu.bitpix !== 'number') {
		throw new Error(`HDU ${hdu.index} is missing BITPIX.`);
	}

	const fileStats = await stat(filePath);
	const fileHandle = await open(filePath, 'r');
	try {
		const headerBlock = await readHeaderBlock(fileHandle, fileStats.size, hdu.headerOffset);
		if (!headerBlock) {
			throw new Error(`Unable to read header for HDU ${hdu.index}.`);
		}

		const sliceRequest = normalizeImagePreviewRequest(hdu, headerBlock.header, request, options);
		const pixels = await readImageSlicePixels(fileHandle, hdu, headerBlock.header, sliceRequest);
		return {
			width: sliceRequest.width,
			height: sliceRequest.height,
			pixels,
			scaleModes: computeScaleModes(pixels, sliceRequest.width),
			defaultScaleMode: 'zscale',
			defaultStretch: 'linear',
			wcs: scaleWcsForDownsample(
				extractCelestialWcsForAxes(headerBlock.header, sliceRequest.xAxis, sliceRequest.yAxis),
				sliceRequest.downsample
			),
			downsample: sliceRequest.downsample,
			bunit: cleanHeaderString(headerBlock.header.BUNIT),
			// The mosaic only lines up when the two detector axes are the ones on screen, in
			// their natural order; a transposed or collapsed view is no longer a Bayer grid.
			bayer: sliceRequest.xAxis === 0 && sliceRequest.yAxis === 1 && !sliceRequest.collapse
				? readBayerInfo(headerBlock.header)
				: null,
			displayAxes: {
				x: sliceRequest.xAxis,
				y: sliceRequest.yAxis,
			},
			sliceAxes: sliceRequest.sliceAxes,
			collapse: sliceRequest.collapse,
		};
	} finally {
		await fileHandle.close();
	}
}

export async function loadSpectrumPreview(
	filePath: string,
	hdu: HduManifest,
	request: SpectrumPreviewRequest
): Promise<SpectrumPreviewData> {
	if (hdu.kind !== 'image') {
		throw new Error(`HDU ${hdu.index} does not contain image data.`);
	}
	if (typeof hdu.bitpix !== 'number') {
		throw new Error(`HDU ${hdu.index} is missing BITPIX.`);
	}

	const fileStats = await stat(filePath);
	const fileHandle = await open(filePath, 'r');
	try {
		const headerBlock = await readHeaderBlock(fileHandle, fileStats.size, hdu.headerOffset);
		if (!headerBlock) {
			throw new Error(`Unable to read header for HDU ${hdu.index}.`);
		}

		const normalized = normalizeSpectrumPreviewRequest(hdu, headerBlock.header, request);
		const bytesPerPixel = Math.abs(hdu.bitpix) / 8;
		const values = new Float32Array(normalized.dimensions[normalized.spectralAxis]);
		if (hdu.compressedImage?.supported) {
			await readCompressedSpectrumValues(fileHandle, hdu, headerBlock.header, normalized, values);
			return {
				axis: normalized.spectralAxis,
				axisMeta: buildSpectrumAxisMeta(hdu, normalized.spectralAxis),
				axisValues: buildAxisWorldValues(headerBlock.header, normalized.spectralAxis, values.length),
				values,
				x: normalized.x,
				y: normalized.y,
				mode: normalized.mode,
				radius: normalized.radius,
				sampleCount: normalized.sampleCount,
			};
		}
		const reader = new BufferedFileReader(fileHandle);
		for (let spectralIndex = 0; spectralIndex < values.length; spectralIndex += 1) {
			values[spectralIndex] = await readSpectrumValue(
				fileHandle,
				reader,
				hdu,
				headerBlock.header,
				normalized,
				spectralIndex,
				bytesPerPixel
			);
		}

		return {
			axis: normalized.spectralAxis,
			axisMeta: buildSpectrumAxisMeta(hdu, normalized.spectralAxis),
			axisValues: buildAxisWorldValues(headerBlock.header, normalized.spectralAxis, values.length),
			values,
			x: normalized.x,
			y: normalized.y,
			mode: normalized.mode,
			radius: normalized.radius,
			sampleCount: normalized.sampleCount,
		};
	} finally {
		await fileHandle.close();
	}
}

interface NormalizedSpectrumPreviewRequest {
	xAxis: number;
	yAxis: number;
	spectralAxis: number;
	x: number;
	y: number;
	mode: SpectrumSampleMode;
	radius: number;
	dimensions: number[];
	slices: Map<number, number>;
	sampleRows: SpectrumSampleRow[];
	sampleCount: number;
}

interface SpectrumSampleRow {
	y: number;
	xStart: number;
	xEnd: number;
}

function normalizeSpectrumPreviewRequest(
	hdu: HduManifest,
	header: Record<string, any>,
	request: SpectrumPreviewRequest
): NormalizedSpectrumPreviewRequest {
	const dimensions = hdu.dimensions.map(size => Math.max(0, size));
	const activeAxes = getActiveAxisIndices(dimensions);
	if (activeAxes.length < 3) {
		throw new Error(`HDU ${hdu.index} does not have a spectral cube axis.`);
	}
	if (activeAxes.length > 4) {
		throw new Error(`Data cube preview supports up to 4 non-singleton dimensions; HDU ${hdu.index} has ${activeAxes.length}.`);
	}

	const [defaultX, defaultY] = chooseDefaultDisplayAxes(header, dimensions);
	const xAxis = normalizeAxisIndex(request.xAxis, defaultX, dimensions.length, 'X display');
	const yAxis = normalizeAxisIndex(request.yAxis, defaultY, dimensions.length, 'Y display');
	if (xAxis === yAxis) {
		throw new Error('Display axes must be different.');
	}
	const spectralAxis = normalizeAxisIndex(
		request.spectralAxis,
		chooseDefaultSpectralAxis(header, dimensions, xAxis, yAxis),
		dimensions.length,
		'Spectral'
	);
	if (spectralAxis === xAxis || spectralAxis === yAxis) {
		throw new Error('Spectral axis cannot be one of the display axes.');
	}
	if (dimensions[spectralAxis] <= 1) {
		throw new Error('Spectral axis must have more than one slice.');
	}

	const x = normalizeCoordinateIndex(request.x, dimensions[xAxis], 'x');
	const y = normalizeCoordinateIndex(request.y, dimensions[yAxis], 'y');
	const mode: SpectrumSampleMode = 'circular';
	const radius = clampInteger(request.radius ?? 0, 0, Math.max(dimensions[xAxis], dimensions[yAxis]));
	const sampleRows = buildSpectrumSampleRows(radius, x, y, dimensions[xAxis], dimensions[yAxis]);
	const sampleCount = sampleRows.reduce((total, row) => total + row.xEnd - row.xStart + 1, 0);
	const slices = new Map<number, number>();
	for (let axis = 0; axis < dimensions.length; axis += 1) {
		if (axis === xAxis || axis === yAxis || axis === spectralAxis) {
			continue;
		}
		slices.set(axis, normalizeSliceIndex(request.slices, axis, dimensions[axis]));
	}

	return {
		xAxis,
		yAxis,
		spectralAxis,
		x,
		y,
		mode,
		radius,
		dimensions,
		slices,
		sampleRows,
		sampleCount,
	};
}

async function readSpectrumValue(
	fileHandle: FileHandle,
	reader: BufferedFileReader,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedSpectrumPreviewRequest,
	spectralIndex: number,
	bytesPerPixel: number
): Promise<number> {
	let total = 0;
	let count = 0;

	if (request.xAxis === 0) {
		for (const row of request.sampleRows) {
			const coords = new Array<number>(request.dimensions.length).fill(0);
			for (const [axis, index] of request.slices) {
				coords[axis] = index;
			}
			coords[request.xAxis] = row.xStart;
			coords[request.yAxis] = row.y;
			coords[request.spectralAxis] = spectralIndex;
			const rowPixelCount = row.xEnd - row.xStart + 1;
			const rowByteLength = rowPixelCount * bytesPerPixel;
			const rowStart = hdu.dataOffset + computeLinearPixelOffset(coords, request.dimensions) * bytesPerPixel;
			const rowBytes = await readBytes(fileHandle, rowStart, rowByteLength);
			if (rowBytes.byteLength < rowByteLength) {
				throw new Error(`Unexpected end of file while reading HDU ${hdu.index} image data.`);
			}
			const rowPixels = decodeImagePixels(rowBytes, hdu.bitpix!, header, rowPixelCount);
			for (const value of rowPixels) {
				if (Number.isFinite(value)) {
					total += value;
					count += 1;
				}
			}
		}
		return count ? total : Number.NaN;
	}

	for (const row of request.sampleRows) {
		const coords = new Array<number>(request.dimensions.length).fill(0);
		for (const [axis, index] of request.slices) {
			coords[axis] = index;
		}
		coords[request.yAxis] = row.y;
		coords[request.spectralAxis] = spectralIndex;
		for (let x = row.xStart; x <= row.xEnd; x += 1) {
			coords[request.xAxis] = x;
			const value = await readPixel(reader, hdu, header, request.dimensions, coords, bytesPerPixel);
			if (Number.isFinite(value)) {
				total += value;
				count += 1;
			}
		}
	}
	return count ? total : Number.NaN;
}

function buildSpectrumSampleRows(
	radius: number,
	x: number,
	y: number,
	width: number,
	height: number
): SpectrumSampleRow[] {
	const rows: SpectrumSampleRow[] = [];
	for (let dy = -radius; dy <= radius; dy += 1) {
		const sampleY = y + dy;
		if (sampleY < 0 || sampleY >= height) {
			continue;
		}
		const dxLimit = Math.floor(Math.sqrt(Math.max(0, radius * radius - dy * dy)));
		const xStart = Math.max(0, x - dxLimit);
		const xEnd = Math.min(width - 1, x + dxLimit);
		rows.push({ y: sampleY, xStart, xEnd });
	}
	return rows.length ? rows : [{ y, xStart: x, xEnd: x }];
}

function normalizeImagePreviewRequest(
	hdu: HduManifest,
	header: Record<string, any>,
	request: ImagePreviewRequest,
	options: ImagePreviewOptions = {}
): NormalizedImageSliceRequest {
	const dimensions = hdu.dimensions.map(size => Math.max(0, size));
	const dimensionCount = dimensions.length;
	const activeAxes = getActiveAxisIndices(dimensions);
	const selectableAxes = activeAxes.length >= 2
		? activeAxes
		: dimensions.map((size, axis) => ({ size, axis })).filter(entry => entry.size > 0).map(entry => entry.axis);
	if (selectableAxes.length < 2) {
		throw new Error(`HDU ${hdu.index} image preview requires at least 2 axes.`);
	}
	if (activeAxes.length > 4) {
		throw new Error(`Data cube preview supports up to 4 non-singleton dimensions; HDU ${hdu.index} has ${activeAxes.length}.`);
	}

	const [defaultX, defaultY] = chooseDefaultDisplayAxes(header, dimensions);
	const xAxis = normalizeAxisIndex(request.xAxis, defaultX, dimensionCount, 'X display');
	const yAxis = normalizeAxisIndex(request.yAxis, defaultY, dimensionCount, 'Y display');
	if (xAxis === yAxis) {
		throw new Error('Display axes must be different.');
	}
	if (activeAxes.length >= 2 && (!activeAxes.includes(xAxis) || !activeAxes.includes(yAxis))) {
		throw new Error('Display axes must use non-singleton dimensions.');
	}

	const sourceWidth = dimensions[xAxis];
	const sourceHeight = dimensions[yAxis];
	if (sourceWidth <= 0 || sourceHeight <= 0) {
		throw new Error(`Selected display axes have invalid dimensions (${sourceWidth}x${sourceHeight}).`);
	}

	// Rather than refuse anything past the budget, take every Nth pixel. A 19372x19372 mosaic is
	// still worth looking at; a message saying it is too large is not.
	const budget = Math.max(1, options.maxPreviewPixels ?? MAX_PREVIEW_PIXELS);
	const downsample = chooseDownsampleFactor(sourceWidth, sourceHeight, budget);
	const width = Math.ceil(sourceWidth / downsample);
	const height = Math.ceil(sourceHeight / downsample);

	const collapse = normalizeCollapseRequest(request.collapse, dimensions, xAxis, yAxis);
	if (collapse && width * height * (collapse.end - collapse.start + 1) > MAX_COLLAPSE_VALUES) {
		throw new Error('Collapse range is too large for the built-in preview.');
	}

	const slices = new Map<number, number>();
	const sliceAxes: ImageSliceAxis[] = [];
	for (let axis = 0; axis < dimensionCount; axis += 1) {
		if (axis === xAxis || axis === yAxis || axis === collapse?.axis) {
			continue;
		}
		const index = normalizeSliceIndex(request.slices, axis, dimensions[axis]);
		slices.set(axis, index);
		if (dimensions[axis] <= 1) {
			continue;
		}
		sliceAxes.push({
			axis,
			index,
			size: dimensions[axis],
		});
	}

	return {
		xAxis,
		yAxis,
		width,
		height,
		downsample,
		dimensions,
		slices,
		sliceAxes,
		collapse,
	};
}

/** Smallest integer stride that brings the slice within `budget` pixels. */
export function chooseDownsampleFactor(width: number, height: number, budget: number): number {
	const total = width * height;
	if (total <= budget) {
		return 1;
	}
	let factor = Math.ceil(Math.sqrt(total / budget));
	while (Math.ceil(width / factor) * Math.ceil(height / factor) > budget) {
		factor += 1;
	}
	return factor;
}

async function readImageSlicePixels(
	fileHandle: FileHandle,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedImageSliceRequest
): Promise<Float32Array> {
	const pixelCount = request.width * request.height;
	const pixels = new Float32Array(pixelCount);
	const bytesPerPixel = Math.abs(hdu.bitpix!) / 8;

	if (hdu.compressedImage?.supported) {
		return readCompressedSlicePixels(fileHandle, hdu, header, request);
	}

	const reader = new BufferedFileReader(fileHandle);

	if (request.collapse) {
		if ((request.collapse.method === 'sum' || request.collapse.method === 'mean') && request.xAxis === 0) {
			return readCollapsedRows(fileHandle, hdu, header, request, bytesPerPixel);
		}
		await forEachSlicePixel(request, async (x, y) => {
			pixels[y * request.width + x] = await readCollapsedPixel(reader, hdu, header, request, x, y, bytesPerPixel);
		});
		return pixels;
	}

	if (request.xAxis === 0) {
		const sourceWidth = request.dimensions[request.xAxis];
		const rowByteLength = sourceWidth * bytesPerPixel;
		for (let y = 0; y < request.height; y += 1) {
			const coords = buildBaseCoordinates(request);
			coords[request.xAxis] = 0;
			coords[request.yAxis] = y * request.downsample;
			const rowStart = hdu.dataOffset + computeLinearPixelOffset(coords, request.dimensions) * bytesPerPixel;
			const rowBytes = await readBytes(fileHandle, rowStart, rowByteLength);
			if (rowBytes.byteLength < rowByteLength) {
				throw new Error(`Unexpected end of file while reading HDU ${hdu.index} image data.`);
			}
			const rowPixels = decodeImagePixels(rowBytes, hdu.bitpix!, header, sourceWidth);
			if (request.downsample === 1) {
				pixels.set(rowPixels, y * request.width);
				continue;
			}
			// Decimating after the read keeps this one sequential read per sampled row.
			for (let x = 0; x < request.width; x += 1) {
				pixels[y * request.width + x] = rowPixels[x * request.downsample];
			}
		}
		return pixels;
	}

	const coords = buildBaseCoordinates(request);
	await forEachSlicePixel(request, async (x, y) => {
		coords[request.xAxis] = x * request.downsample;
		coords[request.yAxis] = y * request.downsample;
		pixels[y * request.width + x] = await readPixel(reader, hdu, header, request.dimensions, coords, bytesPerPixel);
	});
	return pixels;
}

/**
 * Pull a 2-D slice out of a tile-compressed image. Only the tiles that intersect the slice are
 * decoded, so previewing one plane of a large compressed cube stays cheap.
 */
async function readCompressedSlicePixels(
	fileHandle: FileHandle,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedImageSliceRequest
): Promise<Float32Array> {
	const { layout, reader } = createCompressedTileReader(fileHandle, hdu, header);
	const pixels = new Float32Array(request.width * request.height);
	const coords = buildBaseCoordinates(request);

	if (request.collapse) {
		const totals = new Float64Array(pixels.length);
		const counts = new Uint32Array(pixels.length);
		for (let index = request.collapse.start; index <= request.collapse.end; index += 1) {
			coords[request.collapse.axis] = index;
			await forEachSlicePixel(request, async (x, y) => {
				coords[request.xAxis] = x * request.downsample;
				coords[request.yAxis] = y * request.downsample;
				const value = await readCompressedPixel(reader, layout, coords);
				if (Number.isFinite(value)) {
					const pixelIndex = y * request.width + x;
					totals[pixelIndex] += value;
					counts[pixelIndex] += 1;
				}
			});
		}
		for (let index = 0; index < pixels.length; index += 1) {
			if (!counts[index]) {
				pixels[index] = Number.NaN;
			} else {
				pixels[index] = request.collapse.method === 'sum' ? totals[index] : totals[index] / counts[index];
			}
		}
		return pixels;
	}

	// Fast path for the natural orientation: copy each tile's rows straight into the output
	// instead of doing a tile lookup per pixel. Decimated views fall through to the general
	// path, which still benefits from the tile cache.
	if (request.xAxis === 0 && request.yAxis === 1 && request.downsample === 1) {
		await copyCompressedTilesIntoSlice(reader, layout, request, coords, pixels);
		return pixels;
	}

	await forEachSlicePixel(request, async (x, y) => {
		coords[request.xAxis] = x * request.downsample;
		coords[request.yAxis] = y * request.downsample;
		pixels[y * request.width + x] = await readCompressedPixel(reader, layout, coords);
	});
	return pixels;
}

async function copyCompressedTilesIntoSlice(
	reader: CompressedTileReader,
	layout: CompressedImageLayout,
	request: NormalizedImageSliceRequest,
	coords: number[],
	pixels: Float32Array
): Promise<void> {
	const tileWidth = layout.tileShape[0];
	const tileHeight = layout.tileShape[1];
	const tileCoords = new Array<number>(layout.dimensions.length).fill(0);
	for (let axis = 2; axis < layout.dimensions.length; axis += 1) {
		tileCoords[axis] = Math.floor((coords[axis] ?? 0) / layout.tileShape[axis]);
	}

	for (let tileY = 0; tileY < Math.ceil(request.height / tileHeight); tileY += 1) {
		for (let tileX = 0; tileX < Math.ceil(request.width / tileWidth); tileX += 1) {
			tileCoords[0] = tileX;
			tileCoords[1] = tileY;
			const shape = tileShapeAt(layout, tileCoords);
			if (shape[0] <= 0 || shape[1] <= 0) {
				continue;
			}
			const tile = await reader.readTile(tileCoords);

			// Skip past the higher axes that this slice holds fixed.
			let base = 0;
			let stride = shape[0] * shape[1];
			for (let axis = 2; axis < layout.dimensions.length; axis += 1) {
				base += ((coords[axis] ?? 0) - tileCoords[axis] * layout.tileShape[axis]) * stride;
				stride *= shape[axis];
			}

			for (let row = 0; row < shape[1]; row += 1) {
				const rowStart = base + row * shape[0];
				pixels.set(
					tile.subarray(rowStart, rowStart + shape[0]),
					(tileY * tileHeight + row) * request.width + tileX * tileWidth
				);
			}
		}
	}
}

async function readCompressedSpectrumValues(
	fileHandle: FileHandle,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedSpectrumPreviewRequest,
	values: Float32Array
): Promise<void> {
	const { layout, reader } = createCompressedTileReader(fileHandle, hdu, header);
	const coords = new Array<number>(request.dimensions.length).fill(0);
	for (const [axis, index] of request.slices) {
		coords[axis] = index;
	}

	for (let spectralIndex = 0; spectralIndex < values.length; spectralIndex += 1) {
		coords[request.spectralAxis] = spectralIndex;
		let total = 0;
		let count = 0;
		for (const row of request.sampleRows) {
			coords[request.yAxis] = row.y;
			for (let x = row.xStart; x <= row.xEnd; x += 1) {
				coords[request.xAxis] = x;
				const value = await readCompressedPixel(reader, layout, coords);
				if (Number.isFinite(value)) {
					total += value;
					count += 1;
				}
			}
		}
		values[spectralIndex] = count ? total : Number.NaN;
	}
}

function createCompressedTileReader(
	fileHandle: FileHandle,
	hdu: HduManifest,
	header: Record<string, any>
): { layout: CompressedImageLayout; reader: CompressedTileReader } {
	const layout = readCompressedImageLayout(header);
	if (!layout) {
		throw new Error(`HDU ${hdu.index} is not a tile-compressed image.`);
	}
	return { layout, reader: new CompressedTileReader(fileHandle, hdu.dataOffset, layout) };
}

/** Locate the tile holding `coords`, then index into it. */
async function readCompressedPixel(
	reader: CompressedTileReader,
	layout: CompressedImageLayout,
	coords: number[]
): Promise<number> {
	const tileCoords = new Array<number>(layout.dimensions.length);
	for (let axis = 0; axis < layout.dimensions.length; axis += 1) {
		tileCoords[axis] = Math.floor((coords[axis] ?? 0) / layout.tileShape[axis]);
	}

	// Edge tiles are clipped, so the intra-tile strides come from the actual tile shape.
	const shape = tileShapeAt(layout, tileCoords);
	let offset = 0;
	let stride = 1;
	for (let axis = 0; axis < layout.dimensions.length; axis += 1) {
		offset += ((coords[axis] ?? 0) - tileCoords[axis] * layout.tileShape[axis]) * stride;
		stride *= shape[axis];
	}

	const tile = await reader.readTile(tileCoords);
	return offset >= 0 && offset < tile.length ? tile[offset] : Number.NaN;
}

/**
 * Visit every pixel of the requested slice, walking the display axis with the *larger* storage
 * stride on the outside. That keeps the inner loop inside one buffered window instead of
 * jumping megabytes between neighbouring samples.
 */
async function forEachSlicePixel(
	request: NormalizedImageSliceRequest,
	visit: (x: number, y: number) => Promise<void>
): Promise<void> {
	const strideX = computeAxisStride(request.dimensions, request.xAxis);
	const strideY = computeAxisStride(request.dimensions, request.yAxis);
	if (strideX > strideY) {
		for (let x = 0; x < request.width; x += 1) {
			for (let y = 0; y < request.height; y += 1) {
				await visit(x, y);
			}
		}
		return;
	}
	for (let y = 0; y < request.height; y += 1) {
		for (let x = 0; x < request.width; x += 1) {
			await visit(x, y);
		}
	}
}

async function readCollapsedRows(
	fileHandle: FileHandle,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedImageSliceRequest,
	bytesPerPixel: number
): Promise<Float32Array> {
	const collapse = request.collapse!;
	const pixelCount = request.width * request.height;
	const totals = new Float64Array(pixelCount);
	const counts = new Uint32Array(pixelCount);
	const sourceWidth = request.dimensions[request.xAxis];
	const rowByteLength = sourceWidth * bytesPerPixel;

	for (let collapseIndex = collapse.start; collapseIndex <= collapse.end; collapseIndex += 1) {
		for (let y = 0; y < request.height; y += 1) {
			const coords = buildBaseCoordinates(request);
			coords[request.xAxis] = 0;
			coords[request.yAxis] = y * request.downsample;
			coords[collapse.axis] = collapseIndex;
			const rowStart = hdu.dataOffset + computeLinearPixelOffset(coords, request.dimensions) * bytesPerPixel;
			const rowBytes = await readBytes(fileHandle, rowStart, rowByteLength);
			if (rowBytes.byteLength < rowByteLength) {
				throw new Error(`Unexpected end of file while reading HDU ${hdu.index} image data.`);
			}
			const rowPixels = decodeImagePixels(rowBytes, hdu.bitpix!, header, sourceWidth);
			for (let x = 0; x < request.width; x += 1) {
				const value = rowPixels[x * request.downsample];
				if (Number.isFinite(value)) {
					const pixelIndex = y * request.width + x;
					totals[pixelIndex] += value;
					counts[pixelIndex] += 1;
				}
			}
		}
	}

	const pixels = new Float32Array(pixelCount);
	for (let index = 0; index < pixelCount; index += 1) {
		if (!counts[index]) {
			pixels[index] = Number.NaN;
			continue;
		}
		pixels[index] = collapse.method === 'sum' ? totals[index] : totals[index] / counts[index];
	}
	return pixels;
}

async function readCollapsedPixel(
	reader: BufferedFileReader,
	hdu: HduManifest,
	header: Record<string, any>,
	request: NormalizedImageSliceRequest,
	x: number,
	y: number,
	bytesPerPixel: number
): Promise<number> {
	const collapse = request.collapse!;
	const coords = buildBaseCoordinates(request);
	coords[request.xAxis] = x * request.downsample;
	coords[request.yAxis] = y * request.downsample;

	if (collapse.method === 'sum' || collapse.method === 'mean') {
		let total = 0;
		let count = 0;
		for (let index = collapse.start; index <= collapse.end; index += 1) {
			coords[collapse.axis] = index;
			const value = await readPixel(reader, hdu, header, request.dimensions, coords, bytesPerPixel);
			if (Number.isFinite(value)) {
				total += value;
				count += 1;
			}
		}
		if (!count) {
			return Number.NaN;
		}
		return collapse.method === 'sum' ? total : total / count;
	}

	const values: number[] = [];
	for (let index = collapse.start; index <= collapse.end; index += 1) {
		coords[collapse.axis] = index;
		const value = await readPixel(reader, hdu, header, request.dimensions, coords, bytesPerPixel);
		if (Number.isFinite(value)) {
			values.push(value);
		}
	}
	if (!values.length) {
		return Number.NaN;
	}
	values.sort((left, right) => left - right);
	return percentileSorted(values, 0.5);
}

async function readPixel(
	reader: BufferedFileReader,
	hdu: HduManifest,
	header: Record<string, any>,
	dimensions: number[],
	coords: number[],
	bytesPerPixel: number
): Promise<number> {
	const byteOffset = hdu.dataOffset + computeLinearPixelOffset(coords, dimensions) * bytesPerPixel;
	const bytes = await reader.read(byteOffset, bytesPerPixel);
	if (bytes.byteLength < bytesPerPixel) {
		throw new Error(`Unexpected end of file while reading HDU ${hdu.index} image data.`);
	}
	return decodeImagePixel(bytes, 0, hdu.bitpix!, header);
}

/** Distance in pixels between consecutive elements along `axis` in FITS storage order. */
function computeAxisStride(dimensions: number[], axis: number): number {
	let stride = 1;
	for (let index = 0; index < axis; index += 1) {
		stride *= Math.max(1, dimensions[index]);
	}
	return stride;
}

function buildBaseCoordinates(request: NormalizedImageSliceRequest): number[] {
	const coords = new Array<number>(request.dimensions.length).fill(0);
	for (const [axis, index] of request.slices) {
		coords[axis] = index;
	}
	return coords;
}

function computeLinearPixelOffset(coords: number[], dimensions: number[]): number {
	let offset = 0;
	let stride = 1;
	for (let axis = 0; axis < dimensions.length; axis += 1) {
		offset += coords[axis] * stride;
		stride *= dimensions[axis];
	}
	return offset;
}

function chooseDefaultDisplayAxes(header: Record<string, any>, dimensions: number[]): [number, number] {
	const activeAxes = getActiveAxisIndices(dimensions);
	const selectableAxes = activeAxes.length >= 2
		? activeAxes
		: dimensions.map((size, axis) => ({ size, axis })).filter(entry => entry.size > 0).map(entry => entry.axis);
	const celestial = findCelestialAxes(header, selectableAxes);
	if (celestial) {
		return celestial;
	}
	const spatialAxes = selectableAxes.filter(axis => !isSpectralAxisCtype(readAxisCtype(header, axis)));
	if (spatialAxes.length >= 2) {
		return [spatialAxes[0], spatialAxes[1]];
	}
	return [selectableAxes[0] ?? 0, selectableAxes[1] ?? 1];
}

function chooseDefaultSpectralAxis(header: Record<string, any>, dimensions: number[], xAxis: number, yAxis: number): number {
	const candidates = getActiveAxisIndices(dimensions).filter(axis => axis !== xAxis && axis !== yAxis);
	const spectralCandidate = candidates.find(axis => isSpectralAxisCtype(readAxisCtype(header, axis)));
	return spectralCandidate ?? candidates[0] ?? 0;
}

function buildSpectrumAxisMeta(hdu: HduManifest, axisIndex: number): SpectrumAxisMeta {
	const axis = hdu.axes.find(candidate => candidate.index === axisIndex);
	if (axis) {
		return {
			index: axis.index,
			size: axis.size,
			label: axis.label,
			ctype: axis.ctype,
			cunit: axis.cunit,
		};
	}
	return {
		index: axisIndex,
		size: hdu.dimensions[axisIndex] ?? 0,
		label: `NAXIS${axisIndex + 1}`,
	};
}

function buildAxisWorldValues(header: Record<string, any>, axis: number, size: number): Float64Array {
	const values = new Float64Array(size);
	const fitsAxis = axis + 1;
	const crpix = asNumber(header[`CRPIX${fitsAxis}`]) ?? 1;
	const crval = asNumber(header[`CRVAL${fitsAxis}`]) ?? 0;
	const cdelt = asNumber(header[`CDELT${fitsAxis}`]) ?? 1;
	for (let index = 0; index < size; index += 1) {
		values[index] = crval + ((index + 1) - crpix) * cdelt;
	}
	return values;
}

function getActiveAxisIndices(dimensions: number[]): number[] {
	return dimensions
		.map((size, axis) => ({ size, axis }))
		.filter(entry => entry.size > 1)
		.map(entry => entry.axis);
}

function findCelestialAxes(header: Record<string, any>, axes: number[]): [number, number] | null {
	let raAxis: number | undefined;
	let decAxis: number | undefined;
	for (const axis of axes) {
		const ctype = readAxisCtype(header, axis);
		if (typeof raAxis === 'undefined' && ctype.startsWith('RA')) {
			raAxis = axis;
		}
		if (typeof decAxis === 'undefined' && ctype.startsWith('DEC')) {
			decAxis = axis;
		}
	}
	return typeof raAxis === 'number' && typeof decAxis === 'number' && raAxis !== decAxis
		? [raAxis, decAxis]
		: null;
}

function isSpectralAxisCtype(ctype: string): boolean {
	return (
		ctype.startsWith('FREQ') ||
		ctype.startsWith('VELO') ||
		ctype.startsWith('VRAD') ||
		ctype.startsWith('VOPT') ||
		ctype.startsWith('WAVE') ||
		ctype.startsWith('AWAV') ||
		ctype.startsWith('ENER') ||
		ctype.startsWith('CHANNEL')
	);
}

function normalizeAxisIndex(value: unknown, fallback: number, dimensionCount: number, label: string): number {
	if (typeof value === 'undefined') {
		return fallback;
	}
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= dimensionCount) {
		throw new Error(`${label} axis is out of range.`);
	}
	return value;
}

function normalizeSliceIndex(slices: Record<number, number> | undefined, axis: number, size: number): number {
	const value = slices?.[axis];
	if (typeof value === 'undefined') {
		return 0;
	}
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= size) {
		throw new Error(`Slice index for axis ${axis} is out of range.`);
	}
	return value;
}

function normalizeCoordinateIndex(value: unknown, size: number, label: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= size) {
		throw new Error(`Spectrum ${label} coordinate is out of range.`);
	}
	return value;
}

function clampInteger(value: unknown, minimum: number, maximum: number): number {
	const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : minimum;
	return Math.min(maximum, Math.max(minimum, numeric));
}

function normalizeCollapseRequest(
	collapse: ImageCollapseSummary | null | undefined,
	dimensions: number[],
	xAxis: number,
	yAxis: number
): ImageCollapseSummary | null {
	if (!collapse) {
		return null;
	}

	const { axis, start, end, method } = collapse;
	if (method !== 'sum' && method !== 'mean' && method !== 'median') {
		throw new Error(`Unsupported collapse method: ${String(method)}.`);
	}
	if (typeof axis !== 'number' || !Number.isInteger(axis) || axis < 0 || axis >= dimensions.length) {
		throw new Error('Collapse axis is out of range.');
	}
	if (axis === xAxis || axis === yAxis) {
		throw new Error('Collapse axis cannot be one of the display axes.');
	}
	const size = dimensions[axis];
	if (
		typeof start !== 'number' ||
		typeof end !== 'number' ||
		!Number.isInteger(start) ||
		!Number.isInteger(end) ||
		start < 0 ||
		end < 0 ||
		start >= size ||
		end >= size
	) {
		throw new Error(`Collapse range for axis ${axis} is out of range.`);
	}
	if (start > end) {
		throw new Error('Collapse range start must be less than or equal to end.');
	}

	return { axis, start, end, method };
}

async function readHeaderBlock(
	fileHandle: FileHandle,
	fileSize: number,
	startOffset: number
): Promise<HeaderBlock | undefined> {
	if (startOffset >= fileSize) {
		return undefined;
	}

	let offset = startOffset;
	const rawCards: string[] = [];
	const header: Record<string, any> = {};
	let continuedKeyword: string | undefined;

	while (true) {
		const buffer = Buffer.alloc(BLOCK_SIZE);
		const { bytesRead } = await fileHandle.read(buffer, 0, BLOCK_SIZE, offset);
		if (bytesRead === 0) {
			break;
		}
		offset += bytesRead;

		for (let i = 0; i < bytesRead; i += CARD_SIZE) {
			const card = buffer.toString('ascii', i, i + CARD_SIZE);
			const trimmedCard = card.replace(/\s+$/, '');
			rawCards.push(trimmedCard);

			const keyword = card.substring(0, 8).trim();
			if (!keyword) {
				continue;
			}

			if (keyword === 'END') {
				return {
					header,
					rawCards,
					byteLength: offset - startOffset,
				};
			}

			if (keyword === 'COMMENT' || keyword === 'HISTORY') {
				const value = card.substring(8).trim();
				if (!header[keyword]) {
					header[keyword] = [];
				}
				if (Array.isArray(header[keyword])) {
					header[keyword].push(value);
				}
				continuedKeyword = undefined;
				continue;
			}

			// OGIP long-string convention: a string value ending in '&' is continued on the
			// following CONTINUE card. Stitch the pieces back together.
			if (keyword === 'CONTINUE') {
				const previous = typeof continuedKeyword === 'string' ? header[continuedKeyword] : undefined;
				if (typeof previous === 'string') {
					const continuation = parseFitsValue(readCardValue(card.substring(8)));
					if (typeof continuation === 'string') {
						const merged = previous.slice(0, -1) + continuation;
						header[continuedKeyword as string] = merged;
						if (merged.endsWith('&')) {
							continue;
						}
					}
				}
				continuedKeyword = undefined;
				continue;
			}

			const eqIndex = card.indexOf('=');
			// The value indicator must occupy columns 9-10; a later '=' belongs to a comment.
			if (eqIndex === -1 || eqIndex > 9) {
				continuedKeyword = undefined;
				continue;
			}
			// The value/comment separator is the first '/' that is *outside* a quoted string.
			// Splitting on a bare indexOf('/') corrupts values such as BUNIT = 'Jy/beam' and
			// CUNIT3 = 'm/s', which are ubiquitous in radio and spectral data.
			const parsedValue = parseFitsValue(readCardValue(card.substring(eqIndex + 1)));
			header[keyword] = parsedValue;
			continuedKeyword = typeof parsedValue === 'string' && parsedValue.endsWith('&')
				? keyword
				: undefined;
		}

		if (bytesRead < BLOCK_SIZE) {
			break;
		}
	}

	return undefined;
}

/**
 * Serves small reads out of a sliding window instead of issuing one syscall per pixel.
 *
 * Slice and collapse extraction walk the cube along an axis that is not contiguous in FITS
 * storage, so the naive path performed width*height reads. Buffering a window turns the common
 * cases (transposed display axes, position-velocity cuts) back into a handful of bulk reads.
 */
export class BufferedFileReader {
	private buffer: Buffer | null = null;
	private bufferStart = 0;
	private bufferEnd = 0;

	constructor(
		private readonly fileHandle: FileHandle,
		private readonly windowSize = 1 << 21
	) { }

	public async read(start: number, length: number): Promise<Buffer> {
		if (length > this.windowSize) {
			return readBytes(this.fileHandle, start, length);
		}
		if (!this.buffer || start < this.bufferStart || start + length > this.bufferEnd) {
			const chunk = await readBytes(this.fileHandle, start, this.windowSize);
			this.buffer = chunk;
			this.bufferStart = start;
			this.bufferEnd = start + chunk.byteLength;
		}
		const offset = start - this.bufferStart;
		return this.buffer.subarray(offset, Math.min(offset + length, this.buffer.byteLength));
	}
}

async function readBytes(fileHandle: FileHandle, start: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	let bytesRemaining = length;
	let offset = start;
	let position = 0;

	while (bytesRemaining > 0) {
		const { bytesRead } = await fileHandle.read(buffer, position, bytesRemaining, offset);
		if (bytesRead === 0) {
			break;
		}
		bytesRemaining -= bytesRead;
		offset += bytesRead;
		position += bytesRead;
	}

	return bytesRemaining === 0 ? buffer : buffer.slice(0, position);
}

/**
 * Extract the value field of a card, stopping at the comment separator. Quoted strings are
 * returned with their delimiters intact so `parseFitsValue` can tell them from bare tokens;
 * a `/` inside quotes is part of the value, not the start of a comment.
 */
function readCardValue(valuePortion: string): string {
	let start = 0;
	while (start < valuePortion.length && valuePortion[start] === ' ') {
		start += 1;
	}

	if (valuePortion[start] !== '\'') {
		const slashIndex = valuePortion.indexOf('/', start);
		return (slashIndex >= 0 ? valuePortion.slice(start, slashIndex) : valuePortion.slice(start)).trim();
	}

	let cursor = start + 1;
	while (cursor < valuePortion.length) {
		if (valuePortion[cursor] !== '\'') {
			cursor += 1;
			continue;
		}
		if (valuePortion[cursor + 1] === '\'') {
			// An escaped apostrophe inside the string.
			cursor += 2;
			continue;
		}
		return valuePortion.slice(start, cursor + 1);
	}
	// Unterminated string: treat the remainder as the value rather than dropping the card.
	return `${valuePortion.slice(start)}'`;
}

function parseFitsValue(rawValue: string): any {
	if (rawValue.startsWith('\'') && rawValue.endsWith('\'') && rawValue.length >= 2) {
		// Trailing blanks in a FITS string value are not significant.
		return rawValue.slice(1, -1).replace(/''/g, '\'').replace(/ +$/, '');
	}

	if (rawValue === 'T' || rawValue === 'F') {
		return rawValue === 'T';
	}

	if (/^[+-]?\d+$/.test(rawValue)) {
		return Number.parseInt(rawValue, 10);
	}

	if (/^[+-]?\d*\.\d+([Ee][+-]?\d+)?$/.test(rawValue) || /^[+-]?\d+([Ee][+-]?\d+)$/.test(rawValue)) {
		return Number.parseFloat(rawValue);
	}

	return rawValue.trim();
}

function determineHduType(header: Record<string, any>, index: number): HduType {
	if (index === 0) {
		return 'PRIMARY';
	}

	const extension = typeof header.XTENSION === 'string'
		? header.XTENSION.replace(/'/g, '').trim().toUpperCase()
		: undefined;

	switch (extension) {
		case 'IMAGE':
			return 'IMAGE';
		case 'BINTABLE':
			return 'BINTABLE';
		case 'TABLE':
			return 'TABLE';
		default:
			return 'UNKNOWN';
	}
}

function determineHduKind(header: Record<string, any>, type: HduType, index: number): HduKind {
	const dimensions = readDimensions(header);
	if (index === 0 && dimensions.length > 0) {
		return 'image';
	}
	if (type === 'IMAGE') {
		return 'image';
	}
	if (type === 'BINTABLE' || type === 'TABLE') {
		return 'table';
	}
	return 'other';
}

function readExtName(header: Record<string, any>): string | undefined {
	return typeof header.EXTNAME === 'string'
		? header.EXTNAME.replace(/'/g, '').trim()
		: undefined;
}

/**
 * Tile-compressed images (RICE_1, GZIP_1, PLIO_1, ...) are stored as a BINTABLE whose rows hold
 * compressed tiles, with the real image geometry in the Z* keywords. The tiles are not decoded
 * yet, but reporting the true shape stops the HDU from looking like an unrelated 1-row table.
 */
function readCompressedImageInfo(header: Record<string, any>): CompressedImageInfo | undefined {
	if (header.ZIMAGE !== true) {
		return undefined;
	}
	const axisCount = typeof header.ZNAXIS === 'number' ? header.ZNAXIS : 0;
	const dimensions: number[] = [];
	for (let axis = 1; axis <= axisCount; axis += 1) {
		dimensions.push(typeof header[`ZNAXIS${axis}`] === 'number' ? header[`ZNAXIS${axis}`] : 0);
	}
	const algorithm = cleanHeaderString(header.ZCMPTYPE);
	return {
		dimensions,
		bitpix: typeof header.ZBITPIX === 'number' ? header.ZBITPIX : undefined,
		algorithm,
		supported: dimensions.length >= 2
			&& dimensions.every(size => size > 0)
			&& isSupportedCompression(algorithm ?? 'RICE_1'),
	};
}

const BAYER_PATTERNS = new Set(['RGGB', 'BGGR', 'GRBG', 'GBRG']);

/**
 * Recognise a colour-filter-array frame. BAYERPAT is what astronomy cameras and their capture
 * software write; COLORTYP appears in some older files with the same values.
 */
function readBayerInfo(header: Record<string, any>): BayerInfo | null {
	const declared = cleanHeaderString(header.BAYERPAT)
		?? cleanHeaderString(header.BAYERPATT)
		?? cleanHeaderString(header.COLORTYP);
	const pattern = declared?.toUpperCase();
	if (!pattern || !BAYER_PATTERNS.has(pattern)) {
		return null;
	}
	return {
		pattern: pattern as BayerPattern,
		xOffset: normalizeBayerOffset(header.XBAYROFF),
		yOffset: normalizeBayerOffset(header.YBAYROFF),
	};
}

function normalizeBayerOffset(value: unknown): number {
	const offset = asNumber(value);
	return typeof offset === 'number' ? ((Math.trunc(offset) % 2) + 2) % 2 : 0;
}

function readDimensions(header: Record<string, any>): number[] {
	const nAxis = typeof header.NAXIS === 'number' ? header.NAXIS : 0;
	const dims: number[] = [];
	for (let i = 1; i <= nAxis; i++) {
		const value = typeof header[`NAXIS${i}`] === 'number' ? header[`NAXIS${i}`] : 0;
		dims.push(value);
	}
	return dims;
}

function readAxes(header: Record<string, any>, dimensions: number[]): FitsAxis[] {
	return dimensions.map((size, index) => {
		const fitsIndex = index + 1;
		const ctype = cleanHeaderString(header[`CTYPE${fitsIndex}`]);
		const cunit = cleanHeaderString(header[`CUNIT${fitsIndex}`]);
		const labelParts = [`NAXIS${fitsIndex}`];
		if (ctype) {
			labelParts.push(ctype);
		}
		if (cunit) {
			labelParts.push(`[${cunit}]`);
		}
		return {
			index,
			fitsIndex,
			size,
			ctype,
			cunit,
			label: labelParts.join(' '),
		};
	});
}

function calculateDataBytes(header: Record<string, any>, type: HduType, dimensions: number[], bitpix?: number): number {
	if (type === 'BINTABLE' || type === 'TABLE') {
		const rowLength = typeof header.NAXIS1 === 'number' ? header.NAXIS1 : 0;
		const rows = typeof header.NAXIS2 === 'number' ? header.NAXIS2 : 0;
		const gcount = typeof header.GCOUNT === 'number' ? header.GCOUNT : 1;
		const pcount = typeof header.PCOUNT === 'number' ? header.PCOUNT : 0;
		return rowLength * rows * Math.max(1, gcount) + Math.max(0, pcount);
	}

	if (!bitpix || dimensions.length === 0) {
		return 0;
	}

	// The standard is explicit: if any NAXISn is zero the HDU has no data. Clamping to 1 invents
	// a phantom data unit and desynchronises every following HDU offset.
	if (dimensions.some(dimension => dimension <= 0)) {
		return 0;
	}
	const bytesPerPixel = Math.abs(bitpix) / 8;
	const totalPixels = dimensions.reduce((acc, dim) => acc * dim, 1);
	return totalPixels * bytesPerPixel;
}

function padToBlock(size: number): number {
	if (size === 0) {
		return 0;
	}
	const remainder = size % BLOCK_SIZE;
	return remainder === 0 ? size : size + (BLOCK_SIZE - remainder);
}

interface PixelScaling {
	bscale: number;
	bzero: number;
	blank: number | undefined;
	applyScaling: boolean;
}

function readPixelScaling(header: Record<string, any>, bitpix: number): PixelScaling {
	const bscale = typeof header.BSCALE === 'number' ? header.BSCALE : 1;
	const bzero = typeof header.BZERO === 'number' ? header.BZERO : 0;
	// BLANK only has meaning for integer images; for floating point data the standard uses NaN.
	const blank = bitpix > 0 && typeof header.BLANK === 'number' ? header.BLANK : undefined;
	return {
		bscale,
		bzero,
		blank,
		applyScaling: bscale !== 1 || bzero !== 0,
	};
}

function readRawPixel(view: DataView, offset: number, bitpix: number): number {
	switch (bitpix) {
		case 8:
			return view.getUint8(offset);
		case 16:
			return view.getInt16(offset, false);
		case 32:
			return view.getInt32(offset, false);
		case 64:
			return Number(view.getBigInt64(offset, false));
		case -32:
			return view.getFloat32(offset, false);
		case -64:
			return view.getFloat64(offset, false);
		default:
			throw new Error(`Unsupported BITPIX ${bitpix} for image preview.`);
	}
}

function applyPixelScaling(value: number, scaling: PixelScaling): number {
	if (typeof scaling.blank === 'number' && value === scaling.blank) {
		return Number.NaN;
	}
	return scaling.applyScaling ? value * scaling.bscale + scaling.bzero : value;
}

function decodeImagePixels(
	bytes: Buffer,
	bitpix: number,
	header: Record<string, any>,
	pixelCount: number
): Float32Array {
	const pixels = new Float32Array(pixelCount);
	// Hoist the DataView and the BSCALE/BZERO/BLANK lookups out of the loop; rebuilding them per
	// pixel dominated the cost of every image, slice and collapse read.
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const scaling = readPixelScaling(header, bitpix);
	const bytesPerPixel = Math.abs(bitpix) / 8;

	for (let index = 0; index < pixelCount; index += 1) {
		pixels[index] = applyPixelScaling(readRawPixel(view, index * bytesPerPixel, bitpix), scaling);
	}

	return pixels;
}

function decodeImagePixel(
	bytes: Buffer,
	offset: number,
	bitpix: number,
	header: Record<string, any>
): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return applyPixelScaling(readRawPixel(view, offset, bitpix), readPixelScaling(header, bitpix));
}

function buildTableColumns(header: Record<string, any>, isAsciiTable: boolean): TableColumn[] {
	const fieldCount = typeof header.TFIELDS === 'number' ? header.TFIELDS : 0;
	const columns: TableColumn[] = [];
	for (let index = 1; index <= fieldCount; index += 1) {
		const nameRaw = header[`TTYPE${index}`];
		const unitRaw = header[`TUNIT${index}`];
		const formatRaw = header[`TFORM${index}`];
		const dimRaw = header[`TDIM${index}`];
		const format = typeof formatRaw === 'string' ? formatRaw.replace(/'/g, '').trim() : '';
		const layout = resolveColumnLayout(format, isAsciiTable);
		// ASCII tables position fields by TBCOL (1-based) rather than by packing TFORM widths
		// end to end; the two disagree whenever the table has padding between fields.
		const tbcol = asNumber(header[`TBCOL${index}`]);
		const scale = asNumber(header[`TSCAL${index}`]);
		const zero = asNumber(header[`TZERO${index}`]);
		columns.push({
			index,
			name: typeof nameRaw === 'string' ? nameRaw.replace(/'/g, '').trim() : `COL${index}`,
			unit: typeof unitRaw === 'string' ? unitRaw.replace(/'/g, '').trim() : '',
			format,
			dim: typeof dimRaw === 'string' ? dimRaw.replace(/'/g, '').trim() : '',
			dtype: inferColumnDtype(layout.typeCode, layout.repeat),
			byteWidth: layout.byteWidth,
			repeat: layout.repeat,
			typeCode: layout.typeCode,
			byteOffset: isAsciiTable && typeof tbcol === 'number' && tbcol >= 1 ? tbcol - 1 : undefined,
			scale,
			zero,
		});
	}
	return columns;
}

function resolveColumnLayout(format: string, isAsciiTable: boolean): { byteWidth: number; repeat: number; typeCode: string } {
	const cleaned = (format || 'A').toUpperCase();
	if (isAsciiTable) {
		const digits = cleaned.match(/\d+/);
		const width = digits ? Number.parseInt(digits[0], 10) : 1;
		const typeMatch = cleaned.match(/[A-Z]/);
		const typeCode = typeMatch ? typeMatch[0] : 'A';
		return {
			byteWidth: Math.max(1, width),
			repeat: 1,
			typeCode,
		};
	}

	// Variable-length array columns store an 8-byte (P) or 16-byte (Q) heap descriptor in the
	// row, regardless of the element type and repeat count that follow.
	const descriptorMatch = cleaned.match(/^(\d+)?([PQ])/);
	if (descriptorMatch) {
		const typeCode = descriptorMatch[2];
		return {
			byteWidth: typeCode === 'Q' ? 16 : 8,
			repeat: 1,
			typeCode,
		};
	}

	const match = cleaned.match(/^(\d+)?([A-Z])/);
	const repeat = match?.[1] ? Number.parseInt(match[1], 10) : 1;
	const typeCode = match?.[2] ?? 'A';
	if (typeCode === 'X') {
		// A bit-array column packs `repeat` bits into ceil(repeat/8) bytes.
		return {
			byteWidth: Math.max(1, Math.ceil(repeat / 8)),
			repeat,
			typeCode,
		};
	}
	return {
		byteWidth: Math.max(1, repeat * elementByteSize(typeCode)),
		repeat,
		typeCode,
	};
}

function inferColumnDtype(typeCode: string, repeat: number): string {
	const baseType = (() => {
		switch (typeCode) {
			case 'L': return 'logical';
			case 'A': return 'string';
			case 'B': return 'uint8';
			case 'I': return 'int16';
			case 'J': return 'int32';
			case 'K': return 'int64';
			case 'E': return 'float32';
			case 'D': return 'float64';
			default: return 'unknown';
		}
	})();
	return repeat > 1 && typeCode !== 'A' ? `${baseType}[${repeat}]` : baseType;
}

function elementByteSize(typeCode: string): number {
	switch (typeCode) {
		case 'L':
		case 'A':
		case 'B':
			return 1;
		case 'I':
			return 2;
		case 'J':
		case 'E':
			return 4;
		case 'K':
		case 'D':
		case 'C': // complex float32 pair
			return 8;
		case 'M': // complex float64 pair
			return 16;
		case 'P': // variable-length array descriptor (32-bit)
			return 8;
		case 'Q': // variable-length array descriptor (64-bit)
			return 16;
		default:
			return 1;
	}
}

function parseTableRow(rowBuffer: Uint8Array, columns: TableColumn[], isAsciiTable: boolean): string[] {
	const buffer = Buffer.from(rowBuffer.buffer, rowBuffer.byteOffset, rowBuffer.byteLength);
	const values: string[] = [];
	let offset = 0;
	for (const column of columns) {
		const start = typeof column.byteOffset === 'number' ? column.byteOffset : offset;
		const slice = buffer.subarray(start, start + column.byteWidth);
		offset = start + column.byteWidth;
		if (isAsciiTable || column.typeCode === 'A') {
			// Character columns are blank- *or* NUL-padded depending on the writer.
			values.push(slice.toString('ascii').replace(/\0+$/, '').trim());
			continue;
		}
		values.push(parseBinaryValue(slice, column.typeCode, column.repeat, column.scale, column.zero));
	}
	return values;
}

function parseBinaryValue(
	slice: Buffer,
	typeCode: string,
	repeat: number,
	scale?: number,
	zero?: number
): string {
	// TSCALn/TZEROn map stored values to physical ones (physical = TSCAL * stored + TZERO).
	// TZERO is also how FITS expresses unsigned integers: TFORM 'I' with TZERO 32768 is uint16,
	// so without this an unsigned column reads back as negative numbers.
	const hasScaling = (typeof scale === 'number' && scale !== 1) || (typeof zero === 'number' && zero !== 0);
	const applyScale = (value: number): number => (
		hasScaling ? value * (typeof scale === 'number' ? scale : 1) + (typeof zero === 'number' ? zero : 0) : value
	);

	// Variable-length arrays keep their payload on the heap after the main table. Show the
	// descriptor contents so the column is at least informative instead of misaligned junk.
	if (typeCode === 'P' || typeCode === 'Q') {
		if (slice.byteLength < (typeCode === 'Q' ? 16 : 8)) {
			return '[]';
		}
		const count = typeCode === 'Q' ? Number(slice.readBigInt64BE(0)) : slice.readInt32BE(0);
		return count > 0 ? `[${count} values]` : '[]';
	}

	if (typeCode === 'X') {
		let bits = '';
		for (let bit = 0; bit < repeat; bit += 1) {
			const byte = slice[bit >> 3] ?? 0;
			bits += (byte >> (7 - (bit % 8))) & 1;
		}
		return bits;
	}

	const results: string[] = [];
	for (let index = 0; index < repeat; index += 1) {
		const offset = index * elementByteSize(typeCode);
		if (offset + elementByteSize(typeCode) > slice.byteLength) {
			break;
		}
		switch (typeCode) {
			case 'C':
				results.push(`${formatFloat(slice.readFloatBE(offset))}${formatSignedFloat(slice.readFloatBE(offset + 4))}j`);
				break;
			case 'M':
				results.push(`${formatFloat(slice.readDoubleBE(offset))}${formatSignedFloat(slice.readDoubleBE(offset + 8))}j`);
				break;
			case 'L':
				results.push(slice[offset] === 84 ? 'T' : 'F');
				break;
			case 'B':
				results.push(formatTableNumber(applyScale(slice.readUInt8(offset)), hasScaling));
				break;
			case 'I':
				results.push(formatTableNumber(applyScale(slice.readInt16BE(offset)), hasScaling));
				break;
			case 'J':
				results.push(formatTableNumber(applyScale(slice.readInt32BE(offset)), hasScaling));
				break;
			case 'K':
				results.push(formatTableNumber(applyScale(Number(slice.readBigInt64BE(offset))), hasScaling));
				break;
			case 'E':
				results.push(formatFloat(applyScale(slice.readFloatBE(offset))));
				break;
			case 'D':
				results.push(formatFloat(applyScale(slice.readDoubleBE(offset))));
				break;
			default:
				results.push('[unsupported]');
		}
	}
	if (!results.length) {
		return '';
	}
	return repeat === 1 ? results[0] : `[${results.join(', ')}]`;
}

/** Integer columns stay integral unless TSCAL/TZERO turn them into real values. */
function formatTableNumber(value: number, scaled: boolean): string {
	if (!scaled || Number.isInteger(value)) {
		return String(value);
	}
	return formatFloat(value);
}

function formatSignedFloat(value: number): string {
	const formatted = formatFloat(value);
	return formatted.startsWith('-') ? formatted : `+${formatted}`;
}

function formatFloat(value: number): string {
	if (!Number.isFinite(value)) {
		return String(value);
	}
	// Exactly zero is not small, it is zero; the magnitude test would otherwise print "0.0000e+0".
	if (value === 0) {
		return '0';
	}
	return Math.abs(value) >= 1000 || Math.abs(value) < 0.001
		? value.toExponential(4)
		: value.toFixed(6).replace(/\.?0+$/, '');
}

function computeScaleModes(pixels: Float32Array, width = 0): Record<string, [number, number]> {
	// Percentile and zscale limits are estimated from a bounded sample, but Min/Max has to be
	// exact: a strided sample routinely misses the brightest source in the frame by orders of
	// magnitude, which made the Min/Max preset silently wrong.
	const extremes = computeFiniteExtremes(pixels);
	const sample = collectFiniteSample(pixels, 16384, width);
	if (!sample.length) {
		return {
			zscale: [0, 1],
			pct90: [0, 1],
			pct95: [0, 1],
			pct99: [0, 1],
			pct995: [0, 1],
			pct999: [0, 1],
			pct9995: [0, 1],
			pct9999: [0, 1],
			minmax: [0, 1],
		};
	}

	sample.sort((left, right) => left - right);
	const minimum = extremes ? extremes[0] : sample[0];
	const maximum = extremes ? extremes[1] : sample[sample.length - 1];

	return {
		zscale: normalizeLimits(computeZScale(sample)),
		pct90: normalizeLimits([percentileSorted(sample, 0.10), percentileSorted(sample, 0.90)]),
		pct95: normalizeLimits([percentileSorted(sample, 0.05), percentileSorted(sample, 0.95)]),
		pct99: normalizeLimits([percentileSorted(sample, 0.01), percentileSorted(sample, 0.99)]),
		pct995: normalizeLimits([percentileSorted(sample, 0.005), percentileSorted(sample, 0.995)]),
		pct999: normalizeLimits([percentileSorted(sample, 0.001), percentileSorted(sample, 0.999)]),
		pct9995: normalizeLimits([percentileSorted(sample, 0.0005), percentileSorted(sample, 0.9995)]),
		pct9999: normalizeLimits([percentileSorted(sample, 0.0001), percentileSorted(sample, 0.9999)]),
		minmax: normalizeLimits([minimum, maximum]),
	};
}

function computeFiniteExtremes(pixels: Float32Array): [number, number] | null {
	let minimum = Number.POSITIVE_INFINITY;
	let maximum = Number.NEGATIVE_INFINITY;
	for (let index = 0; index < pixels.length; index += 1) {
		const value = pixels[index];
		if (!Number.isFinite(value)) {
			continue;
		}
		if (value < minimum) {
			minimum = value;
		}
		if (value > maximum) {
			maximum = value;
		}
	}
	return minimum <= maximum ? [minimum, maximum] : null;
}

/**
 * Sample finite pixels on a 2-D grid, striding equally in x and y.
 *
 * The previous version walked the flattened array with a single stride. When that stride shared
 * a factor with the image width -- which it does whenever the width is a round number, so most of
 * the time -- the walk marched down the same few columns and never saw the rest of the frame.
 * On a 2048-wide image with the old settings it visited 8 of 2048 columns, biasing every derived
 * limit on anything with column structure: amplifier glow, slit spectra, bad columns.
 */
function collectFiniteSample(pixels: Float32Array, maxSamples = 16384, width = 0): number[] {
	const total = pixels.length;
	const sample: number[] = [];

	if (width <= 1) {
		const step = Math.max(1, Math.floor(total / maxSamples));
		for (let index = 0; index < total; index += step) {
			if (Number.isFinite(pixels[index])) {
				sample.push(pixels[index]);
			}
		}
		return sample;
	}

	const height = Math.floor(total / width);
	const stride = Math.max(1, Math.floor(Math.sqrt(total / maxSamples)));
	for (let y = 0; y < height; y += stride) {
		const rowStart = y * width;
		for (let x = 0; x < width; x += stride) {
			const value = pixels[rowStart + x];
			if (Number.isFinite(value)) {
				sample.push(value);
			}
		}
	}
	return sample;
}

function percentileSorted(sortedValues: number[], fraction: number): number {
	if (!sortedValues.length) {
		return 0;
	}
	const clamped = Math.min(1, Math.max(0, fraction));
	const position = clamped * (sortedValues.length - 1);
	const lowerIndex = Math.floor(position);
	const upperIndex = Math.min(sortedValues.length - 1, Math.ceil(position));
	if (lowerIndex === upperIndex) {
		return sortedValues[lowerIndex];
	}
	const mix = position - lowerIndex;
	return sortedValues[lowerIndex] + (sortedValues[upperIndex] - sortedValues[lowerIndex]) * mix;
}

/**
 * IRAF zscale.
 *
 * Fits a straight line to the sorted sample by least squares with iterative rejection of points
 * more than 3 sigma from the fit, then reads the display limits off that line's slope about the
 * median. The rejection is the point of the algorithm: it discards the bright tail so the
 * contrast is set by the sky, which is why zscale shows faint structure that percentile cuts
 * flatten.
 *
 * The previous approximation returned median +/- 2.22 * (P95 - P05), which is a different
 * quantity altogether and ran 1.2x to 2.6x wider than IRAF on the files in exampleFiles/.
 *
 * Follows the reference implementation in IRAF's `zsc_zlimits` / `zsc_fit_line`.
 */
function computeZScale(
	sortedValues: number[],
	contrast = 0.25,
	maxIterations = 5,
	rejectionThreshold = 2.5
): [number, number] {
	const count = sortedValues.length;
	if (count < 8) {
		return [sortedValues[0], sortedValues[count - 1]];
	}

	const minimum = sortedValues[0];
	const maximum = sortedValues[count - 1];
	const midpointIndex = Math.floor(count / 2);
	const median = count % 2 === 1
		? sortedValues[midpointIndex]
		: (sortedValues[midpointIndex - 1] + sortedValues[midpointIndex]) / 2;

	// Fit value against index over the sorted sample; x is centred so the fit is well conditioned.
	const centre = (count - 1) / 2;
	const included = new Uint8Array(count).fill(1);
	let includedCount = count;
	let slope = 0;
	let intercept = median;
	// Reject at most half the sample, as IRAF does.
	const minimumIncluded = Math.max(8, Math.floor(count * 0.5));

	for (let iteration = 0; iteration < maxIterations; iteration += 1) {
		let sumX = 0;
		let sumY = 0;
		let sumXX = 0;
		let sumXY = 0;
		for (let index = 0; index < count; index += 1) {
			if (!included[index]) {
				continue;
			}
			const x = index - centre;
			sumX += x;
			sumY += sortedValues[index];
			sumXX += x * x;
			sumXY += x * sortedValues[index];
		}
		const determinant = includedCount * sumXX - sumX * sumX;
		if (!includedCount || !Number.isFinite(determinant) || determinant === 0) {
			break;
		}
		slope = (includedCount * sumXY - sumX * sumY) / determinant;
		intercept = (sumY * sumXX - sumX * sumXY) / determinant;

		let sumSquaredResidual = 0;
		for (let index = 0; index < count; index += 1) {
			if (!included[index]) {
				continue;
			}
			const residual = sortedValues[index] - (intercept + slope * (index - centre));
			sumSquaredResidual += residual * residual;
		}
		const sigma = Math.sqrt(sumSquaredResidual / Math.max(1, includedCount));
		if (!(sigma > 0)) {
			break;
		}

		// Reject outliers, then grow the rejected region by one: a point adjacent to a rejected
		// one is usually part of the same bright tail. The reference grows by 1% of the sample,
		// but on a sorted sample that large this over-rejects and can end up 3x narrower than
		// IRAF, which saturates the display. Erring wide only flattens contrast slightly.
		const grow = 1;
		const doomed: number[] = [];
		for (let index = 0; index < count; index += 1) {
			if (!included[index]) {
				continue;
			}
			const residual = sortedValues[index] - (intercept + slope * (index - centre));
			if (Math.abs(residual) > rejectionThreshold * sigma) {
				doomed.push(index);
			}
		}
		let rejected = 0;
		for (const index of doomed) {
			const from = Math.max(0, index - grow);
			const to = Math.min(count - 1, index + grow);
			for (let neighbour = from; neighbour <= to; neighbour += 1) {
				if (included[neighbour]) {
					included[neighbour] = 0;
					rejected += 1;
				}
			}
		}
		if (!rejected || includedCount - rejected < minimumIncluded) {
			break;
		}
		includedCount -= rejected;
	}

	if (!Number.isFinite(slope) || slope <= 0) {
		return [minimum, maximum];
	}

	// Stretch the fitted slope by 1/contrast and read the limits off it about the median.
	const scaledSlope = slope / contrast;
	const centrePixel = Math.floor((count - 1) / 2);
	const lower = median - scaledSlope * (centrePixel - 1);
	const upper = median + scaledSlope * (count - centrePixel);
	return [Math.max(minimum, lower), Math.min(maximum, upper)];
}

function normalizeLimits(limits: [number, number]): [number, number] {
	const [rawLow, rawHigh] = limits;
	if (!Number.isFinite(rawLow) || !Number.isFinite(rawHigh)) {
		return [0, 1];
	}
	if (rawHigh > rawLow) {
		return [rawLow, rawHigh];
	}
	const span = Math.abs(rawLow) || 1;
	return [rawLow - span * 0.5, rawHigh + span * 0.5];
}

/**
 * Re-express the WCS on a decimated grid. Output pixel i (1-based) samples source pixel
 * (i - 1) * N + 1, so the reference pixel moves and the scale grows by N.
 */
export function scaleWcsForDownsample(wcs: LinearCelestialWcs | null, downsample: number): LinearCelestialWcs | null {
	if (!wcs || downsample <= 1) {
		return wcs;
	}
	return {
		...wcs,
		// SIP is defined in full-resolution pixel offsets; rescaling it is not a matter of
		// scaling the coefficients, so drop it rather than apply it to the wrong grid.
		sip: null,
		crpix: [(wcs.crpix[0] - 1) / downsample + 1, (wcs.crpix[1] - 1) / downsample + 1],
		cd: [
			[wcs.cd[0][0] * downsample, wcs.cd[0][1] * downsample],
			[wcs.cd[1][0] * downsample, wcs.cd[1][1] * downsample],
		],
	};
}

function extractCelestialWcs(header: Record<string, any>): LinearCelestialWcs | null {
	return extractCelestialWcsForAxes(header, 0, 1);
}

function extractCelestialWcsForAxes(header: Record<string, any>, xAxis: number, yAxis: number): LinearCelestialWcs | null {
	const ctypeX = readAxisCtype(header, xAxis);
	const ctypeY = readAxisCtype(header, yAxis);
	const xIsRa = ctypeX.startsWith('RA');
	const yIsRa = ctypeY.startsWith('RA');
	const xIsDec = ctypeX.startsWith('DEC');
	const yIsDec = ctypeY.startsWith('DEC');
	const raAxis = xIsRa ? xAxis : (yIsRa ? yAxis : undefined);
	const decAxis = xIsDec ? xAxis : (yIsDec ? yAxis : undefined);
	if (
		typeof raAxis !== 'number' ||
		typeof decAxis !== 'number' ||
		raAxis === decAxis ||
		typeof header[`CRVAL${raAxis + 1}`] !== 'number' ||
		typeof header[`CRVAL${decAxis + 1}`] !== 'number' ||
		typeof header[`CRPIX${xAxis + 1}`] !== 'number' ||
		typeof header[`CRPIX${yAxis + 1}`] !== 'number'
	) {
		return null;
	}

	const cd = computeCdMatrixForAxes(header, raAxis, decAxis, xAxis, yAxis);
	if (!cd) {
		return null;
	}

	const unitScale1 = angularUnitToDegrees(header[`CUNIT${raAxis + 1}`]);
	const unitScale2 = angularUnitToDegrees(header[`CUNIT${decAxis + 1}`]);
	const matrix: [[number, number], [number, number]] = [
		[cd[0][0] * unitScale1, cd[0][1] * unitScale1],
		[cd[1][0] * unitScale2, cd[1][1] * unitScale2],
	];
	const determinant = matrix[0][0] * matrix[1][1] - matrix[0][1] * matrix[1][0];
	if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-16) {
		return null;
	}

	const projection = readProjectionCode(header, raAxis, decAxis);
	// SIP is only meaningful on the detector axes in their natural order.
	const sip = xAxis === 0 && yAxis === 1 ? readSipDistortion(header) : null;
	return {
		frame: readCelestialFrame(header),
		unit: 'deg',
		projection,
		crpix: [header[`CRPIX${xAxis + 1}`], header[`CRPIX${yAxis + 1}`]],
		crval: [header[`CRVAL${raAxis + 1}`] * unitScale1, header[`CRVAL${decAxis + 1}`] * unitScale2],
		cd: matrix,
		sip,
	};
}

function computeCdMatrixForAxes(
	header: Record<string, any>,
	raAxis: number,
	decAxis: number,
	xAxis: number,
	yAxis: number
): [[number, number], [number, number]] | null {
	const direct: [[number | undefined, number | undefined], [number | undefined, number | undefined]] = [
		[asNumber(header[`CD${raAxis + 1}_${xAxis + 1}`]), asNumber(header[`CD${raAxis + 1}_${yAxis + 1}`])],
		[asNumber(header[`CD${decAxis + 1}_${xAxis + 1}`]), asNumber(header[`CD${decAxis + 1}_${yAxis + 1}`])],
	];
	if (direct.every(row => row.every(value => typeof value === 'number'))) {
		return [
			[direct[0][0]!, direct[0][1]!],
			[direct[1][0]!, direct[1][1]!],
		];
	}

	const cdeltRa = asNumber(header[`CDELT${raAxis + 1}`]);
	const cdeltDec = asNumber(header[`CDELT${decAxis + 1}`]);
	if (typeof cdeltRa !== 'number' || typeof cdeltDec !== 'number') {
		return xAxis === 0 && yAxis === 1 && raAxis === 0 && decAxis === 1
			? computeCdMatrix(header)
			: null;
	}

	const hasPc =
		typeof header[`PC${raAxis + 1}_${xAxis + 1}`] === 'number' ||
		typeof header[`PC${raAxis + 1}_${yAxis + 1}`] === 'number' ||
		typeof header[`PC${decAxis + 1}_${xAxis + 1}`] === 'number' ||
		typeof header[`PC${decAxis + 1}_${yAxis + 1}`] === 'number';
	if (hasPc || xAxis !== 0 || yAxis !== 1 || raAxis !== 0 || decAxis !== 1) {
		const pcRaX = asNumber(header[`PC${raAxis + 1}_${xAxis + 1}`]) ?? (raAxis === xAxis ? 1 : 0);
		const pcRaY = asNumber(header[`PC${raAxis + 1}_${yAxis + 1}`]) ?? (raAxis === yAxis ? 1 : 0);
		const pcDecX = asNumber(header[`PC${decAxis + 1}_${xAxis + 1}`]) ?? (decAxis === xAxis ? 1 : 0);
		const pcDecY = asNumber(header[`PC${decAxis + 1}_${yAxis + 1}`]) ?? (decAxis === yAxis ? 1 : 0);
		return [
			[pcRaX * cdeltRa, pcRaY * cdeltRa],
			[pcDecX * cdeltDec, pcDecY * cdeltDec],
		];
	}

	return computeCdMatrix(header);
}

function computeCdMatrix(header: Record<string, any>): [[number, number], [number, number]] | null {
	const cd11 = asNumber(header.CD1_1);
	const cd12 = asNumber(header.CD1_2);
	const cd21 = asNumber(header.CD2_1);
	const cd22 = asNumber(header.CD2_2);
	if ([cd11, cd12, cd21, cd22].every(value => typeof value === 'number')) {
		return [[cd11!, cd12!], [cd21!, cd22!]];
	}

	const cdelt1 = asNumber(header.CDELT1);
	const cdelt2 = asNumber(header.CDELT2);
	if (typeof cdelt1 !== 'number' || typeof cdelt2 !== 'number') {
		return null;
	}

	const pc11 = asNumber(header.PC1_1) ?? 1;
	const pc12 = asNumber(header.PC1_2) ?? 0;
	const pc21 = asNumber(header.PC2_1) ?? 0;
	const pc22 = asNumber(header.PC2_2) ?? 1;
	if (
		typeof header.PC1_1 === 'number' ||
		typeof header.PC1_2 === 'number' ||
		typeof header.PC2_1 === 'number' ||
		typeof header.PC2_2 === 'number'
	) {
		// CDi_j = CDELTi * PCi_j, so each row is scaled by its own CDELT.
		return [
			[pc11 * cdelt1, pc12 * cdelt1],
			[pc21 * cdelt2, pc22 * cdelt2],
		];
	}

	const crota = asNumber(header.CROTA2) ?? asNumber(header.CROTA1) ?? 0;
	const angle = crota * (Math.PI / 180);
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	return [
		[cdelt1 * cos, -cdelt2 * sin],
		[cdelt1 * sin, cdelt2 * cos],
	];
}

/**
 * Report the frame the header actually claims instead of asserting ICRS. FK4/B1950 headers are
 * still common in archival data and differ from ICRS by roughly half a degree.
 */
/**
 * CTYPE values look like 'RA---SIN' / 'DEC--SIN'; the trailing three characters are the
 * projection code. Reporting the real code lets the viewer deproject properly instead of
 * treating everything that is not TAN as a plain linear offset.
 */
/**
 * Read the forward SIP coefficients. Present on HST and JWST products, where ignoring them puts
 * the coordinate readout off by of order an arcsecond at the corners of the detector.
 */
function readSipDistortion(header: Record<string, any>): SipDistortion | null {
	const declaresSip = [0, 1].some(axis => readAxisCtype(header, axis).includes('-SIP'));
	const aOrder = asNumber(header.A_ORDER);
	const bOrder = asNumber(header.B_ORDER);
	if (!declaresSip || typeof aOrder !== 'number' || typeof bOrder !== 'number') {
		return null;
	}

	const readCoefficients = (prefix: string, order: number): number[][] => {
		const table: number[][] = [];
		for (let p = 0; p <= order; p += 1) {
			table.push(new Array<number>(order + 1).fill(0));
			for (let q = 0; q <= order - p; q += 1) {
				table[p][q] = asNumber(header[`${prefix}_${p}_${q}`]) ?? 0;
			}
		}
		return table;
	};

	const distortion: SipDistortion = {
		aOrder: Math.max(0, Math.trunc(aOrder)),
		bOrder: Math.max(0, Math.trunc(bOrder)),
		a: readCoefficients('A', Math.max(0, Math.trunc(aOrder))),
		b: readCoefficients('B', Math.max(0, Math.trunc(bOrder))),
	};
	const hasAnyTerm = distortion.a.some(row => row.some(value => value !== 0))
		|| distortion.b.some(row => row.some(value => value !== 0));
	return hasAnyTerm ? distortion : null;
}

function readProjectionCode(header: Record<string, any>, raAxis: number, decAxis: number): string {
	// 'RA---TAN-SIP' is a TAN projection with a distortion suffix; the suffix is not the
	// projection, and treating it as one drops the frame onto the approximate linear path.
	const codeOf = (axis: number): string => readAxisCtype(header, axis)
		.replace(/-SIP$/, '')
		.split('-')
		.filter(Boolean)
		.pop() ?? '';
	const raCode = codeOf(raAxis);
	const decCode = codeOf(decAxis);
	if (raCode && raCode === decCode && raCode !== 'RA' && decCode !== 'DEC') {
		return raCode;
	}
	return 'LINEAR';
}

function readCelestialFrame(header: Record<string, any>): string {
	const declared = cleanHeaderString(header.RADESYS) ?? cleanHeaderString(header.RADECSYS);
	if (declared) {
		return declared.toUpperCase();
	}
	const equinox = asNumber(header.EQUINOX) ?? asNumber(header.EPOCH);
	if (typeof equinox === 'number') {
		return equinox >= 1984 ? 'FK5' : 'FK4';
	}
	return 'ICRS';
}

function readAxisCtype(header: Record<string, any>, axis: number): string {
	return cleanHeaderString(header[`CTYPE${axis + 1}`])?.toUpperCase() ?? '';
}

function angularUnitToDegrees(unitValue: unknown): number {
	const unit = cleanHeaderString(unitValue)?.toLowerCase() ?? '';
	if (unit === 'rad' || unit === 'radian' || unit === 'radians') {
		return 180 / Math.PI;
	}
	return 1;
}

function cleanHeaderString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const cleaned = value.replace(/'/g, '').trim();
	return cleaned || undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
