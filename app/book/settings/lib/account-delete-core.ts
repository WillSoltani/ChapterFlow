/**
 * The server refused a deletion before it did anything: a 4xx reply. Only this
 * proves that the account is still there. After a network error, a timeout or a
 * 5xx the account may be closed already, because the server closes it first and
 * the reply can be lost afterwards.
 */
export class AccountDeleteRefusedError extends Error {}

export function accountDeleteError(status: number): Error {
  const refused = status >= 400 && status < 500 && status !== 408;
  const message = `Delete failed (${status})`;
  return refused ? new AccountDeleteRefusedError(message) : new Error(message);
}
