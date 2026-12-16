export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function uuid(value) {
  if (!isUuid(value)) {
    throw new ApiError(400, "Expected a lowercase UUID");
  }
  return value;
}
