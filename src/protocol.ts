import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type RpcMessage = { [key: string]: Json };

const contentFields = new Set([
  'text', 'newText', 'insertText', 'documentation', 'contents', 'label', 'detail',
  'filterText', 'sortText', 'title', 'message', 'description',
]);

export function parseRpc(raw: string): RpcMessage {
  /* 배열 일괄 요청은 지원하지 않아 단일 객체만 허용 */
  const value: unknown = JSON.parse(raw);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid JSON-RPC');
  }

  /* 요청, 알림, 응답 중 하나로 볼 수 있는 JSON-RPC 2.0 메시지만 반환 */
  const message = value as RpcMessage;
  if (message.jsonrpc !== '2.0'
    || (typeof message.method !== 'string' && !('result' in message) && !('error' in message))) {
    throw new Error('invalid JSON-RPC');
  }
  return message;
}

export class UriMapper {
  private readonly localUri: string;

  constructor(private readonly directory: string) {
    this.localUri = pathToFileURL(directory).href.replace(/\/$/, '');
  }

  private uri(value: string, toServer: boolean): string {
    /* 서버 고유 URI는 그대로 유지 */
    if (!/^file:/i.test(value)) return value;
    const url = new URL(value);

    /* 시스템 헤더를 가리키는 서버 메시지도 세션을 유지한 채 전달 */
    const normalized = url.href.replace(/\/$/, '');
    if (!toServer) {
      if (normalized === this.localUri) return 'file:///workspace';
      return normalized.startsWith(`${this.localUri}/`)
        ? 'file:///workspace' + normalized.slice(this.localUri.length) : value;
    }

    /* 클라이언트는 공개 작업 경로 안의 파일만 지정 가능 */
    if (url.host || url.search || url.hash) throw new Error('invalid workspace URI');
    if (url.pathname.split('/').some((part) => /[\\/\0]/.test(decodeURIComponent(part)))) {
      throw new Error('invalid workspace URI');
    }
    if (normalized === 'file:///workspace') return this.localUri;
    if (!normalized.startsWith('file:///workspace/')) throw new Error('URI outside workspace');
    return this.localUri + normalized.slice('file:///workspace'.length);
  }

  private rootPath(value: string, toServer: boolean): string {
    /* 클라이언트 경로는 공개 작업 경로 안에 있을 때만 내부 경로로 변환 */
    if (toServer) {
      if (value !== '/workspace' && !value.startsWith('/workspace/')) {
        throw new Error('path outside workspace');
      }
      const target = resolve(this.directory, value.slice('/workspace'.length).replace(/^\//, ''));
      const suffix = relative(this.directory, target);
      if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
        throw new Error('path outside workspace');
      }
      return target;
    }

    /* 서버 경로는 세션 디렉터리 안일 때만 공개 경로로 복원 */
    const suffix = relative(this.directory, value);
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new Error('path outside workspace');
    }
    return '/workspace' + (suffix ? '/' + suffix.split(sep).join('/') : '');
  }

  map(message: RpcMessage, toServer: boolean): RpcMessage {
    const visit = (value: Json, key: string, depth: number): Json => {
      /* 중첩 깊이를 제한하고 본문 필드의 문자열은 URI처럼 보여도 유지 */
      if (depth > 64) throw new Error('message too deeply nested');
      if (contentFields.has(key)) return value;

      /* 문자열은 경로로 변환하고 배열은 원소마다 같은 키 기준으로 변환 */
      if (typeof value === 'string') {
        return key === 'rootPath' ? this.rootPath(value, toServer) : this.uri(value, toServer);
      }
      if (Array.isArray(value)) return value.map((item) => visit(item, key, depth + 1));
      if (value === null || typeof value !== 'object') return value;

      /* 편집 목록처럼 URI가 키로 오는 객체도 있어 키와 값을 함께 변환 */
      const result: { [key: string]: Json } = Object.create(null) as { [key: string]: Json };
      for (const [childKey, childValue] of Object.entries(value)) {
        result[this.uri(childKey, toServer)] = visit(childValue, childKey, depth + 1);
      }
      return result;
    };
    return visit(message, '', 0) as RpcMessage;
  }
}
