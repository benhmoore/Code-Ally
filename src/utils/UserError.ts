/** A problem that whoever runs Ally can put right. Its message says all there is to say: no log, no stack. */
export class UserError extends Error {
  override name = 'UserError';
}
