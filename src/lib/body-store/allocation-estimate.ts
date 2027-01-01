/** 只扫描字节，不构造 AST；密集的小对象/数组不能按正文长度低估 V8 物化开销。 */
export class AllocationEstimate {
  private bytes = 0;
  private structure = 0;
  private quoted = false;
  private escaped = false;

  feed(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    // Locals, and a tight loop through string bytes: a 53 MiB recording took 57 ms this way
    // and 535 ms with the state read from fields at every byte.
    let { quoted, escaped, structure } = this;
    const length = chunk.length;
    for (let index = 0; index < length; index++) {
      if (quoted) {
        if (escaped) {
          escaped = false;
          continue;
        }
        let byte = chunk[index];
        while (byte !== 34 && byte !== 92 && ++index < length) byte = chunk[index];
        if (index === length) break;
        if (byte === 92) escaped = true;
        else quoted = false;
        continue;
      }
      const byte = chunk[index];
      if (byte === 34) quoted = true;
      else if (byte === 123 || byte === 91) structure += 80;
      else if (byte === 58) structure += 64;
      else if (byte === 44) structure += 32;
    }
    this.quoted = quoted;
    this.escaped = escaped;
    this.structure = structure;
  }

  get capacityBytes(): number {
    // 明文字节、UTF-16 解析临时值、对象中的字符串及出站序列化工作集。
    return 8192 + this.bytes * 8 + this.structure;
  }

  /**
   * 解析完成后请求在整个生命周期内持续持有的工作集：原始字节、对象中的字符串
   * （UTF-16 最多两倍）、对象结构与一份出站序列化副本。解析临时值已可回收，
   * 长时间流式响应期间不能继续按解析峰值占用额度。
   */
  get retainedBytes(): number {
    return 8192 + this.bytes * 4 + this.structure;
  }

  /** V8 heap for the structure alone: what an index of a body's members costs at most. */
  get structureBytes(): number {
    return this.structure;
  }

  /** A body held as its bytes, with an index of its structure instead of parsed values. */
  get indexedBytes(): number {
    return this.bytes + this.structure;
  }
}
