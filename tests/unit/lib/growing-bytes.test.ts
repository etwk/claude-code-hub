import { describe, expect, it } from "vitest";
import { GrowingBytes } from "@/lib/body-store/growing-bytes";

const BLOCK = 64 * 1024;
const numbered = (from: number, size: number) =>
  Uint8Array.from({ length: size }, (_, index) => (from + index) % 251);

describe("GrowingBytes", () => {
  it("keeps every byte in order, whatever sizes arrive", () => {
    const bytes = new GrowingBytes(BLOCK);
    const sizes = [1, 0, BLOCK - 1, BLOCK, BLOCK + 1, 3, 5 * BLOCK + 17];
    let length = 0;
    for (const size of sizes) {
      bytes.append(numbered(length, size));
      length += size;
      expect(bytes.retainedByteLength).toBe(Math.ceil(length / BLOCK) * BLOCK);
    }
    const expected = Buffer.from(numbered(0, length));
    expect(Buffer.concat(bytes.views()).equals(expected)).toBe(true);
    expect(Math.max(...bytes.views().map((view) => view.byteLength))).toBe(BLOCK);
    expect(Buffer.from(bytes.whole()).equals(expected)).toBe(true);
  });

  it("hands over the buffer it grew, not a copy", () => {
    const bytes = new GrowingBytes(BLOCK);
    bytes.append(numbered(0, 10));
    const whole = bytes.whole();
    expect(whole.byteLength).toBe(10);
    expect(bytes.whole()).toBe(whole);
    expect(bytes.views()[0].buffer).toBe(whole);
  });

  it("keeps its own copy of what was appended", () => {
    const bytes = new GrowingBytes(BLOCK);
    const source = new Uint8Array([1, 2, 3]);
    bytes.append(source);
    source.fill(9);
    expect([...new Uint8Array(bytes.whole())]).toEqual([1, 2, 3]);
  });

  it("is empty once taken or cleared", () => {
    const bytes = new GrowingBytes(BLOCK);
    bytes.append(numbered(0, BLOCK + 1));
    expect(bytes.take().map((view) => view.byteLength)).toEqual([BLOCK, 1]);
    expect(bytes.retainedByteLength).toBe(0);
    expect(bytes.whole().byteLength).toBe(0);
    bytes.append(numbered(7, 3));
    expect(Buffer.concat(bytes.take()).equals(Buffer.from(numbered(7, 3)))).toBe(true);
  });

  it("moves a body larger than the space it reserved", () => {
    const bytes = new GrowingBytes(BLOCK);
    const chunk = new Uint8Array(16 * 1024 * 1024);
    for (let index = 0; index < 9; index++) {
      chunk[0] = index + 1;
      bytes.append(chunk);
    }
    const whole = new Uint8Array(bytes.whole());
    expect(whole.byteLength).toBe(9 * chunk.byteLength);
    expect(Array.from({ length: 9 }, (_, index) => whole[index * chunk.byteLength])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });
});
