// Image bytes of topic visuals (docs/plans/topics/visuals.md §2): the daemon's own copy, content-addressed under
// `<daemon root>/topic-visuals/<sha256>.<png|jpg|webp>` (next to helm.db; topics are global, never per profile).
// The type comes from the bytes (PNG, JPEG, WebP only; never SVG, GIF or HEIC, never a declared type or name),
// the header gives width × height before anything decodes. Files are written to an O_EXCL|O_NOFOLLOW temporary
// (0600) in a private (0700) folder and renamed; reads are bounded no-follow descriptor reads of a regular
// single-link file. The daemon never reads a path a caller names: callers upload the bytes.

import { createHash, randomUUID } from 'node:crypto'
import {
	constants,
	type Stats,
	chmodSync,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { ImageHeaderError, readImageHeader } from '../document-review/image-header.js'
import { TOPIC_LIMITS, type TopicImageType, type TopicVisualImage } from './contract.js'

/** A refusal of the bytes themselves (not an image Helm keeps, too big): the route answers 400. */
export class TopicVisualImageError extends Error {
	override readonly name = 'TopicVisualImageError'
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const SHA256 = /^[0-9a-f]{64}$/
const EXTENSION: Readonly<Record<TopicImageType, string>> = { png: 'png', jpeg: 'jpg', webp: 'webp' }
const FILE_NAME = /^([0-9a-f]{64})\.(png|jpg|webp)$/
const TEMP_PREFIX = '.tmp-'
/**
 * The sweep leaves files younger than this: another daemon on the same folder (a dev run started beside the
 * running one) may be writing a temporary or about to commit the row of an image it just stored.
 */
export const TOPIC_IMAGE_SWEEP_GRACE_MS = 60 * 60 * 1000

export const TOPIC_IMAGE_MIME: Readonly<Record<TopicImageType, string>> = {
	png: 'image/png',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
}

const REFUSED_WORDS = { svg: 'an SVG file', gif: 'a GIF file', heic: 'a HEIC file', avif: 'an AVIF file' } as const

const starts = (bytes: Uint8Array, signature: readonly number[], at = 0) =>
	bytes.length >= at + signature.length && signature.every((byte, index) => bytes[at + index] === byte)
const ascii = (text: string) => Array.from(text, char => char.charCodeAt(0))

/** What the first bytes are, as far as topic images go: PNG, JPEG, WebP, or what Helm refuses. */
export function sniffTopicImage(bytes: Uint8Array): TopicImageType | 'svg' | 'gif' | 'heic' | 'avif' | null {
	if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
	if (starts(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
	if (starts(bytes, ascii('RIFF')) && starts(bytes, ascii('WEBP'), 8)) return 'webp'
	if (starts(bytes, ascii('GIF8'))) return 'gif'
	if (starts(bytes, ascii('ftyp'), 4)) {
		const brand = String.fromCharCode(...bytes.subarray(8, 12))
		return brand.startsWith('avi') ? 'avif' : 'heic'
	}
	const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 512)).trimStart().toLowerCase()
	if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg'
	return null
}

/** Pure: the image's type, size and content address, or `TopicVisualImageError` with the reason. */
export function admitTopicImage(bytes: Uint8Array): TopicVisualImage {
	if (bytes.length === 0) throw new TopicVisualImageError('The image is empty')
	if (bytes.length > TOPIC_LIMITS.imageBytes)
		throw new TopicVisualImageError(
			`The image is ${bytes.length} bytes; topics keep images up to ${TOPIC_LIMITS.imageBytes} bytes (10 MB)`,
		)
	const sniffed = sniffTopicImage(bytes)
	if (sniffed !== 'png' && sniffed !== 'jpeg' && sniffed !== 'webp') {
		const what = sniffed ? REFUSED_WORDS[sniffed] : 'not a PNG, JPEG or WebP image'
		throw new TopicVisualImageError(`Topics keep PNG, JPEG and WebP images only; this is ${what}`)
	}
	let width: number
	let height: number
	try {
		;({ width, height } = readImageHeader(bytes, sniffed))
	} catch (error) {
		const reason = error instanceof ImageHeaderError ? error.message : 'its header could not be read.'
		throw new TopicVisualImageError(`The image can't be kept: ${reason}`)
	}
	if (width * height > TOPIC_LIMITS.imagePixels)
		throw new TopicVisualImageError(
			`The image is ${width} × ${height} pixels; topics keep images up to ${TOPIC_LIMITS.imagePixels / 1_000_000} MP`,
		)
	const sha256 = createHash('sha256').update(bytes).digest('hex')
	return { type: sniffed, width, height, bytes: bytes.length, sha256 }
}

function lstatOrNull(path: string): Stats | null {
	try {
		return lstatSync(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
}

const ownedByMe = (stat: Stats) => !process.getuid || stat.uid === process.getuid()

/** Read exactly `size` bytes from an open descriptor. */
function readExactly(fd: number, size: number): Buffer {
	const buffer = Buffer.alloc(size)
	let offset = 0
	while (offset < size) {
		const read = readSync(fd, buffer, offset, size - offset, offset)
		if (read === 0) break
		offset += read
	}
	if (offset !== size) throw new Error('Topic image changed while being read')
	return buffer
}

export class TopicVisualFiles {
	constructor(readonly root: string) {}

	/** The root as a private folder of this user (created 0700 when missing); throws when it is not one. */
	private folder(create: boolean): boolean {
		let stat = lstatOrNull(this.root)
		if (!stat) {
			if (!create) return false
			mkdirSync(this.root, { recursive: true, mode: 0o700 })
			stat = lstatSync(this.root)
		}
		if (stat.isSymbolicLink() || !stat.isDirectory() || !ownedByMe(stat))
			throw new Error(`Topic image folder is not a private folder of this user: ${this.root}`)
		if ((stat.mode & 0o077) !== 0) {
			chmodSync(this.root, 0o700)
			if ((lstatSync(this.root).mode & 0o077) !== 0) throw new Error(`Topic image folder is not private: ${this.root}`)
		}
		return true
	}

	private path(sha256: string, type: TopicImageType): string {
		if (!SHA256.test(sha256) || !(type in EXTENSION)) throw new Error('Not a topic image address')
		return join(this.root, `${sha256}.${EXTENSION[type]}`)
	}

	/** Pure check of the bytes (`admitTopicImage`). */
	admit(bytes: Uint8Array): TopicVisualImage {
		return admitTopicImage(bytes)
	}

	/**
	 * Admit the bytes and keep them under their content address: an identical file already there is reused, a
	 * damaged one replaced. Returns what the store records.
	 */
	save(bytes: Uint8Array): TopicVisualImage {
		const image = admitTopicImage(bytes)
		this.folder(true)
		const path = this.path(image.sha256, image.type)
		const existing = lstatOrNull(path)
		if (existing?.isFile() && existing.nlink === 1 && existing.size === image.bytes) {
			let kept: Buffer | null = null
			try {
				kept = this.read(image.sha256, image.type)
			} catch {
				// Damaged or not ours: replaced below.
			}
			if (kept && createHash('sha256').update(kept).digest('hex') === image.sha256) return image
		}
		if (existing && !existing.isFile()) throw new Error('Topic image path is not a file')
		const temp = join(this.root, `${TEMP_PREFIX}${randomUUID()}`)
		let fd: number | undefined
		let owned: Stats | undefined
		try {
			fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600)
			owned = fstatSync(fd)
			let offset = 0
			while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
			fsyncSync(fd)
			closeSync(fd)
			fd = undefined
			const published = lstatSync(temp)
			if (published.dev !== owned.dev || published.ino !== owned.ino || published.size !== bytes.length)
				throw new Error('Topic image temporary file changed')
			renameSync(temp, path)
			owned = undefined
		} finally {
			if (fd !== undefined) closeSync(fd)
			if (owned) {
				// Remove only our own temporary, never a path someone swapped in.
				const current = lstatOrNull(temp)
				if (current && current.dev === owned.dev && current.ino === owned.ino) unlinkSync(temp)
			}
		}
		return image
	}

	/**
	 * The stored bytes, or null when there is no such file: a bounded no-follow read of a regular single-link file
	 * of this user, at most `TOPIC_LIMITS.imageBytes`.
	 */
	read(sha256: string, type: TopicImageType): Buffer | null {
		const path = this.path(sha256, type)
		let fd: number
		try {
			fd = openSync(path, constants.O_RDONLY | NO_FOLLOW)
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === 'ENOENT') return null
			if (code === 'ELOOP') throw new Error('Topic image is a link')
			throw error
		}
		try {
			const stat = fstatSync(fd)
			if (!stat.isFile() || stat.nlink !== 1 || !ownedByMe(stat)) throw new Error('Topic image is not a private file')
			if (stat.size === 0 || stat.size > TOPIC_LIMITS.imageBytes) throw new Error('Topic image has the wrong size')
			const bytes = readExactly(fd, stat.size)
			if (sniffTopicImage(bytes) !== type) throw new Error('Topic image is not what was stored')
			return bytes
		} finally {
			closeSync(fd)
		}
	}

	/** Delete a stored image (best effort: callers do it after the DB no longer references it). */
	remove(sha256: string, type: TopicImageType): void {
		const path = this.path(sha256, type)
		const stat = lstatOrNull(path)
		if (stat?.isFile() && !stat.isSymbolicLink()) unlinkSync(path)
	}

	/**
	 * At startup: delete stored images no row references (`inUse` = their sha256s) and temporaries a stopped
	 * daemon left, older than `TOPIC_IMAGE_SWEEP_GRACE_MS` (`graceMs`). Returns how many files went. Never follows links or touches anything else in the folder.
	 */
	sweep(inUse: ReadonlySet<string>, options: { graceMs?: number; now?: number } = {}): number {
		if (!this.folder(false)) return 0
		const before = (options.now ?? Date.now()) - (options.graceMs ?? TOPIC_IMAGE_SWEEP_GRACE_MS)
		let removed = 0
		for (const name of readdirSync(this.root)) {
			const match = FILE_NAME.exec(name)
			const stale = name.startsWith(TEMP_PREFIX) || (match?.[1] !== undefined && !inUse.has(match[1]))
			if (!stale) continue
			const path = join(this.root, name)
			const stat = lstatOrNull(path)
			if (!stat?.isFile() || stat.isSymbolicLink() || stat.mtimeMs > before) continue
			unlinkSync(path)
			removed += 1
		}
		return removed
	}
}
