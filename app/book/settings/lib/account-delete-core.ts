/**
 * The server refused a deletion before it did anything: a 4xx reply other than
 * 401 and 408. Only this proves that the account is still there. A 401 says only
 * that this session has ended, which is also so after a deletion elsewhere. After a network error, a timeout or a
 * 5xx the account may be closed already, because the server closes it first and
 * the reply can be lost afterwards.
 */
export class AccountDeleteRefusedError extends Error {}

export function accountDeleteError(status: number): Error {
  const refused = status >= 400 && status < 500 && status !== 401 && status !== 408;
  const message = `Delete failed (${status})`;
  return refused ? new AccountDeleteRefusedError(message) : new Error(message);
}
