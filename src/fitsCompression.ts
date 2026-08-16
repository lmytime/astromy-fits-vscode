/**
 * Decoding for the FITS Tiled Image Compression convention.
 *
 * A tile-compressed image is stored as a BINTABLE whose `ZIMAGE = T` header describes the real
 * picture (ZBITPIX, ZNAXISn) and whose rows each hold one compressed tile in a variable-length
 * `COMPRESSED_DATA` column. This module turns those tiles back into pixels.
 *
 * Supported: RICE_1, GZIP_1, GZIP_2, PLIO_1, and uncompressed tiles. HCOMPRESS_1 is not
 * implemented; callers get an explicit error rather than wrong pixels.
 *
 * Reference: Pence, Seaman & White, "Tiled Image Convention for Storing Compressed Images in
 * FITS Binary Tables" (2013), and the CFITSIO implementation it describes.
 */
import { gunzipSync, inflateSync } from 'zlib';
import type { FileHandle } from 'fs/promises';

export type CompressionAlgorithm = 'RICE_1' | 'GZIP_1' | 'GZIP_2' | 'PLIO_1' | 'NOCOMPRESS';

export interface CompressedImageLayout {
	/** Image dimensions from ZNAXISn, axis 1 fastest. */
	dimensions: number[];
	/** Original image BITPIX from ZBITPIX. */
	bitpix: number;
	algorithm: string;
	/** Tile shape from ZTILEn, defaulting to one image row. */
	tileShape: number[];
	/** Number of tiles along each axis. */
	tileCounts: number[];
	/** Rice BLOCKSIZE (ZNAMEn = 'BLOCKSIZE'). */
	blockSize: number;
	/** Rice BYTEPIX (ZNAMEn = 'BYTEPIX'). */
	bytePix: number;
	/** Integer value standing in for a blank pixel, when the header declares one. */
	blank?: number;
	/** Quantization scheme (ZQUANTIZ), when the tiles hold quantized floats. */
	quantize?: string;
	/** ZDITHER0 seed for the subtractive dither schemes. */
	ditherSeed: number;
	/** Image-level BSCALE/BZERO, which still apply to integer tiles (BZERO 32768 = uint16). */
	bscale: number;
	bzero: number;
	rowCount: number;
	rowLength: number;
	/** Byte offset of the heap relative to the start of the data unit. */
	heapOffset: number;
	columns: CompressedColumnLayout;
}

export interface CompressedColumnLayout {
	compressedData?: VariableLengthColumn;
	gzipCompressedData?: VariableLengthColumn;
	uncompressedData?: VariableLengthColumn;
	zscale?: ScalarColumn;
	zzero?: ScalarColumn;
	zblank?: ScalarColumn;
}

interface VariableLengthColumn {
	byteOffset: number;
	/** 'P' descriptors are two 32-bit ints, 'Q' descriptors two 64-bit ints. */
	wide: boolean;
}

interface ScalarColumn {
	byteOffset: number;
	typeCode: string;
}

const KNOWN_ALGORITHMS = new Set(['RICE_1', 'RICE_ONE', 'GZIP_1', 'GZIP_2', 'PLIO_1', 'NOCOMPRESS']);

export function isSupportedCompression(algorithm: string | undefined): boolean {
	return typeof algorithm === 'string' && KNOWN_ALGORITHMS.has(algorithm.toUpperCase());
}

/**
 * Build the tile layout from a compressed-image header. Returns undefined when the HDU is not a
 * tile-compressed image.
 */
export function readCompressedImageLayout(header: Record<string, any>): CompressedImageLayout | undefined {
	if (header.ZIMAGE !== true) {
		return undefined;
	}

	const axisCount = asInteger(header.ZNAXIS) ?? 0;
	if (axisCount <= 0) {
		return undefined;
	}

	const dimensions: number[] = [];
	for (let axis = 1; axis <= axisCount; axis += 1) {
		dimensions.push(asInteger(header[`ZNAXIS${axis}`]) ?? 0);
	}

	// Default tiling is one image row: ZTILE1 = ZNAXIS1, every other axis 1.
	const tileShape = dimensions.map((size, index) => {
		const declared = asInteger(header[`ZTILE${index + 1}`]);
		if (typeof declared === 'number' && declared > 0) {
			return Math.min(declared, size);
		}
		return index === 0 ? size : 1;
	});
	const tileCounts = dimensions.map((size, index) => (
		tileShape[index] > 0 ? Math.ceil(size / tileShape[index]) : 0
	));

	const parameters = readCompressionParameters(header);
	const bitpix = asInteger(header.ZBITPIX) ?? 0;

	const rowLength = asInteger(header.NAXIS1) ?? 0;
	const rowCount = asInteger(header.NAXIS2) ?? 0;
	// THEAP is optional; without it the heap starts immediately after the fixed-length rows.
	const heapOffset = asInteger(header.THEAP) ?? rowLength * rowCount;

	return {
		dimensions,
		bitpix,
		algorithm: cleanString(header.ZCMPTYPE) ?? 'RICE_1',
		tileShape,
		tileCounts,
		blockSize: parameters.blockSize ?? 32,
		bytePix: parameters.bytePix ?? (Math.abs(bitpix) / 8 || 4),
		blank: asInteger(header.ZBLANK),
		quantize: cleanString(header.ZQUANTIZ),
		ditherSeed: asInteger(header.ZDITHER0) ?? 0,
		bscale: typeof header.BSCALE === 'number' ? header.BSCALE : 1,
		bzero: typeof header.BZERO === 'number' ? header.BZERO : 0,
		rowCount,
		rowLength,
		heapOffset,
		columns: readColumnLayout(header),
	};
}

function readCompressionParameters(header: Record<string, any>): { blockSize?: number; bytePix?: number } {
	const result: { blockSize?: number; bytePix?: number } = {};
	for (let index = 1; index <= 32; index += 1) {
		const name = cleanString(header[`ZNAME${index}`])?.toUpperCase();
		if (!name) {
			continue;
		}
		const value = asInteger(header[`ZVAL${index}`]);
		if (name === 'BLOCKSIZE' && typeof value === 'number') {
			result.blockSize = value;
		} else if (name === 'BYTEPIX' && typeof value === 'number') {
			result.bytePix = value;
		}
	}
	return result;
}

function readColumnLayout(header: Record<string, any>): CompressedColumnLayout {
	const fieldCount = asInteger(header.TFIELDS) ?? 0;
	const layout: CompressedColumnLayout = {};
	let offset = 0;

	for (let index = 1; index <= fieldCount; index += 1) {
		const name = (cleanString(header[`TTYPE${index}`]) ?? '').toUpperCase();
		const format = (cleanString(header[`TFORM${index}`]) ?? '').toUpperCase();
		const descriptor = format.match(/^\d*([PQ])/);
		const width = fieldByteWidth(format);

		if (descriptor) {
			const column: VariableLengthColumn = { byteOffset: offset, wide: descriptor[1] === 'Q' };
			if (name === 'COMPRESSED_DATA') {
				layout.compressedData = column;
			} else if (name === 'GZIP_COMPRESSED_DATA') {
				layout.gzipCompressedData = column;
			} else if (name === 'UNCOMPRESSED_DATA') {
				layout.uncompressedData = column;
			}
		} else {
			const typeCode = format.match(/[A-Z]/)?.[0] ?? 'D';
			const column: ScalarColumn = { byteOffset: offset, typeCode };
			if (name === 'ZSCALE') {
				layout.zscale = column;
			} else if (name === 'ZZERO') {
				layout.zzero = column;
			} else if (name === 'ZBLANK') {
				layout.zblank = column;
			}
		}
		offset += width;
	}
	return layout;
}

function fieldByteWidth(format: string): number {
	const descriptor = format.match(/^\d*([PQ])/);
	if (descriptor) {
		return descriptor[1] === 'Q' ? 16 : 8;
	}
	const match = format.match(/^(\d+)?([A-Z])/);
	const repeat = match?.[1] ? Number.parseInt(match[1], 10) : 1;
	const typeCode = match?.[2] ?? 'B';
	if (typeCode === 'X') {
		return Math.max(1, Math.ceil(repeat / 8));
	}
	return Math.max(1, repeat * scalarByteSize(typeCode));
}

/** Bytes occupied by one element of a fixed-width TFORM type code. */
function scalarByteSize(typeCode: string): number {
	switch (typeCode) {
		case 'I': return 2;
		case 'J':
		case 'E': return 4;
		case 'K':
		case 'D':
		case 'C': return 8;
		case 'M': return 16;
		default: return 1;
	}
}

/**
 * Reads and decodes individual tiles on demand, caching the most recent ones. Preview only ever
 * needs the tiles intersecting one 2-D slice, so decoding the whole cube is never necessary.
 */
export class CompressedTileReader {
	private readonly cache = new Map<number, Float32Array>();

	constructor(
		private readonly fileHandle: FileHandle,
		private readonly dataOffset: number,
		private readonly layout: CompressedImageLayout,
		private readonly cacheLimit = 32
	) { }

	/** Decode the tile at the given per-axis tile coordinates. */
	public async readTile(tileCoords: number[]): Promise<Float32Array> {
		const tileIndex = this.tileRowIndex(tileCoords);
		const cached = this.cache.get(tileIndex);
		if (cached) {
			return cached;
		}

		const pixels = await this.decodeTile(tileIndex, tilePixelCountAt(this.layout, tileCoords));
		this.cache.set(tileIndex, pixels);
		while (this.cache.size > this.cacheLimit) {
			const oldest = this.cache.keys().next().value as number | undefined;
			if (typeof oldest === 'undefined') {
				break;
			}
			this.cache.delete(oldest);
		}
		return pixels;
	}

	/** Row index of a tile: tiles are stored in row order with axis 1 varying fastest. */
	private tileRowIndex(tileCoords: number[]): number {
		let index = 0;
		let stride = 1;
		for (let axis = 0; axis < this.layout.tileCounts.length; axis += 1) {
			index += tileCoords[axis] * stride;
			stride *= this.layout.tileCounts[axis];
		}
		return index;
	}

	private async decodeTile(tileIndex: number, pixelCount: number): Promise<Float32Array> {
		const layout = this.layout;
		if (tileIndex < 0 || tileIndex >= layout.rowCount) {
			throw new Error(`Compressed tile ${tileIndex} is outside the table.`);
		}

		const rowStart = this.dataOffset + tileIndex * layout.rowLength;
		const row = await this.readExact(rowStart, layout.rowLength);

		const uncompressed = await this.readVariableLength(row, layout.columns.uncompressedData);
		if (uncompressed) {
			return this.finishTile(decodeRawValues(uncompressed, layout.bitpix, pixelCount), row, pixelCount, true);
		}

		let payload = await this.readVariableLength(row, layout.columns.compressedData);
		let algorithm = layout.algorithm.toUpperCase();
		if (!payload || payload.byteLength === 0) {
			// A tile that would not compress is stored gzipped in the fallback column instead.
			payload = await this.readVariableLength(row, layout.columns.gzipCompressedData);
			algorithm = 'GZIP_1';
			if (!payload) {
				throw new Error(`Compressed tile ${tileIndex} has no data.`);
			}
		}

		const values = decodeTilePayload(payload, algorithm, layout, pixelCount);
		return this.finishTile(values, row, pixelCount, false);
	}

	/**
	 * Apply the per-tile linear quantization (physical = value * ZSCALE + ZZERO) that lets integer
	 * codecs carry floating point images, and map blank values to NaN.
	 */
	private finishTile(values: Float64Array, row: Buffer, pixelCount: number, raw: boolean): Float32Array {
		const layout = this.layout;
		const pixels = new Float32Array(pixelCount);
		const scale = raw ? undefined : this.readScalar(row, layout.columns.zscale);
		const zero = raw ? undefined : this.readScalar(row, layout.columns.zzero);
		const rowBlank = this.readScalar(row, layout.columns.zblank);
		const blank = typeof rowBlank === 'number' ? rowBlank : layout.blank;
		const quantized = typeof scale === 'number' && typeof zero === 'number' && layout.bitpix < 0;
		// Integer tiles still carry the image's own BSCALE/BZERO. BZERO 32768 with ZBITPIX 16 is
		// how an unsigned 16-bit image is stored, so skipping this offsets every pixel.
		const rescale = !quantized && (layout.bscale !== 1 || layout.bzero !== 0);

		for (let index = 0; index < pixelCount; index += 1) {
			const value = values[index];
			if (typeof blank === 'number' && value === blank) {
				pixels[index] = Number.NaN;
				continue;
			}
			if (quantized) {
				pixels[index] = value * (scale as number) + (zero as number);
			} else if (rescale) {
				pixels[index] = value * layout.bscale + layout.bzero;
			} else {
				pixels[index] = value;
			}
		}
		return pixels;
	}

	private readScalar(row: Buffer, column: ScalarColumn | undefined): number | undefined {
		if (!column || column.byteOffset + 1 > row.byteLength) {
			return undefined;
		}
		switch (column.typeCode) {
			case 'D': return row.readDoubleBE(column.byteOffset);
			case 'E': return row.readFloatBE(column.byteOffset);
			case 'J': return row.readInt32BE(column.byteOffset);
			case 'I': return row.readInt16BE(column.byteOffset);
			case 'K': return Number(row.readBigInt64BE(column.byteOffset));
			default: return undefined;
		}
	}

	private async readVariableLength(row: Buffer, column: VariableLengthColumn | undefined): Promise<Buffer | undefined> {
		if (!column) {
			return undefined;
		}
		const descriptorSize = column.wide ? 16 : 8;
		if (column.byteOffset + descriptorSize > row.byteLength) {
			return undefined;
		}
		const count = column.wide
			? Number(row.readBigInt64BE(column.byteOffset))
			: row.readInt32BE(column.byteOffset);
		const heapPosition = column.wide
			? Number(row.readBigInt64BE(column.byteOffset + 8))
			: row.readInt32BE(column.byteOffset + 4);
		if (count <= 0) {
			return Buffer.alloc(0);
		}
		return this.readExact(this.dataOffset + this.layout.heapOffset + heapPosition, count);
	}

	private async readExact(start: number, length: number): Promise<Buffer> {
		const buffer = Buffer.alloc(length);
		let position = 0;
		let offset = start;
		while (position < length) {
			const { bytesRead } = await this.fileHandle.read(buffer, position, length - position, offset);
			if (bytesRead === 0) {
				break;
			}
			position += bytesRead;
			offset += bytesRead;
		}
		if (position < length) {
			throw new Error('Unexpected end of file while reading compressed image data.');
		}
		return buffer;
	}
}

/**
 * Tiles at the far edge of an axis are clipped to what is left of the image, so a 104-pixel axis
 * tiled by 32 ends with an 8-pixel tile rather than a padded 32-pixel one.
 */
export function tileShapeAt(layout: CompressedImageLayout, tileCoords: number[]): number[] {
	return layout.tileShape.map((size, axis) => {
		const start = tileCoords[axis] * size;
		return Math.max(0, Math.min(size, layout.dimensions[axis] - start));
	});
}

export function tilePixelCountAt(layout: CompressedImageLayout, tileCoords: number[]): number {
	return tileShapeAt(layout, tileCoords).reduce((total, size) => total * size, 1);
}

function decodeTilePayload(
	payload: Buffer,
	algorithm: string,
	layout: CompressedImageLayout,
	pixelCount: number
): Float64Array {
	switch (algorithm) {
		case 'RICE_1':
		case 'RICE_ONE':
			return riceDecode(payload, pixelCount, layout.blockSize, layout.bytePix);
		case 'GZIP_1':
			return decodeRawValues(gunzip(payload), quantizedBitpix(layout), pixelCount);
		case 'GZIP_2':
			return decodeRawValues(
				unshuffleBytes(gunzip(payload), Math.abs(quantizedBitpix(layout)) / 8),
				quantizedBitpix(layout),
				pixelCount
			);
		case 'PLIO_1':
			return plioDecode(payload, pixelCount);
		case 'NOCOMPRESS':
			return decodeRawValues(payload, layout.bitpix, pixelCount);
		default:
			throw new Error(
				`Compressed images using ${algorithm} are not supported yet. `
				+ 'RICE_1, GZIP_1, GZIP_2 and PLIO_1 can be previewed.'
			);
	}
}

/**
 * When floats are quantized the tiles hold integers of the codec's width, not the original
 * floating point type, so the raw decode has to use the integer size rather than ZBITPIX.
 */
function quantizedBitpix(layout: CompressedImageLayout): number {
	if (layout.bitpix >= 0) {
		return layout.bitpix;
	}
	if (layout.columns.zscale && layout.columns.zzero) {
		return layout.bytePix * 8;
	}
	return layout.bitpix;
}

function gunzip(payload: Buffer): Buffer {
	// Writers emit both gzip-wrapped and bare zlib/deflate streams here.
	if (payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b) {
		return gunzipSync(payload);
	}
	try {
		return inflateSync(payload);
	} catch {
		return gunzipSync(payload);
	}
}

/**
 * GZIP_2 shuffles the value bytes before compressing: all the most significant bytes first, then
 * all the next ones, and so on. Undo that interleave.
 */
function unshuffleBytes(shuffled: Buffer, bytesPerValue: number): Buffer {
	if (bytesPerValue <= 1) {
		return shuffled;
	}
	const valueCount = Math.floor(shuffled.length / bytesPerValue);
	const result = Buffer.alloc(shuffled.length);
	for (let byteIndex = 0; byteIndex < bytesPerValue; byteIndex += 1) {
		const planeStart = byteIndex * valueCount;
		for (let value = 0; value < valueCount; value += 1) {
			result[value * bytesPerValue + byteIndex] = shuffled[planeStart + value];
		}
	}
	return result;
}

function decodeRawValues(bytes: Buffer, bitpix: number, pixelCount: number): Float64Array {
	const values = new Float64Array(pixelCount);
	const width = Math.abs(bitpix) / 8;
	const available = Math.min(pixelCount, Math.floor(bytes.byteLength / width));
	for (let index = 0; index < available; index += 1) {
		const offset = index * width;
		switch (bitpix) {
			case 8: values[index] = bytes.readUInt8(offset); break;
			case 16: values[index] = bytes.readInt16BE(offset); break;
			case 32: values[index] = bytes.readInt32BE(offset); break;
			case 64: values[index] = Number(bytes.readBigInt64BE(offset)); break;
			case -32: values[index] = bytes.readFloatBE(offset); break;
			case -64: values[index] = bytes.readDoubleBE(offset); break;
			default: throw new Error(`Unsupported compressed BITPIX ${bitpix}.`);
		}
	}
	for (let index = available; index < pixelCount; index += 1) {
		values[index] = Number.NaN;
	}
	return values;
}

/** Position of the most significant set bit of a byte, 1-based; 0 for a zero byte. */
const HIGHEST_SET_BIT = (() => {
	const table = new Uint8Array(256);
	for (let value = 1; value < 256; value += 1) {
		let bit = 0;
		for (let probe = value; probe; probe >>= 1) {
			bit += 1;
		}
		table[value] = bit;
	}
	return table;
})();

/**
 * Rice decompression, following the reference `fits_rdecomp` in CFITSIO.
 *
 * Values are stored as differences from the previous pixel, zig-zag mapped to non-negative
 * integers, then split into a high part written in unary and a low part of `fs` bits.
 */
export function riceDecode(input: Buffer, pixelCount: number, blockSize: number, bytePix: number): Float64Array {
	const output = new Float64Array(pixelCount);
	if (pixelCount === 0) {
		return output;
	}

	let fsBits: number;
	let fsMax: number;
	switch (bytePix) {
		case 1: fsBits = 3; fsMax = 6; break;
		case 2: fsBits = 4; fsMax = 14; break;
		case 4: fsBits = 5; fsMax = 25; break;
		default:
			throw new Error(`Unsupported Rice BYTEPIX ${bytePix}.`);
	}
	const bBits = 1 << fsBits;
	const nonZeroBlock = blockSize > 0 ? blockSize : 32;

	let cursor = 0;
	const nextByte = (): number => {
		if (cursor >= input.length) {
			throw new Error('Truncated Rice-compressed tile.');
		}
		return input[cursor++];
	};

	// The first pixel of the tile is stored verbatim, big-endian, in `bytePix` bytes.
	let lastPixel = 0;
	for (let index = 0; index < bytePix; index += 1) {
		lastPixel = lastPixel * 256 + nextByte();
	}
	if (bytePix === 2) {
		lastPixel = (lastPixel << 16) >> 16;
	} else if (bytePix === 4) {
		lastPixel = lastPixel | 0;
	}

	let bitBuffer = nextByte();
	let bitCount = 8;
	let index = 0;

	while (index < pixelCount) {
		// Read the block's FS parameter, then drop the bits it consumed. The buffer must be
		// masked down to `bitCount` bits after every extraction: the unary decode below indexes
		// a 256-entry table with it, and leftover high bits would corrupt the zero count.
		bitCount -= fsBits;
		while (bitCount < 0) {
			bitBuffer = ((bitBuffer << 8) | nextByte()) >>> 0;
			bitCount += 8;
		}
		const fs = (bitBuffer >>> bitCount) - 1;
		bitBuffer = maskBits(bitBuffer, bitCount);

		const blockEnd = Math.min(index + nonZeroBlock, pixelCount);

		if (fs < 0) {
			// Every difference in this block is zero.
			for (; index < blockEnd; index += 1) {
				output[index] = lastPixel;
			}
			continue;
		}

		if (fs === fsMax) {
			// High entropy: differences are written out in full.
			for (; index < blockEnd; index += 1) {
				let shift = bBits - bitCount;
				let diff = bitBuffer << shift;
				for (shift -= 8; shift >= 0; shift -= 8) {
					bitBuffer = nextByte();
					diff = (diff | (bitBuffer << shift)) >>> 0;
				}
				if (bitCount > 0) {
					bitBuffer = nextByte();
					diff = (diff | (bitBuffer >>> (-shift))) >>> 0;
					bitBuffer = maskBits(bitBuffer, bitCount);
				} else {
					bitBuffer = 0;
				}
				lastPixel = (undoZigZag(diff >>> 0) + lastPixel) | 0;
				output[index] = lastPixel;
			}
			continue;
		}

		for (; index < blockEnd; index += 1) {
			// Unary-coded high part: count the zero bits before the next set bit.
			while (bitBuffer === 0) {
				bitCount += 8;
				bitBuffer = nextByte();
			}
			const leadingZeros = bitCount - HIGHEST_SET_BIT[bitBuffer];
			bitCount -= leadingZeros + 1;
			bitBuffer = (bitBuffer ^ (1 << bitCount)) >>> 0;

			// Low `fs` bits complete the difference.
			bitCount -= fs;
			while (bitCount < 0) {
				bitBuffer = ((bitBuffer << 8) | nextByte()) >>> 0;
				bitCount += 8;
			}
			const diff = (((leadingZeros << fs) >>> 0) + (bitBuffer >>> bitCount)) >>> 0;
			bitBuffer = maskBits(bitBuffer, bitCount);

			lastPixel = (undoZigZag(diff) + lastPixel) | 0;
			output[index] = lastPixel;
		}
	}

	return output;
}

/** Keep only the low `count` bits, guarding against the 32-bit shift wrap. */
function maskBits(value: number, count: number): number {
	if (count <= 0) {
		return 0;
	}
	if (count >= 32) {
		return value >>> 0;
	}
	return (value & ((1 << count) - 1)) >>> 0;
}

/** Differences are stored zig-zag mapped so that -1, 1, -2, 2 become 1, 2, 3, 4. */
function undoZigZag(value: number): number {
	return (value & 1) ? ~(value >>> 1) : (value >>> 1);
}

/**
 * PLIO run-length decoding. Used for pixel masks, where the data is a sequence of runs of a
 * constant value; the reference implementation is `pl_l2pi` in CFITSIO.
 */
export function plioDecode(input: Buffer, pixelCount: number): Float64Array {
	const output = new Float64Array(pixelCount);
	const symbolCount = Math.floor(input.length / 2);
	let outputIndex = 0;
	let value = 0;

	for (let index = 0; index < symbolCount && outputIndex < pixelCount; index += 1) {
		const symbol = input.readUInt16BE(index * 2);
		const opcode = (symbol >> 12) & 0x0f;
		const argument = symbol & 0x0fff;

		switch (opcode) {
			case 0: // Skip a run of zero-valued pixels.
				outputIndex = Math.min(pixelCount, outputIndex + argument);
				break;
			case 4: // High bits of the next value.
				value = argument << 12;
				break;
			case 5: // Low bits, followed by a run of that value.
				value |= argument;
				break;
			case 8: // Run of the current value.
			case 12: {
				const end = Math.min(pixelCount, outputIndex + argument);
				for (; outputIndex < end; outputIndex += 1) {
					output[outputIndex] = value;
				}
				break;
			}
			default:
				// Data-value opcodes: a single pixel carrying the argument.
				output[outputIndex] = argument;
				outputIndex += 1;
				break;
		}
	}

	for (; outputIndex < pixelCount; outputIndex += 1) {
		output[outputIndex] = 0;
	}
	return output;
}

function asInteger(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function cleanString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const cleaned = value.replace(/'/g, '').trim();
	return cleaned || undefined;
}
