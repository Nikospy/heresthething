import { HostError } from './errors';

/**
 * Native messaging framing: 4-byte length prefix (native byte order — little-endian
 * on arm64/x64) followed by UTF-8 JSON.
 *
 * Length is validated before allocating the buffer so a malformed 4 GB header
 * cannot exhaust memory. Each frame is assembled in a single fixed-size buffer
 * instead of repeatedly calling `Buffer.concat`.
 */

const HEADER_BYTES = 4;

export async function* readFrames(input: AsyncIterable<Buffer | string>, byteLimit: number): AsyncGenerator<unknown> {
  const header = Buffer.alloc(HEADER_BYTES);
  let headerBytes = 0;
  let body: Buffer | null = null;
  let bodyBytes = 0;

  for await (const raw of input) {
    const chunk = typeof raw === 'string' ? Buffer.from(raw) : raw;
    let offset = 0;
    while (offset < chunk.length) {
      if (body === null) {
        const take = Math.min(HEADER_BYTES - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + take);
        headerBytes += take;
        offset += take;
        if (headerBytes < HEADER_BYTES) break;
        const length = header.readUInt32LE(0);
        if (length > byteLimit) throw new HostError('za_duzy', `frame ${length} B > limit ${byteLimit} B`);
        body = Buffer.allocUnsafe(length);
        bodyBytes = 0;
      }
      const take = Math.min(body.length - bodyBytes, chunk.length - offset);
      chunk.copy(body, bodyBytes, offset, offset + take);
      bodyBytes += take;
      offset += take;
      if (bodyBytes === body.length) {
        let value: unknown;
        try {
          value = JSON.parse(body.toString('utf8'));
        } catch {
          throw new HostError('zadanie_niepoprawne', 'frame is not valid JSON');
        }
        body = null;
        headerBytes = 0;
        yield value;
      }
    }
  }
  if (headerBytes > 0 || body !== null) {
    throw new HostError('zadanie_niepoprawne', 'incomplete frame at end of input');
  }
}

/** Chrome rejects responses > 1 MB and drops the connection without details — enforce the limit upfront. */
export function encodeFrame(value: unknown, byteLimit: number): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > byteLimit) {
    throw new HostError('za_duzy', `response ${body.length} B > limit ${byteLimit} B`);
  }
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}
