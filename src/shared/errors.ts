/**
 * Central API error type + envelope codes (SYSTEM_ARCHITECTURE §7, ADR-012).
 * Services throw ApiError; the global handler serialises it. Unknown errors
 * become a generic 500 — internals never leak to clients.
 */
export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "BUSINESS_RULE_VIOLATION"
  | "PAYMENT_VERIFICATION_FAILED"
  | "RATE_LIMITED"
  | "NOT_READY"
  | "INTERNAL_ERROR";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static validation(message = "Validation failed", details?: unknown): ApiError {
    return new ApiError(400, "VALIDATION_ERROR", message, details);
  }
  static unauthenticated(message = "Authentication required"): ApiError {
    return new ApiError(401, "UNAUTHENTICATED", message);
  }
  static forbidden(message = "You do not have permission to perform this action"): ApiError {
    return new ApiError(403, "FORBIDDEN", message);
  }
  static notFound(message = "Resource not found"): ApiError {
    return new ApiError(404, "NOT_FOUND", message);
  }
  static conflict(message = "Conflict with the current state of the resource"): ApiError {
    return new ApiError(409, "CONFLICT", message);
  }
  static business(message: string): ApiError {
    return new ApiError(422, "BUSINESS_RULE_VIOLATION", message);
  }
}
