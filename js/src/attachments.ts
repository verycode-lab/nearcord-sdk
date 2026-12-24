import { encodeBase64Url, utf8Decoder, utf8Encoder } from './encoding.ts';

export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp';
export type AudioMediaType = 'audio/wav' | 'audio/mpeg' | 'audio/mp4' | 'audio/m4a' | 'audio/ogg';
export type DocumentMediaType = 'application/pdf';
export type TextMediaType = 'text/plain' | 'text/csv' | 'application/json';
export type AllowedMediaType = ImageMediaType | AudioMediaType | DocumentMediaType | TextMediaType;
export type ImageDetail = 'auto' | 'low' | 'high' | 'original';

export const MAX_BINARY_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_ATTACHMENT_BYTES = 256 * 1024;
export const MAX_PDF_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENTS_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TURN = 4;
const MAX_JSON_DEPTH = 12;

const BINARY_MEDIA_TYPES = new Set<string>([
    'image/jpeg',
    'image/png',
    'image/webp',
    'audio/wav',
    'audio/mpeg',
    'audio/mp4',
    'audio/m4a',
    'audio/ogg',
    'application/pdf',
]);

const TEXT_MEDIA_TYPES = new Set<string>(['text/plain', 'text/csv', 'application/json']);
const IMAGE_DETAILS = new Set<string>(['auto', 'low', 'high', 'original']);

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

export function isAllowedMediaType(value: unknown): value is AllowedMediaType {
    return typeof value === 'string' && (BINARY_MEDIA_TYPES.has(value) || TEXT_MEDIA_TYPES.has(value));
}

function hasBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
    if (bytes.length < offset + expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
        if (bytes[offset + i] !== expected[i]) return false;
    }
    return true;
}

function hasAsciiAt(bytes: Uint8Array, offset: number, ascii: string): boolean {
    if (bytes.length < offset + ascii.length) return false;
    for (let i = 0; i < ascii.length; i++) {
        if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
    }
    return true;
}

function matchesMpegAudioHeader(bytes: Uint8Array): boolean {
    if (bytes.length < 4) return false;
    if (hasAsciiAt(bytes, 0, 'ID3')) return true;
    // MPEG audio frame sync: 11 set bits (0xFF followed by 0xE0..0xFF), non-reserved version/layer/bitrate/sample-rate.
    const [b0 = 0, b1 = 0, b2 = 0] = bytes;
    return (
        b0 === 0xff &&
        (b1 & 0xe0) === 0xe0 &&
        (b1 & 0x18) !== 0x08 &&
        (b1 & 0x06) !== 0x00 &&
        (b2 & 0xf0) !== 0xf0 &&
        (b2 & 0x0c) !== 0x0c
    );
}

function matchesBinaryMagic(mediaType: AllowedMediaType, bytes: Uint8Array): boolean {
    switch (mediaType) {
        case 'image/png':
            return bytes.length >= 16 && hasBytesAt(bytes, 0, PNG_MAGIC);
        case 'image/jpeg':
            return bytes.length >= 16 && hasBytesAt(bytes, 0, JPEG_MAGIC);
        case 'image/webp':
            return bytes.length >= 16 && hasAsciiAt(bytes, 0, 'RIFF') && hasAsciiAt(bytes, 8, 'WEBP');
        case 'audio/wav':
            return bytes.length >= 12 && hasAsciiAt(bytes, 0, 'RIFF') && hasAsciiAt(bytes, 8, 'WAVE');
        case 'audio/mpeg':
            return matchesMpegAudioHeader(bytes);
        case 'audio/mp4':
        case 'audio/m4a':
            return bytes.length >= 12 && hasAsciiAt(bytes, 4, 'ftyp');
        case 'audio/ogg':
            return bytes.length >= 12 && hasAsciiAt(bytes, 0, 'OggS');
        case 'application/pdf':
            return bytes.length >= 8 && hasAsciiAt(bytes, 0, '%PDF-');
        default:
            return false;
    }
}

function hasDisallowedTextControl(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (
            code <= 0x08 ||
            code === 0x0b ||
            code === 0x0c ||
            (code >= 0x0e && code <= 0x1f) ||
            (code >= 0x7f && code <= 0x9f)
        ) {
            return true;
        }
    }
    return false;
}

/** Check lexical nesting depth and finite numbers before JSON.parse collapses duplicate object keys. */
function validateJsonDocument(text: string): void {
    let depth = 0;
    let quoted = false;
    const numberRe = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '\\') {
                i++;
            } else if (ch === '"') {
                quoted = false;
            }
            continue;
        }
        if (ch === '"') {
            quoted = true;
        } else if (ch === '{' || ch === '[') {
            depth++;
            if (depth > MAX_JSON_DEPTH) {
                throw new RangeError(`application/json attachment exceeds maximum nesting depth of ${MAX_JSON_DEPTH}.`);
            }
        } else if (ch === '}' || ch === ']') {
            depth--;
            if (depth < 0) {
                throw new TypeError('application/json attachment must contain valid JSON.');
            }
        } else if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) {
            numberRe.lastIndex = i;
            const token = numberRe.exec(text);
            if (!token || !Number.isFinite(Number(token[0]))) {
                throw new TypeError('application/json attachment contains an invalid or non-finite JSON number.');
            }
            i = numberRe.lastIndex - 1;
        }
    }

    try {
        JSON.parse(text);
    } catch {
        throw new TypeError('application/json attachment must contain valid JSON.');
    }
}

function validateTextBytes(mediaType: TextMediaType, bytes: Uint8Array): void {
    if (bytes.length === 0 || bytes.length > MAX_TEXT_ATTACHMENT_BYTES) {
        throw new RangeError(`Text/JSON attachment must be between 1 and ${MAX_TEXT_ATTACHMENT_BYTES} bytes.`);
    }
    let text: string;
    try {
        text = utf8Decoder.decode(bytes);
    } catch {
        throw new TypeError('Text/JSON attachment must be valid UTF-8.');
    }
    if (hasDisallowedTextControl(text)) {
        throw new TypeError('Text/JSON attachment contains disallowed control characters.');
    }
    if (mediaType === 'application/json') {
        if (hasBytesAt(bytes, 0, [0xef, 0xbb, 0xbf])) {
            throw new TypeError('JSON attachments must be UTF-8 without a BOM.');
        }
        validateJsonDocument(text);
    }
}

export function validateAttachmentFilename(filename: string): string {
    if (typeof filename !== 'string') throw new TypeError('Attachment filename must be a string.');
    const trimmed = filename.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > 256 ||
        [...trimmed].length > 128 ||
        trimmed !== filename ||
        trimmed === '.' ||
        trimmed === '..' ||
        trimmed.includes('..') ||
        /[/\\]/.test(trimmed) ||
        /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(trimmed)
    ) {
        throw new TypeError(`Unsafe attachment filename: "${filename}"`);
    }
    return trimmed;
}

export interface AttachmentOptions {
    readonly filename?: string;
    readonly detail?: ImageDetail;
}

export interface WireAttachment {
    readonly mediaType: AllowedMediaType;
    readonly data: string;
    readonly filename?: string;
    readonly detail?: ImageDetail;
}

/**
 * Universal MIME-typed attachment with fail-closed validation and defensive byte copies.
 */
export class Attachment {
    readonly mediaType: AllowedMediaType;
    readonly filename: string | undefined;
    readonly detail: ImageDetail | undefined;
    readonly #bytes: Uint8Array;

    constructor(mediaType: AllowedMediaType | (string & {}), bytes: Uint8Array, options?: AttachmentOptions) {
        if (!(bytes instanceof Uint8Array)) {
            throw new TypeError('Attachment bytes must be a Uint8Array.');
        }
        const isBinary = BINARY_MEDIA_TYPES.has(mediaType);
        const isText = TEXT_MEDIA_TYPES.has(mediaType);
        if (!isBinary && !isText) {
            throw new TypeError(`Disallowed attachment media type: "${mediaType}"`);
        }

        const limit =
            mediaType === 'application/pdf'
                ? MAX_PDF_ATTACHMENT_BYTES
                : isBinary
                  ? MAX_BINARY_ATTACHMENT_BYTES
                  : MAX_TEXT_ATTACHMENT_BYTES;
        if (bytes.byteLength > limit) {
            throw new RangeError(`Attachment exceeds maximum size of ${limit} bytes.`);
        }
        // Allocate an independent Uint8Array copy (safe even when caller passes a Node Buffer whose .slice() shares memory).
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const typed = mediaType as AllowedMediaType;

        if (isBinary) {
            if (!matchesBinaryMagic(typed, copy)) {
                throw new TypeError(`Attachment bytes do not match magic header for "${mediaType}".`);
            }
        } else {
            validateTextBytes(typed as TextMediaType, copy);
        }

        let safeFilename: string | undefined;
        if (options?.filename !== undefined) {
            safeFilename = validateAttachmentFilename(options.filename);
        }

        let safeDetail: ImageDetail | undefined;
        if (options?.detail !== undefined) {
            if (!typed.startsWith('image/')) {
                throw new TypeError('Attachment detail option is only supported for image/* media types.');
            }
            if (!IMAGE_DETAILS.has(options.detail)) {
                throw new TypeError(`Invalid image detail value: "${String(options.detail)}"`);
            }
            safeDetail = options.detail;
        }

        this.mediaType = typed;
        this.filename = safeFilename;
        this.detail = safeDetail;
        this.#bytes = copy;
    }

    get bytes(): Uint8Array {
        const copy = new Uint8Array(this.#bytes.byteLength);
        copy.set(this.#bytes);
        return copy;
    }

    get byteLength(): number {
        return this.#bytes.length;
    }

    toWireObject(): WireAttachment {
        return {
            mediaType: this.mediaType,
            data: encodeBase64Url(this.#bytes),
            ...(this.filename !== undefined ? { filename: this.filename } : {}),
            ...(this.detail !== undefined ? { detail: this.detail } : {}),
        };
    }

    static jpeg(bytes: Uint8Array, options?: AttachmentOptions): Attachment {
        return new Attachment('image/jpeg', bytes, options);
    }

    static png(bytes: Uint8Array, options?: AttachmentOptions): Attachment {
        return new Attachment('image/png', bytes, options);
    }

    static webp(bytes: Uint8Array, options?: AttachmentOptions): Attachment {
        return new Attachment('image/webp', bytes, options);
    }

    static audio(
        mediaType: AudioMediaType,
        bytes: Uint8Array,
        options?: Pick<AttachmentOptions, 'filename'>,
    ): Attachment {
        if (!mediaType.startsWith('audio/')) throw new TypeError('Expected an audio media type.');
        return new Attachment(mediaType, bytes, options);
    }

    static pdf(bytes: Uint8Array, options?: Pick<AttachmentOptions, 'filename'>): Attachment {
        return new Attachment('application/pdf', bytes, options);
    }

    static json(
        value: Uint8Array | string | Record<string, unknown> | readonly unknown[],
        options?: Pick<AttachmentOptions, 'filename'>,
    ): Attachment {
        const bytes =
            value instanceof Uint8Array
                ? value
                : typeof value === 'string'
                  ? utf8Encoder.encode(value)
                  : utf8Encoder.encode(JSON.stringify(value));
        return new Attachment('application/json', bytes, options);
    }

    static text(value: Uint8Array | string, options?: Pick<AttachmentOptions, 'filename'>): Attachment {
        const bytes = value instanceof Uint8Array ? value : utf8Encoder.encode(value);
        return new Attachment('text/plain', bytes, options);
    }

    static csv(value: Uint8Array | string, options?: Pick<AttachmentOptions, 'filename'>): Attachment {
        const bytes = value instanceof Uint8Array ? value : utf8Encoder.encode(value);
        return new Attachment('text/csv', bytes, options);
    }
}

export function validateAttachmentList(attachments: readonly Attachment[]): Attachment[] {
    if (!Array.isArray(attachments)) throw new TypeError('attachments must be an array.');
    if (attachments.length > MAX_ATTACHMENTS_PER_TURN) {
        throw new RangeError(`At most ${MAX_ATTACHMENTS_PER_TURN} attachments are allowed per turn.`);
    }
    let total = 0;
    const out: Attachment[] = [];
    for (const item of attachments) {
        if (!(item instanceof Attachment)) {
            throw new TypeError('Each attachment must be an Attachment instance.');
        }
        total += item.byteLength;
        if (total > MAX_TOTAL_ATTACHMENTS_BYTES) {
            throw new RangeError(`Total attachment bytes exceed maximum of ${MAX_TOTAL_ATTACHMENTS_BYTES} bytes.`);
        }
        out.push(item);
    }
    return out;
}
