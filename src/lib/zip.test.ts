import { describe, it, expect } from 'vitest'
import { createZip, readZip } from './zip'

async function zipToBytes(files: { name: string; data: Blob }[]): Promise<Uint8Array> {
  const blob = await createZip(files)
  return new Uint8Array(await blob.arrayBuffer())
}

describe('createZip / readZip round-trip', () => {
  it('round-trips a single text file', async () => {
    const bytes = await zipToBytes([
      { name: 'project.json', data: new Blob(['{"hello":"world"}']) },
    ])
    const entries = await readZip(bytes)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.name).toBe('project.json')
    expect(new TextDecoder().decode(entries[0]!.data)).toBe('{"hello":"world"}')
  })

  it('round-trips multiple files including binary data and nested paths', async () => {
    const binary = new Uint8Array(4096)
    for (let i = 0; i < binary.length; i++) binary[i] = i % 256
    const bytes = await zipToBytes([
      { name: 'project.json', data: new Blob(['{}']) },
      { name: 'assets/a1.png', data: new Blob([binary]) },
      { name: 'assets/a2.bin', data: new Blob([new Uint8Array([0, 255, 128])]) },
    ])
    const entries = await readZip(bytes)
    expect(entries.map((e) => e.name)).toEqual(['project.json', 'assets/a1.png', 'assets/a2.bin'])
    expect(entries[1]!.data).toEqual(binary)
    expect(entries[2]!.data).toEqual(new Uint8Array([0, 255, 128]))
  })

  it('round-trips non-ASCII file names', async () => {
    const bytes = await zipToBytes([
      { name: 'assets/ñandú ütf✓.bin', data: new Blob([new Uint8Array([1, 2, 3])]) },
    ])
    const entries = await readZip(bytes)
    expect(entries[0]!.name).toBe('assets/ñandú ütf✓.bin')
  })

  it('round-trips empty files', async () => {
    const bytes = await zipToBytes([{ name: 'empty.txt', data: new Blob([]) }])
    const entries = await readZip(bytes)
    expect(entries[0]!.data).toHaveLength(0)
  })

  it('produces a blob with the local-file-header magic at offset 0', async () => {
    const bytes = await zipToBytes([{ name: 'a', data: new Blob(['x']) }])
    // PK\x03\x04
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04])
  })
})

describe('createZip size limits (no zip64)', () => {
  // Stand-in for a >4 GiB Blob: createZip must refuse on `size` alone,
  // before it ever tries to read the bytes.
  const hugeBlob = (size: number) =>
    ({
      size,
      arrayBuffer: () => Promise.reject(new Error('must not read an oversized entry')),
    }) as unknown as Blob

  it('refuses a single entry larger than 4 GiB', async () => {
    await expect(createZip([{ name: 'big.mp4', data: hugeBlob(2 ** 32) }])).rejects.toThrow(/too large/)
  })

  it('refuses when the running offset would pass 4 GiB', async () => {
    await expect(
      createZip([
        { name: 'a.bin', data: new Blob([new Uint8Array(16)]) },
        { name: 'b.bin', data: hugeBlob(0xffffffff - 40) },
      ]),
    ).rejects.toThrow(/too large/)
  })
})

describe('readZip error handling', () => {
  it('throws on garbage input', async () => {
    const junk = new Uint8Array(100).fill(0xab)
    await expect(readZip(junk)).rejects.toThrow(/end-of-central-directory/)
  })

  it('throws on input too short to be a zip', async () => {
    await expect(readZip(new Uint8Array(4))).rejects.toThrow(/end-of-central-directory/)
  })

  it('throws when a central directory entry is corrupted', async () => {
    const bytes = await zipToBytes([{ name: 'a.txt', data: new Blob(['hi']) }])
    // The central directory starts after the local header (30 + 5 name+data... )
    // Corrupt the CD signature: find it and flip a byte.
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = 0; i < bytes.length - 4; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        bytes[i] = 0x00
        break
      }
    }
    await expect(readZip(bytes)).rejects.toThrow(/bad central directory/)
  })
})

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** A zip the way other tools write one: any compression method, and with
 *  flag bit 3 the local header's sizes left zero (a streaming writer). CRCs
 *  are left zero too — readZip doesn't check them. */
function buildZip(
  files: { name: string; method: number; stored: Uint8Array; size: number; flags?: number }[],
): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.name)
    const flags = f.flags ?? 0
    const lh = new Uint8Array(30 + name.length)
    const lv = new DataView(lh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, f.method, true)
    lv.setUint32(18, flags & 8 ? 0 : f.stored.length, true)
    lv.setUint32(22, flags & 8 ? 0 : f.size, true)
    lv.setUint16(26, name.length, true)
    lh.set(name, 30)
    // Data descriptor (signature, crc, sizes) after the data when bit 3 is set
    const dd = new Uint8Array(flags & 8 ? 16 : 0)
    if (flags & 8) {
      const dv = new DataView(dd.buffer)
      dv.setUint32(0, 0x08074b50, true)
      dv.setUint32(8, f.stored.length, true)
      dv.setUint32(12, f.size, true)
    }
    const cd = new Uint8Array(46 + name.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, f.method, true)
    cv.setUint32(20, f.stored.length, true)
    cv.setUint32(24, f.size, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    cd.set(name, 46)
    locals.push(lh, f.stored, dd)
    centrals.push(cd)
    offset += lh.length + f.stored.length + dd.length
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const parts = [...locals, ...centrals, end]
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const x of parts) {
    out.set(x, at)
    at += x.length
  }
  return out
}

describe('readZip with compressed entries (archives rewritten by other tools)', () => {
  const json = new TextEncoder().encode(JSON.stringify({ format: 'vpost', note: 'x'.repeat(5000) }))
  const png = new Uint8Array(300).map((_, i) => (i * 7) % 256)

  it('reads a DEFLATE project.json next to STORE assets', async () => {
    const deflated = await deflateRaw(json)
    expect(deflated.length).toBeLessThan(json.length)
    const bytes = buildZip([
      { name: 'project.json', method: 8, stored: deflated, size: json.length },
      { name: 'assets/a1.png', method: 0, stored: png, size: png.length },
    ])
    const entries = await readZip(bytes)
    expect(entries.map((e) => e.name)).toEqual(['project.json', 'assets/a1.png'])
    expect(entries[0]!.data).toEqual(json)
    expect(entries[1]!.data).toEqual(png)
  })

  it('reads DEFLATE entries whose sizes sit in a data descriptor', async () => {
    const bytes = buildZip([
      { name: 'project.json', method: 8, stored: await deflateRaw(json), size: json.length, flags: 8 },
      { name: 'assets/a1.png', method: 8, stored: await deflateRaw(png), size: png.length, flags: 8 },
    ])
    const entries = await readZip(bytes)
    expect(entries[0]!.data).toEqual(json)
    expect(entries[1]!.data).toEqual(png)
  })

  it('reads an empty DEFLATE entry', async () => {
    const bytes = buildZip([{ name: 'empty.txt', method: 8, stored: await deflateRaw(new Uint8Array(0)), size: 0 }])
    const entries = await readZip(bytes)
    expect(entries[0]!.data).toHaveLength(0)
  })

  it('rejects other compression methods by name', async () => {
    const bytes = buildZip([{ name: 'project.json', method: 12, stored: json, size: json.length }])
    await expect(readZip(bytes)).rejects.toThrow(/project\.json uses unsupported compression \(method 12\)/)
  })

  it('rejects encrypted entries', async () => {
    const bytes = buildZip([{ name: 'project.json', method: 0, stored: json, size: json.length, flags: 1 }])
    await expect(readZip(bytes)).rejects.toThrow(/encrypted/)
  })

  it('rejects a DEFLATE entry that does not decompress', async () => {
    const bytes = buildZip([{ name: 'project.json', method: 8, stored: new Uint8Array([0xff, 0xff, 0xff, 0xff]), size: 10 }])
    await expect(readZip(bytes)).rejects.toThrow(/project\.json is corrupt/)
  })

  it('rejects a DEFLATE entry whose size does not match', async () => {
    const bytes = buildZip([{ name: 'project.json', method: 8, stored: await deflateRaw(json), size: json.length + 1 }])
    await expect(readZip(bytes)).rejects.toThrow(/size mismatch/)
  })
})
