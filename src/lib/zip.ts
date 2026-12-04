/**
 * Minimal ZIP writer and reader — no dependencies.
 * Creates an uncompressed (STORE) zip from a list of named blobs.
 */

function crc32(data: Uint8Array): number {
  let crc = -1
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return ~crc >>> 0
}

/** Largest size / offset a classic (non-zip64) archive can record. Past it
 *  the 32-bit header fields silently wrap and the file is corrupt. */
const ZIP32_MAX = 0xffffffff

function tooLarge(): Error {
  return new Error('Project is too large to save (over 4 GB). Remove or shorten some videos and try again.')
}

export async function createZip(
  files: { name: string; data: Blob }[],
): Promise<Blob> {
  const parts: Uint8Array[] = []
  const directory: {
    name: string
    offset: number
    crc: number
    size: number
  }[] = []

  let offset = 0

  // Entry count is a 16-bit field in the end-of-central-directory record.
  if (files.length > 0xffff) throw new Error('Project has too many files to save.')

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.name)
    // No zip64 support — refuse before reading the bytes rather than write
    // an archive whose sizes/offsets have wrapped around.
    if (offset + 30 + nameBytes.length + file.data.size > ZIP32_MAX) throw tooLarge()
    const data = new Uint8Array(await file.data.arrayBuffer())
    const crc = crc32(data)

    // Local file header (30 bytes + name)
    const header = new Uint8Array(30 + nameBytes.length)
    const hv = new DataView(header.buffer)
    hv.setUint32(0, 0x04034b50, true) // local file header signature
    hv.setUint16(4, 20, true) // version needed to extract
    hv.setUint16(6, 0, true) // general purpose bit flag
    hv.setUint16(8, 0, true) // compression method: STORE
    hv.setUint16(10, 0, true) // last mod file time
    hv.setUint16(12, 0, true) // last mod file date
    hv.setUint32(14, crc, true) // crc-32
    hv.setUint32(18, data.length, true) // compressed size
    hv.setUint32(22, data.length, true) // uncompressed size
    hv.setUint16(26, nameBytes.length, true) // file name length
    hv.setUint16(28, 0, true) // extra field length
    header.set(nameBytes, 30)

    parts.push(header)
    parts.push(data)

    directory.push({ name: file.name, offset, crc, size: data.length })
    offset += header.length + data.length
  }

  const cdOffset = offset

  // Central directory entries
  for (const entry of directory) {
    const nameBytes = new TextEncoder().encode(entry.name)
    const rec = new Uint8Array(46 + nameBytes.length)
    const rv = new DataView(rec.buffer)
    rv.setUint32(0, 0x02014b50, true) // central directory header signature
    rv.setUint16(4, 20, true) // version made by
    rv.setUint16(6, 20, true) // version needed to extract
    rv.setUint16(8, 0, true) // general purpose bit flag
    rv.setUint16(10, 0, true) // compression method: STORE
    rv.setUint16(12, 0, true) // last mod file time
    rv.setUint16(14, 0, true) // last mod file date
    rv.setUint32(16, entry.crc, true) // crc-32
    rv.setUint32(20, entry.size, true) // compressed size
    rv.setUint32(24, entry.size, true) // uncompressed size
    rv.setUint16(28, nameBytes.length, true) // file name length
    rv.setUint16(30, 0, true) // extra field length
    rv.setUint16(32, 0, true) // file comment length
    rv.setUint16(34, 0, true) // disk number start
    rv.setUint16(36, 0, true) // internal file attributes
    rv.setUint32(38, 0, true) // external file attributes
    rv.setUint32(42, entry.offset, true) // relative offset of local header
    rec.set(nameBytes, 46)
    parts.push(rec)
    offset += rec.length
  }

  const cdSize = offset - cdOffset
  if (offset > ZIP32_MAX) throw tooLarge()

  // End of central directory record
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true) // end of central dir signature
  ev.setUint16(4, 0, true) // number of this disk
  ev.setUint16(6, 0, true) // disk where central directory starts
  ev.setUint16(8, directory.length, true) // entries in central directory on this disk
  ev.setUint16(10, directory.length, true) // total entries in central directory
  ev.setUint32(12, cdSize, true) // size of central directory
  ev.setUint32(16, cdOffset, true) // offset of start of central directory
  ev.setUint16(20, 0, true) // comment length
  parts.push(end)

  return new Blob(parts as BlobPart[], { type: 'application/zip' })
}

export interface ZipEntry {
  name: string
  data: Uint8Array
}

const STORE = 0
const DEFLATE = 8

/** Raw DEFLATE (zip method 8) through the platform's native decoder. */
async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * Minimal ZIP reader. Reads what createZip above writes (STORE), and also
 * DEFLATE entries: other tools that rewrite a file inside a .vpost
 * (project.json, say) usually compress it. No encryption, no zip64.
 * Rejects on malformed input or any other compression method.
 */
export async function readZip(buffer: Uint8Array): Promise<ZipEntry[]> {
  const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)

  // Find End of Central Directory Record. Scan from the end; comment is usually empty.
  const EOCD_SIG = 0x06054b50
  let eocdOffset = -1
  const maxScan = Math.min(buffer.length, 65557) // 22 + 65535 max comment
  for (let i = buffer.length - 22; i >= buffer.length - maxScan && i >= 0; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('readZip: no end-of-central-directory found')

  const cdEntries = dv.getUint16(eocdOffset + 10, true)
  const cdOffset = dv.getUint32(eocdOffset + 16, true)
  // An all-ones offset means the real one lives in a zip64 record we can't read.
  if (cdOffset === ZIP32_MAX) {
    throw new Error('readZip: zip64 archives are not supported')
  }

  const entries: ZipEntry[] = []
  let p = cdOffset
  const CD_SIG = 0x02014b50
  const LFH_SIG = 0x04034b50

  for (let i = 0; i < cdEntries; i++) {
    if (dv.getUint32(p, true) !== CD_SIG) throw new Error('readZip: bad central directory entry')
    const flags = dv.getUint16(p + 8, true)
    const compression = dv.getUint16(p + 10, true)
    // Sizes come from the central directory: with flag bit 3 the local
    // header's are zero and the real ones trail the data.
    const compSize = dv.getUint32(p + 20, true)
    const uncompSize = dv.getUint32(p + 24, true)
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const localOffset = dv.getUint32(p + 42, true)

    const name = new TextDecoder().decode(buffer.subarray(p + 46, p + 46 + nameLen))

    if (flags & 1) throw new Error(`readZip: ${name} is encrypted`)
    if (compSize === ZIP32_MAX || uncompSize === ZIP32_MAX || localOffset === ZIP32_MAX) {
      throw new Error('readZip: zip64 archives are not supported')
    }
    if (compression !== STORE && compression !== DEFLATE) {
      throw new Error(`readZip: ${name} uses unsupported compression (method ${compression})`)
    }
    if (compression === STORE && compSize !== uncompSize) {
      throw new Error('readZip: size mismatch on STORE entry')
    }

    // Jump to local file header to find the actual data offset
    if (dv.getUint32(localOffset, true) !== LFH_SIG) throw new Error('readZip: bad local header')
    const lhNameLen = dv.getUint16(localOffset + 26, true)
    const lhExtraLen = dv.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen
    if (dataStart + compSize > buffer.length) throw new Error(`readZip: ${name} runs past the end of the file`)
    const raw = buffer.subarray(dataStart, dataStart + compSize)

    let data = raw
    if (compression === DEFLATE) {
      try {
        data = await inflateRaw(raw)
      } catch {
        throw new Error(`readZip: ${name} is corrupt (could not decompress)`)
      }
      if (data.length !== uncompSize) throw new Error(`readZip: ${name} is corrupt (size mismatch)`)
    }

    entries.push({ name, data })
    p += 46 + nameLen + extraLen + commentLen
  }

  return entries
}
