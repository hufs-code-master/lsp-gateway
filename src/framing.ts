const HEADER_LIMIT = 8192;

export function frame(message: string): Buffer {
  const body = Buffer.from(message, 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private length: number | undefined;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): string[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: string[] = [];
    while (true) {
      // 헤더가 다 모이면 본문 길이를 확정하고 헤더를 버퍼에서 제거
      if (this.length === undefined) {
        const end = this.buffer.indexOf('\r\n\r\n');
        if (end === -1) {
          if (this.buffer.length > HEADER_LIMIT) throw new Error('stdio header too large');
          break;
        }
        if (end > HEADER_LIMIT) throw new Error('stdio header too large');
        const headers = this.buffer.subarray(0, end).toString('ascii').split('\r\n');
        const lengths = headers.filter((line) => /^content-length:/i.test(line));
        const match = lengths.length === 1 ? /^content-length:\s*(\d+)\s*$/i.exec(lengths[0]!) : null;
        const length = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(length) || length <= 0 || length > this.maxBytes) {
          throw new Error('invalid Content-Length');
        }
        this.length = length;
        this.buffer = this.buffer.subarray(end + 4);
      }

      // 본문이 모두 도착한 뒤에만 UTF-8로 해석해 다음 프레임으로 진행
      if (this.buffer.length < this.length) break;
      messages.push(new TextDecoder('utf-8', { fatal: true })
        .decode(this.buffer.subarray(0, this.length)));
      this.buffer = this.buffer.subarray(this.length);
      this.length = undefined;
    }
    return messages;
  }
}
