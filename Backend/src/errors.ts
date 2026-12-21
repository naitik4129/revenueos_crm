/**
 * Business/HTTP error taxonomy. Routes and services throw these; the error
 * middleware (src/errorMiddleware.ts) maps them to a stable JSON shape the
 * frontend can branch on: { error: { code, message, details? } }.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "invalid_input", message, details);
    this.name = "ValidationError";
  }
}

export class AuthenticationError extends AppError {
  constructor(message = "Authentication required or invalid.") {
    super(401, "authentication_failed", message);
    this.name = "AuthenticationError";
  }
}

/** The sign-in could not be checked (Supabase Auth did not answer). Never a 401: the frontend signs the user out on it. */
export class AuthUnavailableError extends AppError {
  constructor(message = "Your sign-in could not be checked. Please try again in a few seconds.") {
    super(503, "auth_unavailable", message);
    this.name = "AuthUnavailableError";
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Not permitted.") {
    super(403, "forbidden", message);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(404, "not_found", `${resource} not found.`);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, "conflict", message, details);
    this.name = "ConflictError";
  }
}

/** Postgres unique_violation (23505), optionally on one named constraint/index. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === "23505" && (!constraint || e.constraint === constraint);
}

/** Contact is under Do Not Contact and the requested action is customer-facing. */
export class DoNotContactError extends AppError {
  constructor(message = "This contact is marked Do Not Contact.") {
    super(409, "do_not_contact", message);
    this.name = "DoNotContactError";
  }
}

/** Requested pipeline/lifecycle/workflow transition is not a valid business transition. */
export class InvalidTransitionError extends AppError {
  constructor(message: string, details?: unknown) {
    super(422, "invalid_transition", message, details);
    this.name = "InvalidTransitionError";
  }
}
