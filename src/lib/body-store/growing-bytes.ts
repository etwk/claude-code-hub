/**
 * Address space one buffer reserves to grow in. It is not memory: a page costs memory once it is
 * written. A body that outgrows it is moved once to a buffer with twice the space.
 */
const RESERVED_BYTES = 128 * 1024 * 1024;

/**
 * Bytes appended to one buffer that grows in place, so the whole is read without a second copy.
 * Collected as separate blocks, a body is held twice from when it is joined until the blocks are
 * garbage collected, seconds later.
 */
export class GrowingBytes {
  private buffer: ArrayBuffer | null = null;
  private length = 0;

  constructor(private readonly blockBytes: number) {}

  /** What the bytes occupy, in whole blocks. */
  get retainedByteLength(): number {
    return Math.ceil(this.length / this.blockBytes) * this.blockBytes;
  }

  append(source: Uint8Array): void {
    if (source.byteLength === 0) return;
    const start = this.length;
    this.length += source.byteLength;
    const capacity = this.retainedByteLength;
    if (!this.buffer || capacity > this.buffer.maxByteLength) {
      const moved = reserve(capacity);
      if (this.buffer) {
        moved.resize(start);
        new Uint8Array(moved).set(new Uint8Array(this.buffer, 0, start));
      }
      this.buffer = moved;
    }
    if (capacity > this.buffer.byteLength) this.buffer.resize(capacity);
    new Uint8Array(this.buffer, start, source.byteLength).set(source);
  }

  /** Read-only views of the bytes, a block each. */
  views(): Uint8Array[] {
    const views: Uint8Array[] = [];
    for (let start = 0; start < this.length; start += this.blockBytes) {
      const size = Math.min(this.blockBytes, this.length - start);
      views.push(new Uint8Array(this.buffer!, start, size));
    }
    return views;
  }

  /** The views, and the bytes with them: this is empty afterwards. */
  take(): Uint8Array[] {
    const views = this.views();
    this.clear();
    return views;
  }

  /** The buffer itself, exactly as long as the bytes. */
  whole(): ArrayBuffer {
    if (!this.buffer) return new ArrayBuffer(0);
    this.buffer.resize(this.length);
    return this.buffer;
  }

  clear(): void {
    this.buffer = null;
    this.length = 0;
  }
}

function reserve(bytes: number): ArrayBuffer {
  let reserved = RESERVED_BYTES;
  while (reserved < bytes) reserved *= 2;
  return new ArrayBuffer(0, { maxByteLength: reserved });
}
