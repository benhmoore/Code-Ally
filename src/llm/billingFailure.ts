/** A retry cannot resolve a billing refusal. In-stream errors can have no
 * HTTP status, and a 429 can be either a hard limit or ordinary throttling. */
type BillingIssue = 'key' | 'project' | 'organization' | 'spend' | 'credits' | 'quota' | 'billing';

export function billingIssue(error: unknown): BillingIssue | undefined {
  const seen = new Set<unknown>();
  const fields: string[] = [];
  let paymentRequired = false;
  const collect = (value: unknown): void => {
    if (typeof value === 'string') { fields.push(value); return; }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const info = value as Record<string, unknown>;
    if ([info.status, info.statusCode, info.httpStatus].includes(402)) paymentRequired = true;
    for (const key of ['code', 'type', 'message', 'responseBody', 'error', 'cause']) collect(info[key]);
  };
  collect(error);
  const text = fields.join(' ').toLowerCase();
  if (/api_key_spend_limit_exceeded|api key (?:has )?reached (?:its )?(?:configured )?spend(?:ing)? limit/.test(text)) return 'key';
  if (text.includes('project_spend_limit_exceeded')) return 'project';
  if (text.includes('organization_spend_limit_exceeded')) return 'organization';
  if (/credit_balance_exhausted|credit balance is too low|insufficient credits|out of credits/.test(text)) return 'credits';
  if (/billing_hard_limit_reached|spend_limit_exceeded|spend(?:ing)? limit|monthly (?:cost|spending) cap/.test(text)) return 'spend';
  if (paymentRequired || /billing_error|billing_not_active|payment_required/.test(text)) return 'billing';
  if (/insufficient_quota|organization_usage_limit_exceeded|exceeded your current quota/.test(text)) return 'quota';
  return undefined;
}

/** Never repeat a provider's account-specific management link in chat. */
export function billingMessage(issue: BillingIssue, endpoint?: string): string {
  const provider = /^https:\/\/api\.openai\.com(?:\/|$)/i.test(endpoint ?? '') ? 'OpenAI'
    : /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(endpoint ?? '') ? 'Anthropic' : 'The provider';
  switch (issue) {
    case 'key': return `This API key reached its spending limit. Review ${provider === 'OpenAI' ? 'OpenAI’s ' : ''}API key settings or change keys with /connections.`;
    case 'project': return `This project reached its spending limit. Ask the project owner to review the limit in ${provider === 'OpenAI' ? 'OpenAI' : 'billing settings'}.`;
    case 'organization': return 'Your organization reached its spending limit. Ask an organization owner to review it.';
    case 'credits': return `${provider} reported insufficient credits. Add credits to the account or switch providers with /model.`;
    case 'spend': return `${provider} reported a spending limit. Review your billing settings or switch providers with /model.`;
    case 'quota': return `${provider} reported that your API quota is exhausted. Check your usage limits or switch providers with /model.`;
    case 'billing': return `${provider} declined the request. Check your billing and payment details or switch providers with /model.`;
  }
}
