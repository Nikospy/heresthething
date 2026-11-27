import { describe, expect, it } from 'vitest';
import { encodeFrame, readFrames } from '../../src/host/framing';

async function collect(chunks: Buffer[], limit = 1024): Promise<unknown[]> {
  const result: unknown[] = [];
  async function* source() {
    yield* chunks;
  }
  for await (const frame of readFrames(source(), limit)) result.push(frame);
  return result;
}

const frame = (obj: unknown) => encodeFrame(obj, 1 << 20);

describe('readFrames', () => {
  it('reassembles a frame delivered one byte at a time', async () => {
    const encoded = frame({ typ: 'ping', text: 'zażółć' });
    const bytes = [...encoded].map(b => Buffer.from([b]));
    expect(await collect(bytes)).toEqual([{ typ: 'ping', text: 'zażółć' }]);
  });

  it('splits two frames arriving in a single chunk', async () => {
    expect(await collect([Buffer.concat([frame({ a: 1 }), frame({ b: 2 })])])).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('rejects a declared length above the limit before reading the body', async () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(4_000_000_000, 0);
    await expect(collect([header], 1024)).rejects.toMatchObject({ code: 'za_duzy' });
  });

  it('rejects a frame that is not valid JSON', async () => {
    const body = Buffer.from('{not json');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    await expect(collect([header, body])).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
  });

  it('reports a truncated frame at end of input', async () => {
    const encoded = frame({ a: 1 });
    await expect(collect([encoded.subarray(0, encoded.length - 2)])).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
  });
});

describe('encodeFrame', () => {
  it('measures length in UTF-8 bytes rather than characters', () => {
    const encoded = encodeFrame({ t: 'ąę' }, 1024);
    expect(encoded.readUInt32LE(0)).toBe(Buffer.byteLength('{"t":"ąę"}'));
  });

  it('rejects responses over the byte limit (Chrome would drop the connection without details)', () => {
    expect(() => encodeFrame({ t: 'x'.repeat(2000) }, 1000)).toThrow(expect.objectContaining({ code: 'za_duzy' }));
  });
});
