import { writeSync } from 'node:fs';

// Only messages deliberately authored by this service may cross the HTTP boundary.
// A library error may also carry a status, URL, SQL, stack or a nested cause.
export class BusinessError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function fail(status, message) {
  throw new BusinessError(status, message);
}

// Only emit fixed codes. Never log the message, stack, address, request or SQL.
const transient = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE',
  'EAI_AGAIN', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT']);
export function connectionFailure(error) {
  return transient.has(error?.code) ? error.code : null;
}

export function publicError(error) {
  if (error instanceof BusinessError) return {status: error.status, message: error.message};
  if (error?.code === 'ER_DUP_ENTRY') return {status: 409, message: '记录已存在或重复操作'};
  const code = connectionFailure(error);
  if (code) {
    console.error('请求连接异常', code);
    return {status:503, code:'TEMPORARY_CONNECTION', message:'服务连接中断，请刷新核对当前状态'};
  }
  console.error('处理请求失败');
  return {status: 500, message: '服务器暂时无法处理请求'};
}

// Last resort for detached errors (e.g. a driver event without a callback).
// Exit immediately instead of resuming in an unknown state or dumping the error.
export function installFatalGuard() {
  process.on('uncaughtException', () => {
    try { writeSync(2, '进程发生未处理的异常，已停止运行。\n'); }
    finally { process.exit(1); }
  });
}
