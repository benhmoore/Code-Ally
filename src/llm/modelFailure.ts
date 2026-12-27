/** What the user reads when a request to a model fails, whichever client made it. */
import { billingIssue, billingMessage } from './billingFailure.js';
import { causesOf, connectionProblem, formatError, NO_ANSWER } from '../utils/errorUtils.js';
import { redactSensitiveText } from '../utils/redaction.js';
import { extractHttpErrorDetail, isStreamTimeoutError, RetryDeadlineExceededError } from './httpTransport.js';
import type { LLMResponse } from './ModelClient.js';
import { connectionReport } from './ProviderAdapter.js';

/** What to do about a server that does not answer. */
export const START_SERVER = 'Start the server, or choose another with /config setup.';
const MAX_DETAIL_LENGTH = 300;
const TRY_AGAIN = 'Send the message again, or look at the log of the server.';

interface Failure {
  name?: string;
  message?: string;
  httpStatus?: number;
  status?: number;
  statusCode?: number;
}

const statusOf = ({ httpStatus, status, statusCode }: Failure): number | undefined =>
  [httpStatus, status, statusCode].find(value => typeof value === 'number');

function adviceFor(status: number, detail: string): string {
  if (status === 401 || status === 403) return 'Check the API key with /connections.';
  if (status === 429) return 'Wait until the limit resets, or choose another model with /model.';
  if (status === 404 || /model .*(?:not found|does not exist)/i.test(detail)) return 'Choose a model that the server has with /model.';
  if (status === 408 || status === 425 || status >= 500) return TRY_AGAIN;
  return 'Choose another model with /model, or look at the log of the server.';
}

/** What the server said beside the status, in one line. A proxy may answer with a whole page. */
function detailOf({ message = '' }: Failure, status: number): string {
  // Clients begin the message with the status, which is told already.
  const said = extractHttpErrorDetail(message.replace(new RegExp(`^(?:HTTP )?${status}\\b:?\\s*`), ''));
  if (said.startsWith('<')) return '';
  const line = said.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return line.length > MAX_DETAIL_LENGTH ? `${line.slice(0, MAX_DETAIL_LENGTH)}…` : line;
}

function describe(error: unknown, endpoint: string): string {
  const issue = billingIssue(error);
  if (issue) return billingMessage(issue, endpoint);
  const chain = causesOf(error) as Failure[];
  // What gave up after several attempts has the last of them inside.
  const answered = chain.findLast(statusOf);
  if (answered) {
    const status = statusOf(answered)!;
    const detail = detailOf(answered, status);
    return `${endpoint} answered with HTTP ${status}${detail && `: ${detail}`}. ${adviceFor(status, detail)}`;
  }
  const last = chain.at(-1);
  if (isStreamTimeoutError(last) || last instanceof RetryDeadlineExceededError)
    return `${endpoint} gave ${NO_ANSWER}. ${TRY_AGAIN}`;
  const problem = connectionProblem(error);
  const unreachable = problem !== formatError(last ?? error)
    || chain.some(({ name, message }) => name === 'APIConnectionError' || message === 'fetch failed');
  return unreachable ? `${connectionReport(endpoint, { error: problem })}. ${START_SERVER}`
    : `${endpoint} gave an answer that Ally could not use: ${problem}`;
}

/** What went wrong with a request to `endpoint`, and one thing to do about it. */
export const explainModelFailure = (error: unknown, endpoint: string): string => redactSensitiveText(describe(error, endpoint));

/** A failed request, as an answer for the conversation. */
export const failedResponse = (error: unknown, endpoint: string): LLMResponse =>
  ({ role: 'assistant', content: explainModelFailure(error, endpoint), error: true });

/** A failed request, for a client whose callers expect it to throw. */
export class ModelRequestError extends Error {
  constructor(error: unknown, endpoint: string) {
    super(explainModelFailure(error, endpoint), { cause: error });
    this.name = 'ModelRequestError';
  }
}

/** Why a reply that had begun did not get to its end. */
export function brokenReply(error: unknown): string {
  const issue = billingIssue(error);
  return issue ? billingMessage(issue) : redactSensitiveText(isStreamTimeoutError(error) ? NO_ANSWER : connectionProblem(error));
}
