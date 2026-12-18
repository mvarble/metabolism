// RFC 9457 problem details (SPEC §9.1).
export const ERROR_BASE = 'https://metabolism/errors/';

export interface FieldError {
  path: string;
  message: string;
}

export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly slug: string,
    public readonly title: string,
    public readonly detail?: string,
    public readonly extra: Record<string, unknown> = {},
    public readonly errors?: FieldError[],
  ) {
    super(detail ?? title);
  }

  toJSON() {
    return {
      type: ERROR_BASE + this.slug,
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.errors ? { errors: this.errors } : {}),
      ...this.extra,
    };
  }
}

export const badRequest = (detail: string, errors?: FieldError[]) => new Problem(400, 'bad_request', 'Bad request', detail, {}, errors);
export const unauthorized = (detail = 'authentication required') => new Problem(401, 'unauthorized', 'Unauthorized', detail);
export const forbidden = (detail = 'not allowed') => new Problem(403, 'forbidden', 'Forbidden', detail);
export const notFound = (what = 'resource') => new Problem(404, 'not_found', 'Not found', `${what} not found`);
export const conflict = (slug: string, detail: string, extra: Record<string, unknown> = {}) => new Problem(409, slug, 'Conflict', detail, extra);
export const unprocessable = (slug: string, detail: string, extra: Record<string, unknown> = {}) => new Problem(422, slug, 'Unprocessable', detail, extra);
export const preconditionRequired = (detail: string) => new Problem(428, 'precondition_required', 'Precondition required', detail);
export const tooMany = (detail: string, retryAfter: number) => new Problem(429, 'rate_limited', 'Too many requests', detail, { retry_after: retryAfter });
