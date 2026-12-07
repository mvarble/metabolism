/**
 * RFC 9457 problem details (SPEC §9.1).
 */

export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail?: string;
  errors?: { path: string; message: string }[];
  [extra: string]: unknown;
}

export class Problem extends Error {
  constructor(
    public status: number,
    public slug: string,
    public title: string,
    public detail?: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(detail ?? title);
  }

  body(): ProblemBody {
    return {
      type: `/errors/${this.slug}`,
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...this.extra,
    };
  }
}

export const badRequest = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(400, "bad_request", "Bad request", detail, extra);
export const unauthorized = (detail = "Authentication required") => new Problem(401, "unauthorized", "Unauthorized", detail);
export const forbidden = (detail = "You don't have access to this resource") => new Problem(403, "forbidden", "Forbidden", detail);
export const notFound = (what = "Resource") => new Problem(404, "not_found", "Not found", `${what} not found`);
export const conflict = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);
export const unprocessable = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(422, slug, "Unprocessable entity", detail, extra);
export const preconditionRequired = (detail: string) =>
  new Problem(428, "precondition_required", "Precondition required", detail);
