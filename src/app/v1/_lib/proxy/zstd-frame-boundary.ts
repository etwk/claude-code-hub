/**
 * Node 22/24 can report EOF after consuming only part of a Zstd frame. Track
 * RFC 8878 frame boundaries independently of native byte counters. Only the
 * current field is retained; block contents and checksums are decoded by zlib.
 */
export class ZstdFrameBoundary {
  private field: "magic" | "descriptor" | "skippableSize" | "block" = "magic";
  private skip = 0;
  private value = 0;
  private bytes = 0;
  private checksumBytes = 0;

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.skip) {
        const count = Math.min(this.skip, chunk.length - offset);
        this.skip -= count;
        offset += count;
        continue;
      }
      const width = this.field === "descriptor" ? 1 : this.field === "block" ? 3 : 4;
      this.value |= chunk[offset++] << (8 * this.bytes++);
      if (this.bytes !== width) continue;
      const value = this.value >>> 0;
      this.value = 0;
      this.bytes = 0;
      switch (this.field) {
        case "magic":
          if (value === 0xfd2fb528) this.field = "descriptor";
          else if (value >>> 4 === 0x184d2a5) this.field = "skippableSize";
          else throw new Error("Invalid upstream Zstd frame magic");
          break;
        case "skippableSize":
          this.skip = value;
          this.field = "magic";
          break;
        case "descriptor": {
          const singleSegment = (value & 0x20) !== 0;
          const sizeFlag = value >>> 6;
          const dictionaryFlag = value & 3;
          const sizeBytes = sizeFlag ? 1 << sizeFlag : Number(singleSegment);
          const dictionaryBytes = dictionaryFlag ? 1 << (dictionaryFlag - 1) : 0;
          this.checksumBytes = value & 4 ? 4 : 0;
          this.skip = Number(!singleSegment) + dictionaryBytes + sizeBytes;
          this.field = "block";
          break;
        }
        case "block": {
          const blockType = (value >>> 1) & 3;
          if (blockType === 3) throw new Error("Invalid upstream Zstd block");
          // RLE blocks encode the entire output run in one byte.
          this.skip = blockType === 1 ? 1 : value >>> 3;
          if (value & 1) {
            this.skip += this.checksumBytes;
            this.field = "magic";
          }
          break;
        }
      }
    }
  }

  get complete(): boolean {
    return this.field === "magic" && this.bytes === 0 && this.skip === 0;
  }
}
